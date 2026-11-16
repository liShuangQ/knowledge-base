"""DOCX：标题层级、段落、表格（保序）、页眉页脚、批注。

- python-docx 迭代正文（段落与表格按文档顺序）；
- 页眉/页脚：每个 section 的 header/footer 段落 → header/footer 块；
- 批注：直接读包内 word/comments.xml（不依赖库版本），作者/时间不进块文本。
"""
from __future__ import annotations

import io
import xml.etree.ElementTree as ET
import zipfile

import docx

from ..irschema import Block, ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats

PARSER_NAME = "docx-native"
PARSER_VERSION = "1.0.0"

_W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def parse_docx(data: bytes) -> ParseOutput:
    try:
        document = docx.Document(io.BytesIO(data))
    except Exception as err:  # InvalidDocument / zipfile.BadZipFile / KeyError
        raise ValueError(f"DOCX 结构损坏或不是有效 OOXML: {err}") from err

    seq = BlockSeq("docx")
    blocks: list[Block] = []
    stats = TableStats()
    section: list[str] = []

    def heading_level(paragraph) -> int | None:
        name = (paragraph.style.name if paragraph.style is not None else "") or ""
        if name.startswith("Heading "):
            try:
                return int(name.split(" ", 1)[1])
            except ValueError:
                return None
        if name.startswith("标题 "):
            try:
                return int(name.split(" ", 1)[1])
            except ValueError:
                return None
        return None

    table_no = 0
    for item in document.iter_inner_content():
        if isinstance(item, docx.table.Table):
            table_no += 1
            _consume_table(item, seq, blocks, stats, section,
                           table_id=f"tbl:{table_no}")
            continue
        text_val = item.text.strip()
        if not text_val:
            continue
        level = heading_level(item)
        if level:
            section = section[: level - 1]
            section.append(text_val)
            blocks.append(seq.make("h", text_val, heading_level=level,
                                   section_path=list(section)))
        else:
            blocks.append(seq.make("p", text_val, section_path=list(section)))

    # 页眉 / 页脚（无页码概念：DOCX 分节不映射页；用 text_offset 定位）
    for s_idx, section_obj in enumerate(document.sections, start=1):
        for part, kind in ((section_obj.header, "hdr"), (section_obj.footer, "ftr")):
            if part is None:
                continue
            for paragraph in part.paragraphs:
                text_val = paragraph.text.strip()
                if text_val:
                    blocks.append(seq.make(kind, text_val,
                                           source_object=f"section://{s_idx}/{kind}",
                                           with_offset=True))

    # 批注（annotation 块；引用其锚定文本不可靠时不猜，仅保留评语与引用片段）
    for i, (comment_text, ref_text) in enumerate(_read_comments(data), start=1):
        text_val = comment_text.strip()
        if text_val:
            blocks.append(seq.make("ann", text_val,
                                   source_object=f"comment://{i}",
                                   section_path=None, with_offset=True))

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics)


def _consume_table(table, seq: BlockSeq, blocks, stats: TableStats,
                   section: list[str], table_id: str) -> None:
    rows = [[cell.text.strip() for cell in row.cells] for row in table.rows]
    rows = [r for r in rows if any(r)]
    if not rows:
        return
    header = rows[0]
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


def _read_comments(data: bytes) -> list[tuple[str, str]]:
    """读 word/comments.xml：返回 (批注文本, 被引用文本片段)。"""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            if "word/comments.xml" not in zf.namelist():
                return []
            raw = zf.read("word/comments.xml")
    except zipfile.BadZipFile:
        return []
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return []
    out: list[tuple[str, str]] = []
    for comment in root.findall(f"{_W_NS}comment"):
        parts = [
            "".join(node.itertext()).strip()
            for node in comment.findall(f"{_W_NS}p")
        ]
        text_val = "\n".join(p for p in parts if p)
        if text_val:
            out.append((text_val, ""))
    return out
