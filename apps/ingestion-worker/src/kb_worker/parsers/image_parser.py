"""图片（PNG/JPEG/TIFF/WebP）：整图 OCR，词聚合成行块（bbox 用像素坐标）。

- OCR 不可用：不产任何文本，进 quality_review（reason=ocr_engine_unavailable）。
- OCR 零结果：空白/无文字图片 → 空文档 → 质量门禁 failed（不能空内容成功）。
image_ref 记录图片尺寸（image://{w}x{h}），bbox 单位 = 像素。
"""
from __future__ import annotations

import io

from PIL import Image

from ..irschema import Block, ParseOutput, QualityMetrics
from ..ocr import OcrEngine
from .common import BlockSeq

PARSER_NAME = "image-ocr"
PARSER_VERSION = "1.0.0"


def parse_image(data: bytes, *, ocr_engine: OcrEngine) -> ParseOutput:
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except Exception as err:
        raise ValueError(f"图片损坏或格式不符: {err}") from err

    blocks: list[Block] = []
    review_reasons: list[dict[str, str]] = []
    confidences: list[float] = []

    if image.mode not in ("RGB", "L"):
        image = image.convert("RGB")

    if ocr_engine.available():
        result = ocr_engine.image_to_words(image)
        from .pdf_parser import _words_to_lines

        seq = BlockSeq("img-p001", with_offsets=False)
        for line_words in _words_to_lines(result.words):
            text_val = " ".join(w.text for w in line_words).strip()
            if not text_val:
                continue
            conf = sum(w.conf for w in line_words) / len(line_words)
            confidences.append(conf)
            blocks.append(seq.make(
                "p", text_val,
                page=1,
                bbox=[
                    min(w.bbox[0] for w in line_words),
                    min(w.bbox[1] for w in line_words),
                    max(w.bbox[2] for w in line_words),
                    max(w.bbox[3] for w in line_words),
                ],
                provenance="ocr", confidence=conf,
                image_ref=f"image://{result.width}x{result.height}",
                source_object="page://1",
            ))
    else:
        review_reasons.append({
            "code": "ocr_engine_unavailable",
            "detail": "OCR 引擎不可用：图片未产生任何文本（不伪造内容）",
        })

    engine_notes = {
        "format": image.format or "unknown",
        "size": f"{image.width}x{image.height}",
    }
    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        page_count=1,
        ocr_mean_confidence=(
            round(sum(confidences) / len(confidences), 4) if confidences else None
        ),
    )
    return ParseOutput(blocks=blocks, metrics=metrics,
                       engine_notes=engine_notes, review_reasons=review_reasons)
