"""PPTX：幻灯片即页（page=slide n），标题/正文/表格/演讲者备注，bbox 用磅。

shape 坐标 EMU → 磅（/12700），与 PDF bbox 单位一致 —— 同一证据定位体系。
"""
from __future__ import annotations

import io

from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

from ..irschema import Block, ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats, safe_stem

PARSER_NAME = "pptx-native"
PARSER_VERSION = "1.0.0"

EMU_PER_PT = 12700


def _shape_bbox_pt(shape) -> list[float] | None:
    try:
        return [
            shape.left / EMU_PER_PT,
            shape.top / EMU_PER_PT,
            (shape.left + shape.width) / EMU_PER_PT,
            (shape.top + shape.height) / EMU_PER_PT,
        ]
    except (TypeError, ArithmeticError):
        return None


def parse_pptx(data: bytes) -> ParseOutput:
    try:
        prs = Presentation(io.BytesIO(data))
    except Exception as err:
        raise ValueError(f"PPTX 结构损坏或不是有效 OOXML: {err}") from err

    blocks: list[Block] = []
    stats = TableStats()
    slide_count = 0

    for s_idx, slide in enumerate(prs.slides, start=1):
        slide_count = s_idx
        seq = BlockSeq(f"pptx-s{s_idx:03d}", with_offsets=False)
        section = [f"幻灯片 {s_idx}"]
        title_text = ""
        for shape in slide.shapes:
            if shape.shape_type == MSO_SHAPE_TYPE.TABLE:
                table = shape.table
                rows = [[c.text.strip() for c in row.cells] for row in table.rows]
                rows = [r for r in rows if any(r)]
                if not rows:
                    continue
                header = rows[0]
                table_id = f"tbl:s{s_idx}"
                blocks.append(seq.make(
                    "table", " | ".join(header), page=s_idx,
                    section_path=list(section),
                    table_ref={"table_id": table_id, "row": 0, "columns": header},
                    bbox=_shape_bbox_pt(shape),
                ))
                for r, row in enumerate(rows[1:], start=1):
                    stats.observe(len(header), len(row))
                    blocks.append(seq.make(
                        "tr", " | ".join(row), page=s_idx,
                        section_path=list(section),
                        table_ref={"table_id": table_id, "row": r,
                                   "columns": header},
                    ))
                continue
            if not getattr(shape, "has_text_frame", False):
                continue
            text_val = shape.text_frame.text.strip()
            if not text_val:
                continue
            ph_type = (
                str(shape.placeholder_format.type)
                if shape.is_placeholder
                and shape.placeholder_format is not None
                and shape.placeholder_format.type is not None
                else ""
            )
            is_title = "TITLE" in ph_type  # TITLE / CENTER_TITLE / VERTICAL_TITLE
            if is_title:
                title_text = text_val
                section = [f"幻灯片 {s_idx}", text_val]
                blocks.append(seq.make("h", text_val, heading_level=2,
                                       page=s_idx, section_path=list(section),
                                       bbox=_shape_bbox_pt(shape)))
            else:
                for para in text_val.splitlines():
                    para = para.strip()
                    if para:
                        blocks.append(seq.make("p", para, page=s_idx,
                                               section_path=list(section),
                                               bbox=_shape_bbox_pt(shape)))
        # 演讲者备注（属正文补充，非隐藏内容；page 绑定幻灯片）
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                blocks.append(seq.make("p", notes, page=s_idx,
                                       section_path=[f"幻灯片 {s_idx}", "演讲者备注"],
                                       source_object=f"slide-notes://{s_idx}"))

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        page_count=slide_count,
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics)
