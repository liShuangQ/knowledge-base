"""图片（PNG/JPEG/TIFF/WebP）：整图 OCR，词聚合成行块（bbox 用像素坐标）。

- OCR 不可用：不产任何文本，进 quality_review（reason=ocr_engine_unavailable）。
- OCR 零结果：空白/无文字图片 → 空文档 → 质量门禁 failed（不能空内容成功）。
- H2 像素限额：Pillow 解码前按头部声明的 width×height 预检（同步收紧
  Image.MAX_IMAGE_PIXELS），超限明确失败——防构造超大位图打爆 worker 内存。
image_ref 记录图片尺寸（image://{w}x{h}），bbox 单位 = 像素。
"""
from __future__ import annotations

import io

from PIL import Image

from ..irschema import Block, ParseOutput, QualityMetrics
from ..ocr import OcrEngine
from .common import BlockSeq

PARSER_NAME = "image-ocr"
PARSER_VERSION = "1.1.0"


def parse_image(
    data: bytes, *, ocr_engine: OcrEngine, max_pixels: int = 64_000_000
) -> ParseOutput:
    # 同步收紧 Pillow 自身的解码炸弹保护（默认 ~178MP 过宽；解压后
    # 178MP RGB ≈ 536MB/张 × batch 3 可打满 worker 内存）。
    # 临时设置 + finally 恢复：MAX_IMAGE_PIXELS 是进程全局，参数化调用
    # 不得污染其他解析（worker 单进程串行解析，无并发竞争）。
    prev_limit = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = max_pixels
    try:
        image = Image.open(io.BytesIO(data))
        # 头部声明尺寸预检（Pillow 的守卫在 open 即触发，这里给统一口径）
        if image.width * image.height > max_pixels:
            raise ValueError(
                f"图片像素超限: {image.width}x{image.height} > {max_pixels}"
            )
        image.load()
        if image.width * image.height > max_pixels:
            raise ValueError(
                f"图片实际像素超限（声明与实际不符）: {image.width}x{image.height}"
            )
    except Image.DecompressionBombError as err:
        raise ValueError(f"图片像素超限（解压炸弹防护）: {err}") from err
    except ValueError:
        raise
    except Exception as err:
        raise ValueError(f"图片损坏或格式不符: {err}") from err
    finally:
        Image.MAX_IMAGE_PIXELS = prev_limit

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
