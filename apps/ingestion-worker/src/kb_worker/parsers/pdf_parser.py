"""PDF 三型混合解析：文本型 / 扫描型 / 混合型。

- 文本页：pypdfium2 读取字符与坐标并聚合成行，输出页码 + top-left bbox（pt）。
- 扫描页（每页可抽取字符 < 阈值）：页面渲染 200dpi → OCR → 词聚合成行块
  （provenance=ocr，行置信度 = 词均值）。
- OCR 引擎不可用时：扫描页不出任何猜测文本，整篇进 quality_review
  （reason=ocr_engine_unavailable），绝不伪装通过。
- 加密 / 损坏 PDF：明确失败（fail closed）。
"""
from __future__ import annotations

import io

import pypdfium2 as pdfium
from pypdf import PdfReader

from ..irschema import Block, ParseOutput, QualityMetrics
from ..ocr import OcrEngine
from .common import BlockSeq, TableStats

PARSER_NAME = "hybrid-pdf"
PARSER_VERSION = "2.0.0"

OCR_DPI = 200
MIN_WORDS_PER_LINE = 1


def parse_pdf(
    data: bytes,
    *,
    ocr_engine: OcrEngine,
    scanned_chars_per_page: int = 32,
    max_pages: int = 500,
    max_page_pts: float = 20000.0,
) -> ParseOutput:
    doc = _open_pdf(data)
    try:
        page_count = len(doc)
        if page_count == 0:
            raise ValueError("PDF 无任何页面（空文档）")

        pages_over_limit = page_count > max_pages
        render_pages = min(page_count, max_pages)

        blocks: list[Block] = []
        stats = TableStats()
        scanned_pages: list[int] = []
        blank_pages = 0
        ocr_confidences: list[float] = []
        review_reasons: list[dict[str, str]] = []
        ocr_unavailable_pages: list[int] = []
        oversized_pages: list[int] = []
        engine_notes = {
            "pypdfium2": str(pdfium.PYPDFIUM_INFO),
            "pdfium": str(pdfium.PDFIUM_INFO),
        }

        if pages_over_limit:
            review_reasons.append({
                "code": "pdf_pages_exceeded",
                "detail": f"PDF 页数 {page_count} 超过上限 {max_pages}，"
                          f"仅解析前 {max_pages} 页，剩余页未渲染（人工复核）",
            })

        for pno in range(render_pages):
            page = doc[pno]
            try:
                page_width, page_height = page.get_size()
                page_no = pno + 1
                seq = BlockSeq(f"pdf-p{page_no:03d}", with_offsets=False)
                lines = _extract_lines(page, page_width, page_height)
                char_count = sum(len(text) for text, _ in lines)
                page_oversized = (
                    page_width > max_page_pts or page_height > max_page_pts
                )

                if char_count >= scanned_chars_per_page:
                    for text, bbox in lines:
                        blocks.append(seq.make("p", text, page=page_no, bbox=bbox))
                elif page_oversized:
                    oversized_pages.append(page_no)
                else:
                    scanned_pages.append(page_no)
                    got_text = False
                    if ocr_engine.available():
                        bitmap = page.render(scale=OCR_DPI / 72.0)
                        try:
                            image = bitmap.to_pil()
                            result = ocr_engine.image_to_words(image)
                        finally:
                            bitmap.close()
                        ocr_lines = _words_to_lines(result.words)
                        for line_words in ocr_lines:
                            text_val = " ".join(w.text for w in line_words).strip()
                            if not text_val:
                                continue
                            got_text = True
                            conf = sum(w.conf for w in line_words) / len(line_words)
                            ocr_confidences.append(conf)
                            x1 = min(w.bbox[0] for w in line_words) / OCR_DPI * 72.0
                            y1 = min(w.bbox[1] for w in line_words) / OCR_DPI * 72.0
                            x2 = max(w.bbox[2] for w in line_words) / OCR_DPI * 72.0
                            y2 = max(w.bbox[3] for w in line_words) / OCR_DPI * 72.0
                            blocks.append(seq.make(
                                "p", text_val, page=page_no,
                                bbox=[x1, y1, x2, y2],
                                provenance="ocr", confidence=conf,
                                source_object=f"page://{page_no}",
                            ))
                    if not got_text:
                        blank_pages += 1
                        if not ocr_engine.available():
                            ocr_unavailable_pages.append(page_no)
            finally:
                page.close()

        if ocr_unavailable_pages:
            review_reasons.append({
                "code": "ocr_engine_unavailable",
                "detail": f"{len(ocr_unavailable_pages)} 页为扫描内容且 OCR 引擎不可用，"
                          f"未产生任何文本（等待引擎/人工复核，不伪造内容）",
            })
        if oversized_pages:
            review_reasons.append({
                "code": "pdf_page_oversized",
                "detail": f"{len(oversized_pages)} 页页面尺寸超过 {max_page_pts}pt 上限，"
                          f"已跳过 OCR 渲染（防内存放大；页码: "
                          f"{', '.join(str(p) for p in oversized_pages[:10])}"
                          f"{'…' if len(oversized_pages) > 10 else ''}）",
            })

        metrics = QualityMetrics(
            text_char_count=sum(len(b.text) for b in blocks),
            block_count=len(blocks),
            page_count=page_count,
            blank_page_ratio=round(blank_pages / page_count, 4),
            text_coverage=round((page_count - len(scanned_pages)) / page_count, 4),
            ocr_mean_confidence=(
                round(sum(ocr_confidences) / len(ocr_confidences), 4)
                if ocr_confidences else None
            ),
            scanned_page_count=len(scanned_pages),
            table_integrity=stats.integrity,
        )
        return ParseOutput(blocks=blocks, metrics=metrics,
                           engine_notes=engine_notes, review_reasons=review_reasons)
    finally:
        doc.close()


def _open_pdf(data: bytes):
    try:
        reader = PdfReader(io.BytesIO(data))
    except Exception as err:
        raise ValueError(f"PDF 无法打开（损坏或非 PDF）: {err}") from err
    if reader.is_encrypted:
        raise ValueError("PDF 已加密（fail closed，不做密码猜测）")
    try:
        return pdfium.PdfDocument(data)
    except Exception as err:
        raise ValueError(f"PDF 无法打开（损坏或非 PDF）: {err}") from err


def _extract_lines(
    page, page_width: float, page_height: float
) -> list[tuple[str, list[float]]]:
    textpage = page.get_textpage()
    try:
        count = textpage.count_chars()
        if count <= 0:
            return []
        lines: list[tuple[str, list[float]]] = []
        chars: list[str] = []
        boxes: list[tuple[float, float, float, float]] = []

        def flush() -> None:
            text = "".join(chars).strip()
            if text and boxes:
                x0 = max(0.0, min(b[0] for b in boxes))
                y0 = max(0.0, min(b[1] for b in boxes))
                x1 = min(page_width, max(b[2] for b in boxes))
                y1 = min(page_height, max(b[3] for b in boxes))
                top = max(0.0, page_height - y1)
                bottom = min(page_height, page_height - y0)
                if x1 <= x0:
                    x1 = x0 + 0.01
                if bottom <= top:
                    bottom = top + 0.01
                lines.append((
                    text,
                    [round(x0, 2), round(top, 2), round(x1, 2), round(bottom, 2)],
                ))
            chars.clear()
            boxes.clear()

        for idx in range(count):
            ch = textpage.get_text_range(idx, 1)
            if ch in ("\r", "\n"):
                flush()
                continue
            if not ch:
                continue
            chars.append(ch)
            if ch.strip():
                boxes.append(textpage.get_charbox(idx))
        flush()
        return lines
    finally:
        textpage.close()


def _words_to_lines(words):
    """词 → 行：按 y 中心聚类（同一行内的词按 x 排序）。"""
    if not words:
        return []
    ws = sorted(words, key=lambda w: ((w.bbox[1] + w.bbox[3]) / 2.0, w.bbox[0]))
    lines: list[list] = []
    current: list = []
    current_y: float | None = None
    for w in ws:
        y = (w.bbox[1] + w.bbox[3]) / 2.0
        height = max(w.bbox[3] - w.bbox[1], 1.0)
        if current_y is None or abs(y - current_y) <= height * 0.6:
            current.append(w)
            current_y = y if current_y is None else (current_y + y) / 2.0
        else:
            lines.append(sorted(current, key=lambda x: x.bbox[0]))
            current = [w]
            current_y = y
    if current:
        lines.append(sorted(current, key=lambda x: x.bbox[0]))
    return [ln for ln in lines if len(ln) >= MIN_WORDS_PER_LINE]
