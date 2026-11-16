"""PDF 三型（文本/扫描/混合）与图片 OCR 解析回归。"""
from __future__ import annotations

import pytest

from conftest import fx, no_ocr_ctx, requires_ocr
from kb_worker.parsers import parse_bytes


def texts(out):
    return [b.text for b in out.blocks]


# ---- 文本型 PDF ----

def test_text_pdf_blocks_have_page_and_bbox(ctx):
    out = parse_bytes(fx("text.pdf"), "pdf", ctx)
    assert out.metrics.page_count == 2
    assert out.metrics.text_coverage == 1.0
    assert out.metrics.scanned_page_count == 0
    assert len(out.blocks) >= 6
    for b in out.blocks:
        assert b.page in (1, 2)
        assert b.bbox is not None and len(b.bbox) == 4
        assert b.bbox[2] > b.bbox[0] >= 0 and b.bbox[3] > b.bbox[1] >= 0
        assert b.provenance == "extracted"
    joined = "\n".join(texts(out))
    assert "差旅管理制度" in joined
    # CJK 内嵌字体数字抽取常带字距空格（5 0 0），断言按去空格归一化
    assert "一线城市住宿标准为每晚500元" in joined.replace(" ", "")


def test_corrupt_pdf_fails_closed(ctx):
    with pytest.raises(ValueError, match="损坏"):
        parse_bytes(fx("corrupt.pdf"), "pdf", ctx)


def test_blank_pdf_routes_review_when_no_ocr(no_ocr_ctx):
    out = parse_bytes(fx("blank.pdf"), "pdf", no_ocr_ctx)
    assert out.blocks == []
    assert any(r["code"] == "ocr_engine_unavailable" for r in out.review_reasons)


# ---- 扫描型 PDF（OCR） ----

@requires_ocr
def test_scanned_pdf_ocr_blocks_with_confidence_and_bbox(ctx):
    out = parse_bytes(fx("scanned.pdf"), "pdf", ctx)
    ocr_blocks = [b for b in out.blocks if b.provenance == "ocr"]
    assert len(ocr_blocks) >= 2
    assert out.metrics.scanned_page_count == 2
    assert out.metrics.text_coverage == 0.0
    assert out.metrics.ocr_mean_confidence is not None
    assert 0.0 < out.metrics.ocr_mean_confidence <= 1.0
    joined = " ".join(b.text for b in ocr_blocks).upper()
    assert "HOTEL" in joined and "500" in joined
    for b in ocr_blocks:
        assert b.page in (1, 2)
        assert b.bbox is not None and b.bbox[2] > b.bbox[0]
        assert 0.0 <= b.confidence <= 1.0


@requires_ocr
def test_hybrid_pdf_text_and_ocr_pages(ctx):
    out = parse_bytes(fx("hybrid.pdf"), "pdf", ctx)
    prov = {b.provenance for b in out.blocks}
    assert "extracted" in prov and "ocr" in prov
    assert out.metrics.page_count == 2
    assert out.metrics.scanned_page_count == 1
    assert 0.0 < out.metrics.text_coverage < 1.0
    extracted_page1 = [b for b in out.blocks if b.provenance == "extracted"]
    assert all(b.page == 1 for b in extracted_page1)


def test_scanned_pdf_without_ocr_blocks_publish(no_ocr_ctx):
    """OCR 不可用：扫描页零文本、带阻断理由 —— 不能伪装通过。"""
    out = parse_bytes(fx("scanned.pdf"), "pdf", no_ocr_ctx)
    assert out.blocks == []
    assert out.metrics.text_char_count == 0
    reasons = [r["code"] for r in out.review_reasons]
    assert "ocr_engine_unavailable" in reasons


# ---- 图片 OCR ----

@requires_ocr
@pytest.mark.parametrize("name,ext", [
    ("img_text.png", "png"),
    ("img_text.jpg", "jpg"),
    ("img_text.webp", "webp"),
    ("img_text.tiff", "tiff"),
])
def test_image_ocr_formats(ctx, name, ext):
    out = parse_bytes(fx(name), ext, ctx)
    assert out.blocks, f"{name} 应 OCR 出文本"
    joined = " ".join(b.text for b in out.blocks).upper()
    assert "INVOICE" in joined and "1250" in joined
    for b in out.blocks:
        assert b.provenance == "ocr"
        assert b.page == 1
        assert b.bbox is not None and len(b.bbox) == 4
        assert b.image_ref and b.image_ref.startswith("image://")
    assert out.metrics.ocr_mean_confidence is not None


def test_blank_image_without_ocr_gives_nothing(no_ocr_ctx):
    out = parse_bytes(fx("img_blank.png"), "png", no_ocr_ctx)
    assert out.blocks == []
    assert any(r["code"] == "ocr_engine_unavailable" for r in out.review_reasons)


def test_corrupt_image_fails(ctx):
    with pytest.raises(ValueError, match="图片损坏"):
        parse_bytes(b"\x89PNG\r\n\x1a\nGARBAGE", "png", ctx)
