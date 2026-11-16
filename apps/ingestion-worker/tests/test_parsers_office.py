"""Office 格式解析回归：DOCX / XLSX / PPTX。"""
from __future__ import annotations

import pytest

from conftest import fx
from kb_worker.parsers import parse_bytes


def texts(out):
    return [b.text for b in out.blocks]


# ---- DOCX ----

def test_docx_headings_paragraphs_table(ctx):
    out = parse_bytes(fx("sample.docx"), "docx", ctx)
    joined = "\n".join(texts(out))
    assert "产品验收标准" in joined
    assert "所有功能必须有对应的自动化测试。" in joined
    heads = [b for b in out.blocks if b.type == "heading"]
    assert heads[0].heading_level == 1
    assert heads[0].section_path == ["产品验收标准"]
    sub = [h for h in heads if h.heading_level == 2][0]
    assert sub.section_path == ["产品验收标准", "功能验收"]
    rows = [b for b in out.blocks if b.type == "table_row"]
    assert rows[0].table_ref["columns"] == ["模块", "用例数"]
    assert "上传 | 22" in texts(out)


def test_docx_header_footer_and_comment(ctx):
    out = parse_bytes(fx("sample.docx"), "docx", ctx)
    kinds = {b.type for b in out.blocks}
    assert "header" in kinds and "footer" in kinds
    assert any("内部资料" in t for t in texts(out))
    annotations = [b for b in out.blocks if b.type == "annotation"]
    assert any("性能验收" in b.text for b in annotations)
    assert annotations[0].source_object == "comment://1"


# ---- XLSX ----

def test_xlsx_sheets_rows_and_formula_display(ctx):
    out = parse_bytes(fx("sample.xlsx"), "xlsx", ctx)
    joined = "\n".join(texts(out))
    assert "住宿标准" in joined and "汇总" in joined
    assert "北京 | 500" in texts(out)
    # 公式单元格：无缓存值 → 显示公式本身（不猜测计算结果）
    assert "=COUNTA(住宿标准!A2:A3)" in joined
    assert "=SUM(住宿标准!B2:B3)" in joined
    rows = [b for b in out.blocks if b.type == "table_row"]
    assert all(r.section_path and r.section_path[0] in ("住宿标准", "汇总")
               for r in rows)
    assert out.metrics.table_integrity == 1.0


def test_xlsx_corrupt_fails(ctx):
    import zipfile
    with pytest.raises(ValueError, match="XLSX"):
        parse_bytes(b"PK\x03\x04 not really", "xlsx", ctx)


# ---- PPTX ----

def test_pptx_slides_titles_notes_table_bbox(ctx):
    out = parse_bytes(fx("sample.pptx"), "pptx", ctx)
    pages = {b.page for b in out.blocks}
    assert pages == {1, 2}  # 幻灯片即页
    title = [b for b in out.blocks if b.type == "heading" and b.page == 1][0]
    assert title.text == "季度经营汇报"
    assert title.bbox and title.bbox[2] > title.bbox[0]
    notes = [b for b in out.blocks if b.source_object == "slide-notes://1"]
    assert notes and "增长质量" in notes[0].text
    rows = [b for b in out.blocks if b.type == "table_row" and b.page == 2]
    assert rows[0].table_ref["columns"] == ["区域", "收入（万元）"]
    assert "华东 | 1200" in [b.text for b in rows]
    assert out.metrics.page_count == 2
