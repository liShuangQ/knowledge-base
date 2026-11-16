"""文本类格式解析回归：TXT / MD / HTML / JSON / XML / CSV / TSV。"""
from __future__ import annotations

import pytest

from conftest import fx
from kb_worker.parsers import parse_bytes


def texts(out):
    return [b.text for b in out.blocks]


# ---- TXT ----

def test_txt_paragraphs_and_offsets(ctx):
    out = parse_bytes(fx("sample.txt"), "txt", ctx)
    assert any("第一条" in t for t in texts(out))
    assert all(b.type == "paragraph" for b in out.blocks)
    # text_offset 连续且覆盖全文（证据定位体系）
    offsets = [b.text_offset for b in out.blocks]
    assert offsets[0]["start"] == 0
    for prev, cur in zip(offsets, offsets[1:]):
        assert cur["start"] == prev["end"] + 1


def test_txt_invalid_utf8_fails_closed(ctx):
    with pytest.raises(ValueError, match="UTF-8"):
        parse_bytes("中文GBK编码".encode("gbk"), "txt", ctx)


def test_empty_txt_zero_output(ctx):
    out = parse_bytes(b"", "txt", ctx)
    assert out.blocks == []


# ---- Markdown ----

def test_md_headings_sections_lists_code_table(ctx):
    out = parse_bytes(fx("sample.md"), "md", ctx)
    by_type = {}
    for b in out.blocks:
        by_type.setdefault(b.type, []).append(b)
    assert by_type["heading"][0].heading_level == 1
    # 标题层级路径：住宿标准下的小节
    sub = [b for b in by_type["heading"] if b.heading_level == 3][0]
    assert sub.section_path[:2] == ["差旅报销制度", "交通标准"]
    assert any("超标部分需部门负责人审批" in b.text for b in by_type["list_item"])
    table_rows = by_type["table_row"]
    assert table_rows[0].table_ref["columns"] == ["城市", "交通上限（元/天）", "备注"]
    assert table_rows[0].table_ref["row"] == 1
    assert out.metrics.table_integrity == 1.0


# ---- HTML ----

def test_html_extracts_structure_and_strips_invisible(ctx):
    out = parse_bytes(fx("sample.html"), "html", ctx)
    joined = "\n".join(texts(out))
    assert "secret-token-should-not-appear" not in joined  # script 不进块
    assert "HIDDEN-CONTENT-XYZ" not in joined  # hidden 属性不进块
    assert "DISPLAY-NONE-XYZ" not in joined  # display:none 不进块
    assert "员工手册" in joined and "考勤" in joined
    assert "迟到三次扣除全勤奖" in joined  # 列表项
    assert "git clone" in joined  # pre/code
    rows = [b for b in out.blocks if b.type == "table_row"]
    assert rows[0].table_ref["columns"] == ["级别", "年假（天）"]
    heads = [b for b in out.blocks if b.type == "heading"]
    assert heads[0].section_path == ["员工手册"]


# ---- JSON ----

def test_json_object_array_becomes_table(ctx):
    out = parse_bytes(fx("sample.json"), "json", ctx)
    rows = [b for b in out.blocks if b.type == "table_row"]
    assert len(rows) == 3
    assert rows[0].table_ref["columns"] == ["city", "hotel_cap", "traffic_cap"]
    assert "北京" in rows[0].text and "500" in rows[0].text


def test_json_invalid_fails(ctx):
    with pytest.raises(ValueError):
        parse_bytes(b"{not json", "json", ctx)


# ---- XML ----

def test_xml_leaf_text_with_tag_path(ctx):
    out = parse_bytes(fx("sample.xml"), "xml", ctx)
    joined = "\n".join(texts(out))
    assert "500" in joined and "财务部" in joined
    limit = [b for b in out.blocks if b.text == "500"][0]
    assert limit.section_path == ["policy", "rules", "rule", "limit"]


def test_xml_invalid_fails(ctx):
    with pytest.raises(ValueError):
        parse_bytes(b"<a><b></a>", "xml", ctx)


# ---- CSV / TSV ----

@pytest.mark.parametrize("name,ext,delim_row", [
    ("sample.csv", "csv", "北京 | 500 | 200"),
    ("sample.tsv", "tsv", "北京 | 500 | 200"),
])
def test_delimited_header_rows_and_integrity(ctx, name, ext, delim_row):
    out = parse_bytes(fx(name), ext, ctx)
    assert delim_row in texts(out)
    assert out.metrics.table_integrity == 1.0


def test_csv_ragged_row_lowers_integrity(ctx):
    csv_bytes = "a,b\n1,2\n3\n".encode()
    out = parse_bytes(csv_bytes, "csv", ctx)
    assert out.metrics.table_integrity == 0.5
