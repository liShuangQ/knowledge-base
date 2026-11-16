"""HTML：正文抽取、标题层级、列表、代码块、表格；剔除不可见内容。

不可见内容（script/style/template/noscript/hidden/display:none）绝不进入块 —— 
既有质量问题也有提示注入风险（设计 §4.1「不可见内容」处理重点）。
"""
from __future__ import annotations

from bs4 import BeautifulSoup

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats

PARSER_NAME = "html-native"
PARSER_VERSION = "1.0.0"

_INVISIBLE_TAGS = ("script", "style", "template", "noscript", "iframe")


def parse_html(data: bytes) -> ParseOutput:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        # HTML 允许 meta charset；仅接受 utf-8，其余明确失败（与上传门禁一致）
        raise ValueError("HTML 非 UTF-8 编码（明确失败）")
    soup = BeautifulSoup(text, "lxml")

    for tag in soup.find_all(_INVISIBLE_TAGS):
        tag.decompose()
    for tag in soup.find_all(attrs={"hidden": True}):
        tag.decompose()
    for tag in soup.find_all(style=True):
        style = (tag.get("style") or "").replace(" ", "").lower()
        if "display:none" in style or "visibility:hidden" in style:
            tag.decompose()

    seq = BlockSeq("html")
    blocks = []
    stats = TableStats()
    section: list[str] = []

    title = soup.find("title")
    if title and title.get_text(strip=True):
        section.append(title.get_text(strip=True))
        blocks.append(seq.make("h", title.get_text(strip=True),
                               heading_level=1, section_path=list(section)))

    body = soup.body or soup
    _walk(body, seq, blocks, stats, section)

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics)


def _walk(node, seq: BlockSeq, blocks, stats: TableStats, section: list[str]) -> None:
    for child in node.find_all(recursive=False):
        name = (child.name or "").lower()
        if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
            text_val = child.get_text(" ", strip=True)
            if text_val:
                level = int(name[1])
                section = section[:level - 1]
                section.append(text_val)
                blocks.append(seq.make("h", text_val, heading_level=level,
                                       section_path=list(section)))
            child.decompose()
        elif name == "p":
            text_val = child.get_text(" ", strip=True)
            if text_val:
                blocks.append(seq.make("p", text_val, section_path=list(section)))
            child.decompose()
        elif name in ("ul", "ol"):
            for li in child.find_all("li", recursive=False):
                text_val = li.get_text(" ", strip=True)
                if text_val:
                    blocks.append(seq.make("li", text_val, section_path=list(section)))
            child.decompose()
        elif name == "pre":
            text_val = child.get_text().strip("\n")
            if text_val:
                blocks.append(seq.make("code", text_val, section_path=list(section)))
            child.decompose()
        elif name == "table":
            _consume_table(child, seq, blocks, stats, section)
            child.decompose()
        else:
            _walk(child, seq, blocks, stats, section)


def _consume_table(table_tag, seq: BlockSeq, blocks, stats: TableStats,
                   section: list[str]) -> None:
    rows: list[list[str]] = []
    for tr in table_tag.find_all("tr"):
        cells = [c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])]
        if cells:
            rows.append(cells)
    if rows:
        header = rows[0]
        table_id = "tbl:1"
        blocks.append(seq.make(
            "table", " | ".join(header), section_path=list(section),
            table_ref={"table_id": table_id, "row": 0, "columns": header},
        ))
        for r, row in enumerate(rows[1:], start=1):
            stats.observe(len(header), len(row))
            blocks.append(seq.make(
                "tr", " | ".join(row), section_path=list(section),
                table_ref={"table_id": table_id, "row": r, "columns": header},
            ))
