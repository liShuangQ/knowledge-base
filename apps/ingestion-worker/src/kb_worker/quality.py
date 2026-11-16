"""质量门禁（设计 §4.3 第 3 步；实施计划 Step 4.6）。

裁决只可能是三值：
- failed  无法可靠解析（空文档 / 极低 OCR 置信度 / 引擎在场但零产出）→ fail closed
- review  低置信度或关键对象待复核 → 阻断自动发布，进人工/视觉复核队列
- passed  自动门禁通过 → 允许进入 indexing（发布属 Step 5）

理由码（reason code）进入复核队列与日志 —— 只含码与数值，不含原文内容。
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .config import WorkerConfig
from .irschema import ParseOutput

# 阻断级理由码（其余解析器给的 reason 一律按 warning 处理：诚实记录但不拦发布）
BLOCKING_CODES = {
    "ocr_engine_unavailable",
    "low_ocr_confidence",
    "blank_page_ratio",
    "table_integrity",
}


@dataclass(slots=True)
class QualityDecision:
    status: str  # passed / review / failed
    reasons: list[dict[str, str]] = field(default_factory=list)  # 阻断级
    warnings: list[str] = field(default_factory=list)
    metrics: dict[str, float] = field(default_factory=dict)


def evaluate_quality(output: ParseOutput, config: WorkerConfig) -> QualityDecision:
    m = output.metrics
    decision = QualityDecision(status="passed")
    decision.metrics = m.to_dict()

    ocr_unavailable = any(
        r.get("code") == "ocr_engine_unavailable" for r in output.review_reasons
    )

    # 1) 空文档：没有任何可检索文本。
    #    OCR 引擎不可用时无法区分「真空」与「扫描件」→ 阻断进复核（不猜）；
    #    引擎在场仍零产出 → 确定无法可靠解析 → failed。
    if m.text_char_count < config.min_text_chars or m.block_count == 0:
        if ocr_unavailable:
            decision.reasons.append({
                "code": "ocr_engine_unavailable",
                "detail": "无文本产出且 OCR 引擎不可用：无法区分空文档与扫描件，阻断待复核",
            })
            decision.status = "review"
        else:
            decision.reasons.append({
                "code": "empty_document",
                "detail": f"解析零文本（blocks={m.block_count}, "
                          f"chars={m.text_char_count}）——不允许空内容成功",
            })
            decision.status = "failed"
        return decision

    # 2) OCR 置信度路由（仅当确实经过 OCR）
    if m.ocr_mean_confidence is not None:
        conf = m.ocr_mean_confidence
        if conf < config.ocr_failed_confidence:
            decision.reasons.append({
                "code": "low_ocr_confidence",
                "detail": f"OCR 均值置信度 {conf:.3f} < {config.ocr_failed_confidence}"
                          f"（无法可靠解析）",
            })
            decision.status = "failed"
            return decision
        if conf < config.ocr_review_confidence:
            decision.reasons.append({
                "code": "low_ocr_confidence",
                "detail": f"OCR 均值置信度 {conf:.3f} < {config.ocr_review_confidence}，"
                          f"需视觉复核/人工复核",
            })
            decision.status = "review"

    # 3) 空白页比例（PDF/演示文稿等分页文档）
    if m.page_count > 0 and m.blank_page_ratio > config.blank_page_ratio_review:
        decision.reasons.append({
            "code": "blank_page_ratio",
            "detail": f"空白页占比 {m.blank_page_ratio:.2f} > "
                      f"{config.blank_page_ratio_review}",
        })
        decision.status = "review"

    # 4) 表格完整性
    if m.table_integrity is not None and m.table_integrity < config.table_integrity_review:
        decision.reasons.append({
            "code": "table_integrity",
            "detail": f"表格行列一致率 {m.table_integrity:.2f} < "
                      f"{config.table_integrity_review}",
        })
        decision.status = "review"

    # 5) 解析器自查理由：阻断级合并，其余降为 warning（父内容已如实解析）
    for reason in output.review_reasons:
        code = reason.get("code", "unknown")
        if code in BLOCKING_CODES and code != "ocr_engine_unavailable":
            decision.reasons.append(reason)
            decision.status = "review"
        elif code == "ocr_engine_unavailable":
            # 扫描页存在但引擎不可用：即使有部分文本页也阻断（混合型不能只发文本页）
            if not any(r["code"] == code for r in decision.reasons):
                decision.reasons.append(reason)
                decision.status = "review"
        else:
            decision.warnings.append(f"{code}: {reason.get('detail', '')}".strip())

    if output.engine_notes.get("warnings"):
        decision.warnings.append(output.engine_notes["warnings"])

    return decision
