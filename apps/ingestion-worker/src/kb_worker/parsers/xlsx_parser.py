"""XLSX：工作表、表头/行组、公式与显示值。

公式与显示值分开：显示值（缓存计算值）进块文本；单元格是公式且无缓存值时
标注公式本身 —— 不猜测计算结果。
"""
from __future__ import annotations

import io

import openpyxl

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats, safe_stem

PARSER_NAME = "xlsx-native"
PARSER_VERSION = "1.0.0"

MAX_ROWS_PER_SHEET = 5000
MAX_SHEETS = 256


def _cell_text(value, formula: str | None) -> str:
    if value is None and formula:
        return formula if formula.startswith("=") else f"={formula}"
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def parse_xlsx(data: bytes) -> ParseOutput:
    try:
        wb_values = openpyxl.load_workbook(io.BytesIO(data), data_only=True,
                                           read_only=True)
        wb_formulas = openpyxl.load_workbook(io.BytesIO(data), data_only=False,
                                             read_only=True)
    except Exception as err:
        raise ValueError(f"XLSX 结构损坏或不是有效 OOXML: {err}") from err

    blocks = []
    stats = TableStats()
    review_reasons: list[dict[str, str]] = []
    engine_notes: dict[str, str] = {}

    sheets = wb_values.sheetnames
    if len(sheets) > MAX_SHEETS:
        sheets = sheets[:MAX_SHEETS]
        review_reasons.append({
            "code": "sheets_capped",
            "detail": f"工作表数超过 {MAX_SHEETS}，仅解析前 {MAX_SHEETS} 个",
        })

    seq = BlockSeq("xlsx", with_offsets=False)  # noqa: F841 —— 统一走 sheet_seq
    for s_idx, sheet_name in enumerate(sheets, start=1):
        ws_v = wb_values[sheet_name]
        ws_f = wb_formulas[sheet_name]
        stem = safe_stem(f"s{s_idx}-{sheet_name}")
        sheet_seq = BlockSeq(f"xlsx-{stem}", with_offsets=False)
        section = [sheet_name]
        rows_v = ws_v.iter_rows(values_only=True)
        rows_f = ws_f.iter_rows(values_only=True)
        table_id = f"tbl:{s_idx}"
        header: list[str] | None = None
        row_no = 0
        emitted = 0
        for v_row, f_row in zip(rows_v, rows_f):
            if not any(c is not None and str(c).strip() for c in v_row):
                continue
            row_no += 1
            if header is None:
                header = [_cell_text(v, None) for v in v_row]
                blocks.append(sheet_seq.make(
                    "table", f"[{sheet_name}] " + " | ".join(header),
                    section_path=section,
                    table_ref={"table_id": table_id, "row": 0, "columns": header},
                ))
                continue
            emitted += 1
            if emitted > MAX_ROWS_PER_SHEET:
                review_reasons.append({
                    "code": "table_rows_capped",
                    "detail": f"工作表 {sheet_name} 行数超过 {MAX_ROWS_PER_SHEET}，"
                              f"仅解析前 {MAX_ROWS_PER_SHEET} 数据行（大型数据应走结构化查询）",
                })
                break
            cells = [
                _cell_text(v, (f if isinstance(f, str) and f.startswith("=") else None))
                for v, f in zip(v_row, f_row)
            ]
            stats.observe(len(header), len(cells))
            blocks.append(sheet_seq.make(
                "tr", " | ".join(cells), section_path=section,
                table_ref={"table_id": table_id, "row": row_no, "columns": header},
            ))

    wb_values.close()
    wb_formulas.close()

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics,
                       engine_notes=engine_notes, review_reasons=review_reasons)
