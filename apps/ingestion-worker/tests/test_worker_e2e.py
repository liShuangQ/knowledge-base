"""Worker 端到端集成（compose 环境：PG + RustFS + 真 clamd）。

覆盖：任务认领 → 取原文 → 解析 → IR 落库 → 状态推进；
幂等重放、failed 修复重跑同 hash、质量复核队列写入、
EICAR-in-zip fail closed、clamd 不可用任务退避。
"""
from __future__ import annotations

import os
import uuid
from dataclasses import replace

import psycopg
import pytest

from conftest import FIXTURES, fx, requires_integration
from kb_worker.config import WorkerConfig
from kb_worker.irschema import content_hash
from kb_worker.jobs import claim_jobs, enqueue_job
from kb_worker.pipeline import run_parse_version
from kb_worker.store import ObjectStore
from kb_worker.worker import run_once

TENANT = "tenant:a"


def _db() -> psycopg.Connection:
    return psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)


def _store(config: WorkerConfig) -> ObjectStore:
    return ObjectStore(
        endpoint=config.s3_endpoint, access_key=config.s3_access_key,
        secret_key=config.s3_secret_access_key, bucket=config.s3_bucket,
        region=config.s3_region,
    )


def _migrated() -> bool:
    try:
        with _db() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT 1 FROM schema_migrations WHERE filename = '011_parse_document_ir.sql'"
            )
            return cur.fetchone() is not None
    except Exception:
        return False


pytestmark = [
    requires_integration,
    pytest.mark.skipif(not _migrated(), reason="迁移 011 未应用（先 make migrate）"),
]


def _setup_version(conn, *, doc_id: str, filename: str, data: bytes,
                    declared_mime: str, status: str = "parsing") -> str:
    version_id = f"ver:{uuid.uuid4().hex[:12]}"
    storage_key = f"raw/{TENANT}/{doc_id}/{version_id}/{content_hash(data)}"
    with conn.cursor() as cur:
        cur.execute(
            """INSERT INTO source_document (tenant_id, doc_id)
               VALUES (%s, %s) ON CONFLICT DO NOTHING""",
            (TENANT, doc_id),
        )
        ext = filename.rsplit(".", 1)[-1]
        cur.execute(
            """INSERT INTO source_version
                 (tenant_id, doc_id, version_id, content_hash, storage_key,
                  status, original_filename, size_bytes, declared_mime,
                  detected_family, extension, uploaded_by, scan_verdict)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'clean')""",
            (TENANT, doc_id, version_id, content_hash(data), storage_key,
             status, filename, len(data), declared_mime,
             "text" if ext in ("txt", "md", "csv", "tsv", "json", "xml", "html")
             else ("pdf" if ext == "pdf" else "zip" if ext in ("docx", "xlsx", "pptx", "zip")
                   else "image" if ext in ("png", "jpg", "webp", "tif", "tiff") else "ole"),
             ext, "user:test"),
        )
    return version_id, storage_key


def _enqueue(conn, doc_id: str, version_id: str, key_suffix: str = ""):
    enqueue_job(
        conn,
        tenant_id=TENANT,
        job_type="parse_version",
        idempotency_key=f"test:{doc_id}:{version_id}{key_suffix}",
        payload={"tenant_id": TENANT, "doc_id": doc_id, "version_id": version_id},
    )


def _version_status(conn, doc_id, version_id) -> str:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT status, parser_name, parser_version, ir_hash, parse_error "
            "FROM source_version WHERE tenant_id=%s AND doc_id=%s AND version_id=%s",
            (TENANT, doc_id, version_id),
        )
        return cur.fetchone()


def _cleanup(conn, doc_id: str) -> None:
    with conn.cursor() as cur:
        cur.execute("DELETE FROM quality_review_item WHERE tenant_id=%s AND doc_id=%s",
                    (TENANT, doc_id))
        cur.execute("DELETE FROM document_ir WHERE tenant_id=%s AND doc_id=%s",
                    (TENANT, doc_id))
        cur.execute("DELETE FROM source_version WHERE tenant_id=%s AND doc_id=%s",
                    (TENANT, doc_id))
        cur.execute("DELETE FROM source_document WHERE tenant_id=%s AND doc_id=%s",
                    (TENANT, doc_id))
        cur.execute("DELETE FROM job WHERE tenant_id=%s AND idempotency_key LIKE %s",
                    (TENANT, f"test:{doc_id}%"))


def test_md_document_passes_to_quality_checked(config):
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-md-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("sample.md")
        version_id, storage_key = _setup_version(
            conn, doc_id=doc_id, filename="policy.md", data=data,
            declared_mime="text/markdown")
        store.get = lambda key, _d=data: _d  # 直接注入字节，绕过 S3 上传（见下一用例真实下载）
        _enqueue(conn, doc_id, version_id)
        n = run_once(conn, config, store, worker_id="e2e-md")
        assert n == 1
        status, parser_name, parser_version, ir_hash, parse_error = _version_status(
            conn, doc_id, version_id)
        assert status == "quality_checked"
        assert parser_name == "markdown-native" and parser_version == "1.0.0"
        assert ir_hash and ir_hash.startswith("sha256:")
        with conn.cursor() as cur:
            cur.execute(
                "SELECT ir FROM document_ir WHERE tenant_id=%s AND doc_id=%s "
                "AND version_id=%s",
                (TENANT, doc_id, version_id))
            ir = cur.fetchone()[0]
        assert ir["ir_version"] == 1
        assert any(b["type"] == "heading" for b in ir["blocks"])
        assert ir["quality"]["status"] == "passed"
    finally:
        _cleanup(conn, doc_id)


def test_real_s3_fetch_and_deterministic_rerun(config):
    """真实 S3 取件 + 幂等：重放任务跳过；强制重跑（failed→parsing）得到同 ir_hash。"""
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-det-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("sample.csv")
        version_id, storage_key = _setup_version(
            conn, doc_id=doc_id, filename="cities.csv", data=data,
            declared_mime="text/csv")
        store._client.put_object(Bucket=store.bucket, Key=storage_key, Body=data)
        _enqueue(conn, doc_id, version_id)
        assert run_once(conn, config, store, worker_id="e2e-det1") == 1
        row = _version_status(conn, doc_id, version_id)
        assert row[0] == "quality_checked"
        first_hash = row[3]

        # 幂等重放：同一任务键不再产生新任务；重跑 run_once 无事可做
        _enqueue(conn, doc_id, version_id)  # 幂等入队 → 不新建
        with conn.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM job WHERE tenant_id=%s AND idempotency_key=%s",
                (TENANT, f"test:{doc_id}:{version_id}"))
            assert cur.fetchone()[0] == 1
        assert run_once(conn, config, store, worker_id="e2e-det2") == 0
        assert _version_status(conn, doc_id, version_id)[0] == "quality_checked"
        with conn.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM document_ir WHERE tenant_id=%s AND doc_id=%s",
                (TENANT, doc_id))
            assert cur.fetchone()[0] == 1  # 不产生第二行

        # 重复解析确定性（合法路径）：同文档第二版本承载同一原文，首析失败后
        # 走 failed → parsing 修复重跑。去掉身份字段（doc/version id）后，
        # DocumentIR 内容必须与第一次完全一致 —— hash 由内容决定，可重复。
        version2, storage2 = _setup_version(
            conn, doc_id=doc_id, filename="cities.csv", data=data,
            declared_mime="text/csv", status="failed")
        store._client.put_object(Bucket=store.bucket, Key=storage2, Body=data)
        _enqueue(conn, doc_id, version2)
        assert run_once(conn, config, store, worker_id="e2e-det3") == 1
        assert _version_status(conn, doc_id, version2)[0] == "quality_checked"
        with conn.cursor() as cur:
            cur.execute(
                "SELECT version_id, ir FROM document_ir WHERE tenant_id=%s "
                "AND doc_id=%s AND version_id IN (%s, %s)",
                (TENANT, doc_id, version_id, version2))
            by_ver = {row[0]: row[1] for row in cur.fetchall()}
        ir1, ir2 = by_ver[version_id], by_ver[version2]
        strip = lambda ir: {k: v for k, v in ir.items()
                            if k not in ("doc_id", "version_id")}
        assert strip(ir1) == strip(ir2), "同一原文重复解析 DocumentIR 内容必须一致"
    finally:
        _cleanup(conn, doc_id)


def test_empty_document_fails_not_published(config):
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-empty-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("empty.txt")
        version_id, _ = _setup_version(
            conn, doc_id=doc_id, filename="empty.txt", data=data,
            declared_mime="text/plain")
        store.get = lambda key, _d=data: _d
        _enqueue(conn, doc_id, version_id)
        run_once(conn, config, store, worker_id="e2e-empty")
        status, *_rest, parse_error = _version_status(conn, doc_id, version_id)
        assert status == "failed"
        assert "empty_document" in (parse_error or "") or "解析零文本" in (parse_error or "")
    finally:
        _cleanup(conn, doc_id)


def test_disguised_extension_fails_closed(config):
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-fake-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("text.pdf")  # PDF 字节
        version_id, _ = _setup_version(
            conn, doc_id=doc_id, filename="fake.docx", data=data,
            declared_mime="application/vnd.openxmlformats-officedocument"
                          ".wordprocessingml.document")
        store.get = lambda key, _d=data: _d
        _enqueue(conn, doc_id, version_id)
        run_once(conn, config, store, worker_id="e2e-fake")
        status, *_ = _version_status(conn, doc_id, version_id)
        assert status == "failed"
        assert "伪装" in (_version_status(conn, doc_id, version_id)[4] or "")
    finally:
        _cleanup(conn, doc_id)


def test_blank_pdf_creates_review_queue_item(config):
    """空白 PDF（无 OCR 文本产出）→ review 路由 + 复核队列落条目。"""
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-review-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("blank.pdf")
        version_id, _ = _setup_version(
            conn, doc_id=doc_id, filename="blank.pdf", data=data,
            declared_mime="application/pdf")
        store.get = lambda key, _d=data: _d
        _enqueue(conn, doc_id, version_id)
        run_once(conn, config, store, worker_id="e2e-review")
        status, *_ = _version_status(conn, doc_id, version_id)
        # 引擎在场（容器）：空白页 → review（blank_page_ratio）或 failed（empty）
        assert status in ("quality_review", "failed")
        if status == "quality_review":
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT reasons, status FROM quality_review_item "
                    "WHERE tenant_id=%s AND doc_id=%s AND version_id=%s",
                    (TENANT, doc_id, version_id))
                reasons, item_status = cur.fetchone()
            assert item_status == "pending"
            codes = [r["code"] for r in reasons]
            assert codes and codes[0] in ("blank_page_ratio", "low_ocr_confidence",
                                          "ocr_engine_unavailable", "empty_document")
    finally:
        _cleanup(conn, doc_id)


def test_eicar_in_zip_fail_closed_with_real_clamd(config):
    """真实 clamd：ZIP 条目 EICAR → 整包 failed，绝不 quality_checked。"""
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-eicar-{uuid.uuid4().hex[:8]}"
    try:
        data = fx("eicar.zip")
        version_id, _ = _setup_version(
            conn, doc_id=doc_id, filename="evil.zip", data=data,
            declared_mime="application/zip")
        store.get = lambda key, _d=data: _d
        _enqueue(conn, doc_id, version_id)
        run_once(conn, config, store, worker_id="e2e-eicar")
        status, *_, parse_error = _version_status(conn, doc_id, version_id)
        assert status == "failed"
        assert "恶意内容" in (parse_error or "")
    finally:
        _cleanup(conn, doc_id)


def test_clamd_unavailable_zip_fails_job_not_version(config):
    """clamd 不可达：任务退避重试（pending + attempts+1），版本停在 parsing。"""
    conn = _db()
    store = _store(config)
    doc_id = f"doc:e2e-clamdown-{uuid.uuid4().hex[:8]}"
    broken_config = replace(config, clamav_host="127.0.0.1",
                            clamav_port=1, clamav_timeout_ms=1500)
    try:
        data = fx("archive.zip")
        version_id, _ = _setup_version(
            conn, doc_id=doc_id, filename="docs.zip", data=data,
            declared_mime="application/zip")
        store.get = lambda key, _d=data: _d
        _enqueue(conn, doc_id, version_id)
        run_once(conn, broken_config, store, worker_id="e2e-clamdown")
        status, *_ = _version_status(conn, doc_id, version_id)
        assert status == "parsing"  # fail closed：没有扫描裁决就绝不推进
        with conn.cursor() as cur:
            cur.execute(
                "SELECT status, attempts FROM job WHERE tenant_id=%s "
                "AND idempotency_key=%s",
                (TENANT, f"test:{doc_id}:{version_id}"))
            job_status, attempts = cur.fetchone()
        assert job_status == "pending" and attempts == 1  # 退避重试，不是死信
    finally:
        _cleanup(conn, doc_id)


def test_worker_claims_only_parse_version(config):
    """类型分工：worker 不抢 TS 执行器的任务（claim 过滤 job_type）。"""
    conn = _db()
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO job (tenant_id, job_type, idempotency_key, payload) "
            "VALUES (%s, 'scan_version', %s, '{}') ON CONFLICT DO NOTHING "
            "RETURNING id",
            (TENANT, f"test:typeguard-{uuid.uuid4().hex[:8]}"))
        inserted = cur.fetchone()
    if inserted:
        jobs = claim_jobs(conn, "typeguard-worker", 10, ("parse_version",))
        assert all(j.job_type == "parse_version" for j in jobs)
        with conn.cursor() as cur:
            cur.execute("DELETE FROM job WHERE id = %s", (inserted[0],))
