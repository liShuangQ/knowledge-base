"""CSV / TSV：表头、行组、数据类型线索；一致性即表格完整性指标。"""
from __future__ import annotations

import csv
import io

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats

PARSER_NAME = "delimited-native"
PARSER_VERSION = "1.0.0"

MAX_ROWS = 20_000


def parse_delimited(data: bytes, delimiter: str) -> ParseOutput:
    try:
        text = data.decode("utf-8-sig")  # 容忍 BOM（Excel 导出常见）
    except UnicodeDecodeError as err:
        raise ValueError(f"表格数据非 UTF-8 编码: {err}") from err

    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows = [row for row in reader if any(cell.strip() for cell in row)]
    if not rows:
        return ParseOutput(blocks=[], metrics=QualityMetrics())

    review_reasons: list[dict[str, str]] = []
    truncated = False
    if len(rows) > MAX_ROWS:
        rows = rows[:MAX_ROWS]
        truncated = True
        review_reasons.append({
            "code": "table_rows_capped",
            "detail": f"行数超过 {MAX_ROWS}，仅解析前 {MAX_ROWS} 行（大型数据应走结构化查询）",
        })

    seq = BlockSeq("csv")
    blocks = []
    stats = TableStats()
    header = rows[0]
    table_id = "tbl:1"
    blocks.append(seq.make(
        "table", " | ".join(header),
        table_ref={"table_id": table_id, "row": 0, "columns": header},
    ))
    for r, row in enumerate(rows[1:], start=1):
        stats.observe(len(header), len(row))
        blocks.append(seq.make(
            "tr", " | ".join(row),
            table_ref={"table_id": table_id, "row": r, "columns": header},
        ))

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    out = ParseOutput(blocks=blocks, metrics=metrics,
                      review_reasons=review_reasons)
    if truncated:
        out.engine_notes["truncated"] = "true"
    return out
