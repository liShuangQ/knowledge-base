"""解析器公共设施：block_id 生成、text_offset 分配、表格完整性统计。

block_id 规则：blk:{stem}-{kind}-{序号}，stem 来自解析器（如 p12、md、xlsx-Sheet1）。
同一原文 + 同一解析器版本下序号由遍历顺序决定 —— 保证 IR 完全确定。
"""
from __future__ import annotations

import re

from ..irschema import Block

_SAFE_ID = re.compile(r"[^A-Za-z0-9._-]")


def safe_stem(name: str) -> str:
    """把文件名/工作表名等净化为可进 block_id 的片段。"""
    stem = _SAFE_ID.sub("_", name.strip())
    return stem[:48] or "x"


class BlockSeq:
    """带序号的 block 构建器；text_offset 在无坐标文档（TXT/MD/HTML…）上顺序分配。"""

    def __init__(self, stem: str, *, with_offsets: bool = True) -> None:
        self.stem = stem
        self.with_offsets = with_offsets
        self._counters: dict[str, int] = {}
        self._offset = 0  # 全文字符游标（含块间换行）

    def next_id(self, kind: str) -> str:
        n = self._counters.get(kind, 0) + 1
        self._counters[kind] = n
        return f"blk:{self.stem}-{kind}-{n:04d}"

    def make(
        self,
        kind: str,
        text: str,
        *,
        provenance: str = "extracted",
        confidence: float = 1.0,
        section_path: list[str] | None = None,
        heading_level: int | None = None,
        page: int | None = None,
        bbox: list[float] | None = None,
        table_ref: dict | None = None,
        image_ref: str | None = None,
        language: str | None = None,
        source_object: str | None = None,
        with_offset: bool | None = None,
    ) -> Block:
        use_offset = self.with_offsets if with_offset is None else with_offset
        block = Block(
            block_id=self.next_id(kind),
            type={
                "h": "heading", "p": "paragraph", "li": "list_item",
                "code": "code_block", "tr": "table_row", "table": "table",
                "img": "image", "caption": "figure_caption",
                "hdr": "header", "ftr": "footer", "ann": "annotation",
                "fn": "footnote",
            }[kind],
            text=text,
            provenance=provenance,
            confidence=round(min(max(confidence, 0.0), 1.0), 4),
            section_path=list(section_path) if section_path else None,
            heading_level=heading_level,
            page=page,
            bbox=[round(v, 2) for v in bbox] if bbox else None,
            table_ref=table_ref,
            image_ref=image_ref,
            language=language,
            source_object=source_object,
        )
        if use_offset:
            start = self._offset
            self._offset += len(text) + 1  # 块间以单个换行分隔
            block.text_offset = {"start": start, "end": start + len(text)}
        return block


class TableStats:
    """表格完整性：数据行列数与表头一致的比例。"""

    def __init__(self) -> None:
        self.rows_total = 0
        self.rows_consistent = 0

    def observe(self, header_width: int, row_width: int) -> None:
        self.rows_total += 1
        if row_width == header_width:
            self.rows_consistent += 1

    @property
    def integrity(self) -> float | None:
        if self.rows_total == 0:
            return None
        return round(self.rows_consistent / self.rows_total, 4)
