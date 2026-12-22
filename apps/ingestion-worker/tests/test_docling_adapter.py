"""可选 Docling 适配层：不安装 docling 也能验证转换契约与默认链路隔离。"""
from __future__ import annotations

import pytest

from kb_worker.parsers import parse_bytes, parser_info
from kb_worker.parsers.docling_adapter import (
    PARSER_NAME,
    PARSER_VERSION,
    parse_with_docling,
)


class _FakeDocument:
    def export_to_markdown(self) -> str:
        return (
            "# 复杂制度\n\n"
            "一线城市住宿上限为 650 元。\n\n"
            "| 城市 | 上限 |\n"
            "| --- | --- |\n"
            "| 一线 | 650 |\n"
        )


class _FakeResult:
    document = _FakeDocument()


class _FakeConverter:
    def __init__(self) -> None:
        self.paths: list[str] = []

    def convert(self, path: str):
        self.paths.append(path)
        return _FakeResult()


def test_parse_with_docling_converts_markdown_to_ir():
    converter = _FakeConverter()
    output = parse_with_docling(b"%PDF-fake", "pdf", converter=converter)
    assert len(converter.paths) == 1
    assert converter.paths[0].endswith(".pdf")
    assert output.engine_notes["docling"] == PARSER_VERSION
    assert output.engine_notes["docling_source_extension"] == "pdf"
    texts = [b.text for b in output.blocks]
    assert any("一线城市住宿上限为 650 元" in t for t in texts)
    assert any("一线 | 650" in t for t in texts)
    assert any(b.type == "table_row" for b in output.blocks)


def test_parser_info_switches_only_when_enabled():
    assert parser_info("pdf", docling_enabled=False) == ("hybrid-pdf", "2.0.0")
    assert parser_info("pdf", docling_enabled=True) == (
        PARSER_NAME,
        PARSER_VERSION,
    )
    assert parser_info("md", docling_enabled=True) == ("markdown-native", "1.0.0")


def test_parse_bytes_default_path_unchanged(ctx):
    output = parse_bytes(b"# title\n\nhello", "md", ctx)
    assert any(b.text == "hello" for b in output.blocks)
    assert "docling" not in output.engine_notes


def test_parse_with_docling_rejects_unsupported_extension():
    with pytest.raises(ValueError, match="不支持扩展名"):
        parse_with_docling(b"data", "txt", converter=_FakeConverter())
