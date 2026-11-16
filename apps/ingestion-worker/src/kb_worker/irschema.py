"""DocumentIR v1：解析与检索之间的稳定契约（设计 §4.4）。

- 结构必须通过 packages/contracts/schemas/document-ir.schema.json 校验
- ir_hash = 规范化 JSON（键排序、无空白）的 sha256：同一原文 + 同一解析器
  版本重复解析必须得到同一 hash（幂等与可重建性的根基）
- IR 内部禁止任何时间戳/随机数/主机名 —— 那些属于引擎指纹，落在 DB engines 列
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass, field
from typing import Any

import jsonschema
import jsonschema.validators

IR_VERSION = 1

_SCHEMA_PATHS = (
    os.environ.get("DOCUMENT_IR_SCHEMA"),
    # 仓库布局 / 容器布局两种寻径
    os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "..",
                 "packages", "contracts", "schemas", "document-ir.schema.json"),
    os.path.join(os.path.dirname(__file__), "..", "..", "..", "..",
                 "packages", "contracts", "schemas", "document-ir.schema.json"),
)

BLOCK_ID_RE = re.compile(r"^[A-Za-z0-9._:-]+$")


class IRValidationError(ValueError):
    pass


def load_schema() -> dict[str, Any]:
    for path in _SCHEMA_PATHS:
        if path and os.path.isfile(path):
            with open(path, encoding="utf-8") as fh:
                return json.load(fh)
    raise IRValidationError(
        f"找不到 document-ir.schema.json（尝试: {[p for p in _SCHEMA_PATHS if p]}）"
    )


_validator: Any = None


def validate_ir(ir: dict[str, Any]) -> None:
    """契约校验（失败即解析失败，绝不落一个不合契约的 IR）。"""
    global _validator
    if _validator is None:
        schema = load_schema()
        cls = jsonschema.validators.validator_for(schema)
        cls.check_schema(schema)
        _validator = cls(schema)
    errors = sorted(_validator.iter_errors(ir), key=lambda e: list(e.absolute_path))
    if errors:
        first = errors[0]
        loc = "/".join(str(p) for p in first.absolute_path) or "<root>"
        raise IRValidationError(f"DocumentIR 契约校验失败 @ {loc}: {first.message}")


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def ir_hash(ir: dict[str, Any]) -> str:
    return "sha256:" + hashlib.sha256(canonical_json(ir).encode("utf-8")).hexdigest()


def content_hash(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------------
# 构建器：block_id 必须由内容位置稳定派生（p12-table3-row4 风格），保证 IR 确定性
# ---------------------------------------------------------------------------

@dataclass(slots=True)
class Block:
    block_id: str
    type: str
    text: str
    provenance: str  # extracted / ocr / vision_model / derived
    confidence: float
    section_path: list[str] | None = None
    heading_level: int | None = None
    page: int | None = None
    bbox: list[float] | None = None
    text_offset: dict[str, int] | None = None
    table_ref: dict[str, Any] | None = None
    image_ref: str | None = None
    language: str | None = None
    source_object: str | None = None

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {
            "block_id": self.block_id,
            "type": self.type,
            "text": self.text,
        }
        if self.section_path is not None:
            d["section_path"] = self.section_path
        if self.heading_level is not None:
            d["heading_level"] = self.heading_level
        if self.page is not None:
            d["page"] = self.page
        if self.bbox is not None:
            d["bbox"] = self.bbox
        if self.text_offset is not None:
            d["text_offset"] = self.text_offset
        if self.table_ref is not None:
            d["table_ref"] = self.table_ref
        if self.image_ref is not None:
            d["image_ref"] = self.image_ref
        if self.language is not None:
            d["language"] = self.language
        d["confidence"] = self.confidence
        d["provenance"] = self.provenance
        if self.source_object is not None:
            d["source_object"] = self.source_object
        return d


@dataclass(slots=True)
class QualityMetrics:
    text_char_count: int = 0
    block_count: int = 0
    page_count: int = 0
    blank_page_ratio: float = 0.0
    text_coverage: float = 1.0
    ocr_mean_confidence: float | None = None
    table_integrity: float | None = None
    scanned_page_count: int = 0

    def to_dict(self) -> dict[str, float]:
        out: dict[str, float] = {
            "text_char_count": self.text_char_count,
            "block_count": self.block_count,
            "page_count": self.page_count,
            "blank_page_ratio": self.blank_page_ratio,
            "text_coverage": self.text_coverage,
            "scanned_page_count": self.scanned_page_count,
        }
        if self.ocr_mean_confidence is not None:
            out["ocr_mean_confidence"] = self.ocr_mean_confidence
        if self.table_integrity is not None:
            out["table_integrity"] = self.table_integrity
        return out


@dataclass(slots=True)
class ParseOutput:
    """单个解析器的原始产出（进入质量门禁前）。"""
    blocks: list[Block]
    metrics: QualityMetrics = field(default_factory=QualityMetrics)
    engine_notes: dict[str, str] = field(default_factory=dict)  # 引擎指纹补充
    # 需要复核的先行理由（解析器自查，如 OCR 引擎不可用、表格残缺）
    review_reasons: list[dict[str, str]] = field(default_factory=list)


def build_ir(
    *,
    doc_id: str,
    version_id: str,
    parser_name: str,
    parser_version: str,
    src_content_hash: str,  # "sha256:..."（原文）
    blocks: list[Block],
    language: str,
    quality_status: str,  # passed / review / failed —— 由质量门禁给出
    warnings: list[str] | None = None,
    metrics: dict[str, float] | None = None,
) -> dict[str, Any]:
    if not doc_id.startswith("doc:") or not version_id.startswith("ver:"):
        raise IRValidationError(f"doc_id/version_id 前缀非法: {doc_id}/{version_id}")
    for b in blocks:
        if not BLOCK_ID_RE.match(b.block_id.removeprefix("blk:")):
            raise IRValidationError(f"block_id 含非法字符: {b.block_id}")
        if b.type in ("table", "table_row") and b.table_ref is None:
            raise IRValidationError(f"表格块缺少 table_ref: {b.block_id}")
    ir = {
        "ir_version": IR_VERSION,
        "doc_id": doc_id,
        "version_id": version_id,
        "parser": {"name": parser_name, "version": parser_version},
        "content_hash": src_content_hash,
        "language": language,
        "blocks": [b.to_dict() for b in blocks],
        "quality": {
            "status": quality_status,
            "warnings": warnings or [],
            **({"metrics": metrics} if metrics is not None else {}),
        },
    }
    validate_ir(ir)
    return ir
