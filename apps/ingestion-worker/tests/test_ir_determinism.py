"""DocumentIR 契约与确定性：schema 校验、hash 可重复、block_id 稳定。"""
from __future__ import annotations

import pytest

from conftest import fx
from kb_worker.irschema import (
    IRValidationError,
    build_ir,
    canonical_json,
    ir_hash,
)
from kb_worker.language import detect_language
from kb_worker.parsers import parse_bytes


def _build(ctx, name, ext, parser_name, parser_version):
    out = parse_bytes(fx(name), ext, ctx)
    language = detect_language("\n".join(b.text for b in out.blocks))
    ir = build_ir(
        doc_id="doc:fixture-1",
        version_id="ver:fixture-1",
        parser_name=parser_name,
        parser_version=parser_version,
        src_content_hash="sha256:" + "a" * 64,
        blocks=out.blocks,
        language=language,
        quality_status="passed",
        metrics={"text_char_count": out.metrics.text_char_count},
    )
    return ir


@pytest.mark.parametrize("name,ext,pname,pver", [
    ("sample.md", "md", "markdown-native", "1.0.0"),
    ("text.pdf", "pdf", "hybrid-pdf", "1.0.0"),
    ("sample.docx", "docx", "docx-native", "1.0.0"),
])
def test_same_input_same_ir_hash(ctx, name, ext, pname, pver):
    ir1 = _build(ctx, name, ext, pname, pver)
    ir2 = _build(ctx, name, ext, pname, pver)
    assert ir1 == ir2  # 内容完全一致（无时间戳/随机数）
    assert ir_hash(ir1) == ir_hash(ir2)
    assert canonical_json(ir1) == canonical_json(ir2)


def test_parser_version_change_changes_hash(ctx):
    ir_a = _build(ctx, "sample.md", "md", "markdown-native", "1.0.0")
    ir_b = _build(ctx, "sample.md", "md", "markdown-native", "1.0.1")
    assert ir_hash(ir_a) != ir_hash(ir_b)  # 版本指纹进入 hash


def test_block_ids_stable_and_prefixed(ctx):
    ir = _build(ctx, "sample.md", "md", "markdown-native", "1.0.0")
    ids = [b["block_id"] for b in ir["blocks"]]
    assert len(ids) == len(set(ids)), "block_id 必须唯一"
    assert all(i.startswith("blk:md-") for i in ids)


def test_ir_schema_contract_violations(ctx):
    from kb_worker.irschema import Block
    broken = Block(block_id="blk:x-tr-0001", type="table_row", text="a | b",
                   provenance="extracted", confidence=1.0)  # 缺 table_ref
    with pytest.raises(IRValidationError, match="table_ref"):
        build_ir(
            doc_id="doc:x", version_id="ver:x",
            parser_name="delimited-native", parser_version="1.0.0",
            src_content_hash="sha256:" + "b" * 64,
            blocks=[broken],
            language="zh-CN", quality_status="passed",
        )
    # 非法 doc 前缀 → 拒绝
    with pytest.raises(IRValidationError, match="前缀"):
        build_ir(
            doc_id="bad", version_id="ver:x",
            parser_name="x", parser_version="1.0.0",
            src_content_hash="sha256:" + "c" * 64,
            blocks=[], language="zh-CN", quality_status="passed",
        )


def test_ir_passes_contract_for_all_text_formats(ctx):
    """所有文本类 fixture 的 IR 全部通过契约校验（build_ir 内部即校验）。"""
    for name, ext, pname in [
        ("sample.txt", "txt", "plain-text"),
        ("sample.md", "md", "markdown-native"),
        ("sample.html", "html", "html-native"),
        ("sample.json", "json", "json-native"),
        ("sample.xml", "xml", "xml-native"),
        ("sample.csv", "csv", "delimited-native"),
        ("sample.tsv", "tsv", "delimited-native"),
    ]:
        ir = _build(ctx, name, ext, pname, "1.0.0")
        assert ir["ir_version"] == 1
        assert ir["quality"]["status"] == "passed"
        assert ir["blocks"]


def test_language_detection_deterministic():
    assert detect_language("一线城市住宿标准为每晚 500 元") == "zh-CN"
    assert detect_language("The quick brown fox jumps") == "en"
    assert detect_language("Привет мир как дела") == "ru"
    assert detect_language("12345 67890") == "und"
    for _ in range(3):
        assert detect_language("混合中英文 mixed content 一二三") in ("zh-CN", "en")
