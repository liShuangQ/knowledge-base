"""质量门禁路由：failed / review / passed 三值裁决（实施计划 Step 4.6）。"""
from __future__ import annotations

from dataclasses import dataclass, field

from conftest import fx
from kb_worker.config import WorkerConfig
from kb_worker.irschema import ParseOutput, QualityMetrics
from kb_worker.parsers import ParseContext, parse_bytes
from kb_worker.quality import evaluate_quality


def make_config(**overrides) -> WorkerConfig:
    base = dict(
        database_url="x", s3_endpoint="x", s3_access_key="x",
        s3_secret_access_key="x", s3_bucket="x", s3_region="r",
        clamav_host="x", clamav_port=3310, clamav_timeout_ms=1000,
    )
    base.update(overrides)
    return WorkerConfig(**base)


def empty_output(**metric_overrides) -> ParseOutput:
    metrics = QualityMetrics(**metric_overrides)
    return ParseOutput(blocks=[], metrics=metrics)


def test_empty_document_fails_closed(ctx):
    out = parse_bytes(b"", "txt", ctx)
    decision = evaluate_quality(out, make_config())
    assert decision.status == "failed"
    assert decision.reasons[0]["code"] == "empty_document"


def test_empty_with_ocr_unavailable_routes_review_not_guess(ctx):
    """引擎不可用时无法区分空文档/扫描件 → 阻断进复核，绝不 failed 后丢弃，
    也绝不出现在内容上「假装成功」。"""
    metrics = QualityMetrics(text_char_count=0, block_count=0)
    out = ParseOutput(
        blocks=[], metrics=metrics,
        review_reasons=[{"code": "ocr_engine_unavailable", "detail": "x"}],
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "review"
    assert decision.reasons[0]["code"] == "ocr_engine_unavailable"


def test_low_ocr_confidence_routes_review():
    out = ParseOutput(
        blocks=[],
        metrics=QualityMetrics(text_char_count=100, block_count=3,
                               ocr_mean_confidence=0.55),
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "review"
    assert decision.reasons[0]["code"] == "low_ocr_confidence"


def test_extreme_low_ocr_confidence_fails():
    out = ParseOutput(
        blocks=[],
        metrics=QualityMetrics(text_char_count=100, block_count=3,
                               ocr_mean_confidence=0.10),
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "failed"
    assert decision.reasons[0]["code"] == "low_ocr_confidence"


def test_good_ocr_confidence_passes():
    out = ParseOutput(
        blocks=[],
        metrics=QualityMetrics(text_char_count=100, block_count=3,
                               ocr_mean_confidence=0.93),
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "passed"


def test_blank_page_ratio_routes_review(ctx):
    # 3 页中 2 页空白（无 OCR 可用路径下构造）
    out = ParseOutput(
        blocks=[],
        metrics=QualityMetrics(text_char_count=100, block_count=5,
                               page_count=3, blank_page_ratio=0.667),
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "review"
    assert decision.reasons[0]["code"] == "blank_page_ratio"


def test_table_integrity_routes_review(ctx):
    out = parse_bytes("a,b\n1,2\n3\n4,5\n6,7\n".encode(), "csv", ctx)
    decision = evaluate_quality(out, make_config())
    assert out.metrics.table_integrity < 0.90
    assert decision.status == "review"
    assert decision.reasons[0]["code"] == "table_integrity"


def test_parser_warning_reasons_do_not_block(ctx):
    """非阻断级理由（如表格行数截断）→ warning，不拦发布。"""
    out = ParseOutput(
        blocks=[],
        metrics=QualityMetrics(text_char_count=500, block_count=20),
        review_reasons=[{"code": "table_rows_capped", "detail": "capped"}],
    )
    decision = evaluate_quality(out, make_config())
    assert decision.status == "passed"
    assert any("table_rows_capped" in w for w in decision.warnings)


def test_scanned_pdf_no_ocr_full_routing(no_ocr_ctx):
    """端到端路由（无 OCR 引擎）：扫描件 → review + 阻断理由。"""
    out = parse_bytes(fx("scanned.pdf"), "pdf", no_ocr_ctx)
    decision = evaluate_quality(out, make_config())
    assert decision.status == "review"
    assert decision.reasons[0]["code"] == "ocr_engine_unavailable"
    assert decision.metrics["text_char_count"] == 0


def test_text_pdf_passes_gates(ctx):
    out = parse_bytes(fx("text.pdf"), "pdf", ctx)
    decision = evaluate_quality(out, make_config())
    assert decision.status == "passed"
    assert decision.metrics["page_count"] == 2
    assert decision.metrics["text_coverage"] == 1.0
