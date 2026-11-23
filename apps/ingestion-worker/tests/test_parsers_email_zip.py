"""EML / MSG 邮件与 ZIP 受控展开回归（单元层用 clamd 替身；真实 clamd 在 e2e）。"""
from __future__ import annotations

import io
import zipfile

import pytest

from conftest import fx
from kb_worker.clamd import ClamdUnavailableError
from kb_worker.parsers import ParseContext, parse_bytes


class StubCtx(ParseContext):
    """clamd 替身：clean（集成环境用真 clamd，见 test_worker_e2e）。"""


def unit_ctx(base_ctx, scanner=None):
    return ParseContext(
        config=base_ctx.config,
        ocr=base_ctx.ocr,
        vision=base_ctx.vision,
        clamd_fn=scanner or (lambda data: None),
    )


def texts(out):
    return [b.text for b in out.blocks]


# ---- EML ----

def test_eml_headers_subject_section_and_body(ctx):
    out = parse_bytes(fx("email.eml"), "eml", unit_ctx(ctx))
    headers = [b for b in out.blocks if b.type == "header"]
    header_text = "\n".join(b.text for b in headers)
    assert "From: finance@example-corp.com" in header_text
    assert "Subject: 11 月差旅报销截止通知" in header_text
    body = [b for b in out.blocks if b.type == "paragraph"]
    assert any("11 月 25 日前提交" in t for t in [b.text for b in body])
    subject_root = [b for b in out.blocks if b.section_path and
                    b.section_path[0] == "11 月差旅报销截止通知"]
    assert subject_root  # 主题作为章节根


def test_eml_attachment_lineage_and_subparse(ctx):
    out = parse_bytes(fx("email.eml"), "eml", unit_ctx(ctx))
    # 附件血缘：清单 annotation + 附件内块的 section_path 前缀 + part:// 定位
    ann = [b for b in out.blocks if b.type == "annotation"
           and b.text.startswith("附件 2")]
    assert ann and "attachment.md" in ann[0].text
    att_blocks = [b for b in out.blocks
                  if b.source_object == "eml://attachments/2"]
    assert any(b.section_path[:2] == ["附件", "attachment.md"] for b in att_blocks)
    assert any("报销单模板见附件" in t for t in texts(out))


def test_eml_infected_attachment_fails_whole_message(ctx):
    def scanner(data: bytes):
        return "EICAR.Test" if b"placeholder" in data else None

    with pytest.raises(ValueError, match="附件检出恶意内容"):
        parse_bytes(fx("email.eml"), "eml", unit_ctx(ctx, scanner))


def test_eml_clamd_unavailable_fails_closed(ctx):
    def scanner(data: bytes):
        raise ClamdUnavailableError("clamd down")

    with pytest.raises(ClamdUnavailableError):
        parse_bytes(fx("email.eml"), "eml", unit_ctx(ctx, scanner))


# ---- MSG ----

def test_msg_headers_and_body(ctx):
    out = parse_bytes(fx("message.msg"), "msg", unit_ctx(ctx))
    joined = "\n".join(texts(out))
    assert "Subject: MSG Test File" in joined
    assert "MSG test file" in joined
    assert "Example content:" in joined
    headers = [b for b in out.blocks if b.type == "header"]
    assert any(h.text.startswith("Subject:") for h in headers)


def test_msg_corrupt_fails(ctx):
    with pytest.raises(ValueError, match="MSG"):
        parse_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1garbage", "msg",
                    unit_ctx(ctx))


# ---- ZIP 受控展开 ----

def test_zip_manifest_and_entry_blocks(ctx):
    out = parse_bytes(fx("archive.zip"), "zip", unit_ctx(ctx))
    manifest = [b for b in out.blocks if b.source_object == "zip://manifest"][0]
    assert "policy.md" in manifest.text and "cities.csv" in manifest.text
    # 条目内容进入块，带 ZIP 血缘
    md_blocks = [b for b in out.blocks
                 if b.section_path and b.section_path[:2] == ["压缩包", "policy.md"]]
    assert any("差旅报销制度" in b.text for b in md_blocks)
    csv_blocks = [b for b in out.blocks
                  if b.section_path[:2] == ["压缩包", "cities.csv"]
                  and b.type == "table_row"]
    assert csv_blocks and csv_blocks[0].table_ref["columns"][0] == "城市"


def test_zip_nested_archive_rejected(ctx):
    with pytest.raises(ValueError, match="嵌套压缩包"):
        parse_bytes(fx("nested.zip"), "zip", unit_ctx(ctx))


def test_zip_infected_entry_fails_whole_package(ctx):
    def scanner(data: bytes):
        return "EICAR.Test" if b"EICAR" in data else None

    with pytest.raises(ValueError, match="条目检出恶意内容"):
        parse_bytes(fx("eicar.zip"), "zip", unit_ctx(ctx, scanner))


def test_zip_bomb_ratio_rejected(ctx):
    bomb = io.BytesIO()
    with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("zeros.bin", b"\x00" * (2 * 1024 * 1024))  # 2MB → ~2KB，比例 >100
    with pytest.raises(ValueError, match="压缩比异常"):
        parse_bytes(bomb.getvalue(), "zip", unit_ctx(ctx))


def test_zip_path_traversal_and_encrypted_rejected(ctx):
    evil = io.BytesIO()
    with zipfile.ZipFile(evil, "w") as zf:
        zf.writestr("../escape.txt", "x")
    with pytest.raises(ValueError, match="路径穿越"):
        parse_bytes(evil.getvalue(), "zip", unit_ctx(ctx))

    # 加密条目：构造 flag 位模拟（zipfile 无法写加密，直接构造 ZipInfo 走校验函数）
    from kb_worker.parsers.zip_parser import _validate_entries

    class CtxStub:
        class config:
            max_zip_entries = 10
            max_zip_total_uncompressed = 1024
            max_zip_compression_ratio = 100.0

    info = zipfile.ZipInfo("secret.txt")
    info.file_size = 10
    info.compress_size = 5
    info.flag_bits = 0x1
    with pytest.raises(ValueError, match="加密"):
        _validate_entries([info], CtxStub())


def test_zip_every_entry_scanned(ctx):
    scanned = []

    def scanner(data: bytes):
        scanned.append(len(data))
        return None

    parse_bytes(fx("archive.zip"), "zip", unit_ctx(ctx, scanner))
    assert len(scanned) == 4  # 4 个条目逐一过 clamd


# ---- H2 炸弹防护：增量限额（不信任声明，以实际读出为准） ----

def test_zip_incremental_total_cap_rejected(ctx):
    """实际读出量超过余量 hard_cap 即在解压过程中断（不等全量进内存）。

    CPython zipfile 按声明的 file_size 截断读取，"声明小于实际"的伪造
    会先被 CRC 校验拒绝——真正的防线是不信任声明、以实际累计为准：
    构造声明合规的大条目，把余量压小，验证读取中途即断。
    """
    import io
    import zipfile

    from kb_worker.parsers.zip_parser import _read_entry_capped

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("big.bin", b"B" * (2 * 1024 * 1024))  # 2MB，声明如实
    zf = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    info = zf.infolist()[0]
    with pytest.raises(ValueError, match="总量超限"):
        _read_entry_capped(zf, info, 1024 * 1024)  # 余量 1MB < 实际 2MB
    zf.close()


def test_zip_normal_entry_reads_identical_after_h2(ctx):
    """H2 分块读不改变正常条目语义：读出内容与写入一致（含 CJK 多字节）。"""
    import io
    import zipfile

    from kb_worker.parsers.zip_parser import _read_entry_capped

    payload = ("正常内容" * 100).encode("utf-8")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("normal.txt", payload)
    zf = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    info = zf.infolist()[0]
    got = _read_entry_capped(zf, info, 256 * 1024 * 1024)
    assert got == payload
    zf.close()
