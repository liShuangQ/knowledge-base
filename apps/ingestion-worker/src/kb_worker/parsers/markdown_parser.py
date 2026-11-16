"""Markdown：标题层级、段落、列表、代码块、表格（GFM）。

标题构成 section_path（['差旅制度','住宿标准'] 式层级路径）。
"""
from __future__ import annotations

from markdown_it import MarkdownIt

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats

PARSER_NAME = "markdown-native"
PARSER_VERSION = "1.0.0"


def parse_markdown(data: bytes) -> ParseOutput:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as err:
        raise ValueError(f"Markdown 非 UTF-8 编码: {err}") from err

    md = MarkdownIt("commonmark").enable("table")
    tokens = md.parse(text)

    seq = BlockSeq("md")
    blocks = []
    stats = TableStats()
    section: list[str] = []
    in_list = 0

    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok.type == "heading_open":
            level = int(tok.tag[1])
            inline = tokens[i + 1]
            text_val = (inline.content or "").strip()
            if text_val:
                section = section[: level - 1]
                section.append(text_val)
                blocks.append(seq.make(
                    "h", text_val, heading_level=level, section_path=list(section)
                ))
            i += 3  # heading_open / inline / heading_close
            continue
        if tok.type == "paragraph_open":
            inline = tokens[i + 1]
            content = (inline.content or "").strip()
            if content:
                blocks.append(seq.make("p", content, section_path=list(section)))
            i += 3
            continue
        if tok.type == "fence" or tok.type == "code_block":
            content = (tok.content or "").rstrip("\n")
            if content:
                blocks.append(seq.make("code", content, section_path=list(section)))
            i += 1
            continue
        if tok.type in ("bullet_list_open", "ordered_list_open"):
            in_list += 1
            i += 1
            continue
        if tok.type in ("bullet_list_close", "ordered_list_close"):
            in_list = max(0, in_list - 1)
            i += 1
            continue
        if tok.type == "list_item_open":
            # 收集该 item 下的第一个 inline 内容
            j = i + 1
            content = ""
            while j < len(tokens) and tokens[j].type != "list_item_close":
                if tokens[j].type == "inline" and not content:
                    content = (tokens[j].content or "").strip()
                j += 1
            if content:
                blocks.append(seq.make("li", content, section_path=list(section)))
            i = j + 1
            continue
        if tok.type == "table_open":
            i = _consume_table(tokens, i, seq, blocks, stats, section)
            continue
        i += 1

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics)


def _consume_table(tokens, i: int, seq: BlockSeq, blocks, stats: TableStats,
                   section: list[str]) -> int:
    """消费 table_open…table_close，产出表头块与数据行块。"""
    rows: list[list[str]] = []
    j = i + 1
    while j < len(tokens) and tokens[j].type != "table_close":
        if tokens[j].type == "tr_open":
            cells: list[str] = []
            k = j + 1
            while k < len(tokens) and tokens[k].type != "tr_close":
                if tokens[k].type == "inline":
                    cells.append((tokens[k].content or "").strip())
                k += 1
            rows.append(cells)
            j = k + 1
        else:
            j += 1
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
    return j + 1
