"""parse_version 任务处理器：取件 → 解析 → 质量门禁 → IR 落库 → 状态推进。

状态推进（设计 §4.2）：parsing → quality_checked | quality_review | failed；
发布（indexing/published）属 Step 5，本步绝不触碰。

幂等与并发：
- 已离开 parsing 的版本（复核/索引/发布/终态）直接成功跳过（重放安全）；
- failed 版本重入解析走 failed→parsing 修复路径；
- IR 落库键 = (tenant, doc, version, parser, parser_version, ir_hash)，
  同一原文重复解析得到同一 ir_hash —— 不产生第二行。
"""
from __future__ import annotations

import json
import logging
from collections import Counter

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .config import WorkerConfig
from .detect import FormatError, detect_format
from .irschema import (
    IRValidationError,
    build_ir,
    content_hash,
    ir_hash,
)
from .jobs import JobRecord, insert_outbox_event
from .language import detect_language
from .parsers import ParseContext, parse_bytes, parser_info
from .pipeline_version import PARSE_PIPELINE_VERSION
from .quality import evaluate_quality
from .store import ObjectStore

logger = logging.getLogger("kb-worker.parse")

# 已越过解析阶段的版本：任务重放时直接成功（幂等跳过）
_PAST_PARSING = {
    "quality_review", "quality_checked", "indexing", "published",
    "superseded", "blocked", "tombstoned",
}


class ParseJobError(RuntimeError):
    """确定性解析失败（重试无意义，落 failed 状态；任务本身记成功）。"""


def run_parse_version(
    conn: psycopg.Connection,
    config: WorkerConfig,
    store: ObjectStore,
    job: JobRecord,
) -> None:
    payload = job.payload or {}
    tenant_id = payload.get("tenant_id")
    doc_id = payload.get("doc_id")
    version_id = payload.get("version_id")
    if not (tenant_id and doc_id and version_id):
        raise ParseJobError(f"parse 任务 payload 缺少定位字段: {payload!r}")

    # ---- 阶段 1：锁版本、幂等检查、登记解析开始（短事务） ----
    with conn.transaction():
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """SELECT status, storage_key, content_hash, extension,
                          declared_mime, original_filename, size_bytes
                   FROM source_version
                   WHERE tenant_id = %s AND doc_id = %s AND version_id = %s
                   FOR UPDATE""",
                (tenant_id, doc_id, version_id),
            )
            row = cur.fetchone()
        if row is None:
            raise ParseJobError(f"版本不存在: {doc_id}/{version_id}")
        status = row["status"]
        if status in _PAST_PARSING:
            logger.info("跳过已越过解析阶段的版本 %s/%s status=%s",
                        doc_id, version_id, status)
            return
        if status == "failed":
            cur = conn.cursor()
            cur.execute(
                """UPDATE source_version
                   SET status = 'parsing', parse_started_at = now(),
                       parse_error = NULL, updated_at = now()
                   WHERE tenant_id = %s AND doc_id = %s AND version_id = %s""",
                (tenant_id, doc_id, version_id),
            )
            cur.close()
        elif status != "parsing":
            raise ParseJobError(
                f"版本状态 {status} 不可解析（期望 parsing/failed）: {doc_id}/{version_id}"
            )
        else:
            cur = conn.cursor()
            cur.execute(
                """UPDATE source_version SET parse_started_at = now(), updated_at = now()
                   WHERE tenant_id = %s AND doc_id = %s AND version_id = %s""",
                (tenant_id, doc_id, version_id),
            )
            cur.close()

    # ---- 阶段 2：取原文 + 完整性校验 + 格式识别 + 解析 + 质量门禁（无事务） ----
    data = store.get(row["storage_key"])
    if len(data) > config.max_parse_bytes:
        raise ParseJobError(f"原文超过解析上限 {config.max_parse_bytes} 字节")
    actual_hash = content_hash(data)
    if actual_hash != row["content_hash"]:
        raise ParseJobError(
            f"原文完整性校验失败（对象存储字节与上传时不一致）: 期望 {row['content_hash']} 实测 {actual_hash}"
        )

    try:
        detected = detect_format(
            data, extension=row["extension"], declared_mime=row["declared_mime"]
        )
    except FormatError as err:
        _mark_failed(conn, config, job, tenant_id, doc_id, version_id,
                     f"format_rejected: {err}")
        return

    parser_name, parser_version = parser_info(
        detected.extension, docling_enabled=config.docling_enabled
    )
    ctx = ParseContext(config=config)
    try:
        output = parse_bytes(data, detected.extension, ctx)
    except FormatError as err:
        _mark_failed(conn, config, job, tenant_id, doc_id, version_id,
                     f"format_rejected: {err}")
        return
    except ValueError as err:
        # 解析器确定性失败（损坏/加密/恶意条目/嵌套超限…）→ fail closed
        _mark_failed(conn, config, job, tenant_id, doc_id, version_id,
                     f"parse_error: {err}")
        return

    language = _majority_language(output)
    decision = evaluate_quality(output, config)
    try:
        ir = build_ir(
            doc_id=doc_id,
            version_id=version_id,
            parser_name=parser_name,
            parser_version=parser_version,
            src_content_hash=actual_hash,
            blocks=output.blocks,
            language=language,
            quality_status=decision.status,
            warnings=decision.warnings[:50],
            metrics=decision.metrics,
        )
    except IRValidationError as err:
        _mark_failed(conn, config, job, tenant_id, doc_id, version_id,
                     f"ir_contract_violation: {err}")
        return

    digest = ir_hash(ir)
    engines = {
        "pipeline": PARSE_PIPELINE_VERSION,
        parser_name: parser_version,
        "ocr": f"{ctx.ocr.name}/{getattr(ctx.ocr, 'version', 'n/a')}",
        "vision": ctx.vision.name,
        **{k: str(v) for k, v in output.engine_notes.items()},
    }

    target_status = {
        "passed": "quality_checked",
        "review": "quality_review",
        "failed": "failed",
    }[decision.status]

    # ---- 阶段 3：IR 落库 + 状态推进 + 复核条目 + 事件（同一事务） ----
    with conn.transaction():
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """SELECT status FROM source_version
                   WHERE tenant_id = %s AND doc_id = %s AND version_id = %s
                   FOR UPDATE""",
                (tenant_id, doc_id, version_id),
            )
            fresh = cur.fetchone()
        if fresh is None or fresh["status"] not in ("parsing",):
            logger.info("解析期间版本状态被治理变更 %s/%s → %s，仅落 IR 不推进状态",
                        doc_id, version_id, fresh["status"] if fresh else "缺失")
            cur = conn.cursor()
            cur.execute(
                """INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version,
                       parser_name, parser_version, engines, content_hash, ir_hash, ir,
                       quality_status)
                   VALUES (%s,%s,%s,1,%s,%s,%s,%s,%s,%s,%s)
                   ON CONFLICT (tenant_id, doc_id, version_id, parser_name,
                                parser_version, ir_hash) DO NOTHING""",
                (tenant_id, doc_id, version_id, parser_name, parser_version,
                 Jsonb(engines), actual_hash, digest,
                 Jsonb(ir), decision.status),
            )
            cur.close()
            return

        cur = conn.cursor()
        cur.execute(
            """INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version,
                   parser_name, parser_version, engines, content_hash, ir_hash, ir,
                   quality_status)
               VALUES (%s,%s,%s,1,%s,%s,%s,%s,%s,%s,%s)
               ON CONFLICT (tenant_id, doc_id, version_id, parser_name,
                            parser_version, ir_hash) DO NOTHING""",
            (tenant_id, doc_id, version_id, parser_name, parser_version,
             Jsonb(engines), actual_hash, digest,
             Jsonb(ir), decision.status),
        )
        cur.execute(
            """UPDATE source_version
               SET status = %s, parser_name = %s, parser_version = %s,
                   ir_hash = %s, parse_finished_at = now(), updated_at = now(),
                   parse_error = CASE WHEN %s = 'failed' THEN %s ELSE parse_error END
               WHERE tenant_id = %s AND doc_id = %s AND version_id = %s""",
            (target_status, parser_name, parser_version, digest,
             target_status,
             "; ".join(r["code"] for r in decision.reasons)[:1000] or "无法可靠解析",
             tenant_id, doc_id, version_id),
        )
        cur.close()

        if decision.status == "review":
            reasons_json = Jsonb(decision.reasons)
            metrics_json = Jsonb(decision.metrics)
            cur = conn.cursor()
            cur.execute(
                """INSERT INTO quality_review_item
                     (tenant_id, doc_id, version_id, reasons, metrics)
                   VALUES (%s, %s, %s, %s, %s)
                   ON CONFLICT (tenant_id, doc_id, version_id)
                   WHERE status = 'pending'
                   DO UPDATE SET reasons = EXCLUDED.reasons,
                                 metrics = EXCLUDED.metrics""",
                (tenant_id, doc_id, version_id, reasons_json, metrics_json),
            )
            cur.close()

        event_type = {
            "passed": "version.parsed",
            "review": "version.quality_review_required",
            "failed": "version.parse_failed",
        }[decision.status]
        insert_outbox_event(
            conn,
            event_type=event_type,
            tenant_id=tenant_id,
            aggregate_type="source_version",
            aggregate_id=f"{doc_id}/{version_id}",
            payload={
                "doc_id": doc_id,
                "version_id": version_id,
                "parser": f"{parser_name}/{parser_version}",
                "ir_hash": digest,
                "quality": decision.status,
            },
            priority=3,
        )

    logger.info("解析完成 %s/%s parser=%s/%s quality=%s ir_hash=%s blocks=%d",
                doc_id, version_id, parser_name, parser_version,
                decision.status, digest[:16], len(ir["blocks"]))


def _mark_failed(
    conn: psycopg.Connection,
    config: WorkerConfig,
    job: JobRecord,
    tenant_id: str,
    doc_id: str,
    version_id: str,
    reason: str,
) -> None:
    """确定性失败：版本 → failed（含原因），outbox 记事件；任务本身记成功。"""
    logger.info("解析失败（fail closed） %s/%s: %s", doc_id, version_id, reason[:200])
    with conn.transaction():
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """SELECT status FROM source_version
                   WHERE tenant_id = %s AND doc_id = %s AND version_id = %s
                   FOR UPDATE""",
                (tenant_id, doc_id, version_id),
            )
            row = cur.fetchone()
        if row is None or row["status"] != "parsing":
            return
        cur = conn.cursor()
        cur.execute(
            """UPDATE source_version
               SET status = 'failed', parse_error = %s,
                   parse_finished_at = now(), updated_at = now()
               WHERE tenant_id = %s AND doc_id = %s AND version_id = %s""",
            (reason[:1000], tenant_id, doc_id, version_id),
        )
        cur.close()
        insert_outbox_event(
            conn,
            event_type="version.parse_failed",
            tenant_id=tenant_id,
            aggregate_type="source_version",
            aggregate_id=f"{doc_id}/{version_id}",
            payload={"doc_id": doc_id, "version_id": version_id, "reason": reason[:500]},
            priority=2,
        )


def _majority_language(output) -> str:
    """块文本多数投票（平票按固定序裁决，保证确定性）。"""
    votes = Counter()
    for block in output.blocks:
        if block.text.strip():
            votes[detect_language(block.text)] += 1
    if not votes:
        return "und"
    ranked = sorted(votes.items(), key=lambda kv: (-kv[1], kv[0]))
    return ranked[0][0]
