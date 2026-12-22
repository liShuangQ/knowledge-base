"""PDF 三型（文本/扫描/混合）与图片 OCR 解析回归。"""
from __future__ import annotations

import io

import pytest

from conftest import fx, no_ocr_ctx, requires_ocr
from kb_worker.parsers import parse_bytes


def texts(out):
    return [b.text for b in out.blocks]


def _make_pdf(
    pages: int = 1,
    page_size: tuple[float, float] = (595, 842),
    text_prefix: str | None = None,
) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=page_size)
    for i in range(pages):
        if text_prefix:
            c.drawString(72, page_size[1] - 72, f"{text_prefix}-{i + 1}")
        c.showPage()
    c.save()
    return buf.getvalue()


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


# ---- H2 资源限额（解析器炸弹防护） ----

def test_pdf_pages_over_limit_routes_review(ctx):
    """页数超上限：只解析前 N 页，整篇进 quality_review（人工裁决）。"""
    from kb_worker.parsers.pdf_parser import parse_pdf

    out = parse_pdf(
        _make_pdf(pages=5, text_prefix="page"), ocr_engine=ctx.ocr, max_pages=2
    )
    assert out.metrics.page_count == 5  # 指标如实报总页数
    codes = [r["code"] for r in out.review_reasons]
    assert "pdf_pages_exceeded" in codes
    # 只解析前 2 页：块的页码不超过 2
    assert all(b.page <= 2 for b in out.blocks)


def test_pdf_oversized_page_skips_render_routes_review(ctx):
    """MediaBox 攻击者可控：超大页跳过 OCR 渲染并进 review，不炸内存。"""
    from kb_worker.parsers.pdf_parser import parse_pdf

    out = parse_pdf(
        _make_pdf(pages=1, page_size=(30000, 100)),
        ocr_engine=ctx.ocr,
        max_pages=10,
    )
    codes = [r["code"] for r in out.review_reasons]
    assert "pdf_page_oversized" in codes
    assert out.metrics.scanned_page_count == 0  # 超大页未进渲染路径


def test_image_pixel_limit_rejected_before_decode(ctx):
    """像素超限：解码前按头部声明预检拒绝（fail closed）。"""
    import io

    from PIL import Image

    from kb_worker.parsers.image_parser import parse_image

    img = Image.new("RGB", (64, 64), color=(255, 255, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    with pytest.raises(ValueError, match="像素超限"):
        parse_image(buf.getvalue(), ocr_engine=ctx.ocr, max_pixels=100)
