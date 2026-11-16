"""OCR 引擎适配器（设计 §4.3「本地第一」）。

- TesseractOcrEngine：本地真实引擎（pytesseract + tesseract 二进制），
  输出词级 bbox 与逐词置信度 —— provenance=ocr，置信度进入质量路由。
- NullOcrEngine：引擎不可用（未安装/未配置）。绝不做猜测文本：
  扫描页保持空，文档被路由到 quality_review（阻断发布），不能伪装通过。

视觉模型复核（VLM）走 vision.py 的独立适配器；OCR 结果与视觉模型描述分开保存。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from PIL import Image


@dataclass(slots=True)
class OcrWord:
    text: str
    conf: float  # 0..1
    bbox: tuple[float, float, float, float]  # 像素坐标（图片坐标系，y 向下）

    @property
    def valid(self) -> bool:
        return self.conf >= 0.0 and self.text.strip() != ""


@dataclass(slots=True)
class OcrPageResult:
    words: list[OcrWord]
    width: int
    height: int

    @property
    def mean_confidence(self) -> float | None:
        words = [w for w in self.words if w.text.strip()]
        if not words:
            return None
        return sum(w.conf for w in words) / len(words)


class OcrEngine(Protocol):
    name: str
    version: str

    def available(self) -> bool: ...

    def image_to_words(self, image: Image.Image) -> OcrPageResult:
        """整页 OCR：返回词级文本 + 置信度 + 像素 bbox。"""
        ...


class TesseractOcrEngine:
    def __init__(self, languages: str = "chi_sim+eng") -> None:
        self.languages = languages
        import pytesseract

        self._pytesseract = pytesseract
        self.name = "tesseract"
        self.version = pytesseract.get_tesseract_version()

    def available(self) -> bool:
        try:
            self._pytesseract.get_tesseract_version()
            return True
        except Exception:
            return False

    def image_to_words(self, image: Image.Image) -> OcrPageResult:
        # image_to_data：词级输出（含 conf）。psm 6 = 假定单一均匀文本块。
        data = self._pytesseract.image_to_data(
            image,
            lang=self.languages,
            config="--psm 6",
            output_type=self._pytesseract.Output.DICT,
        )
        words: list[OcrWord] = []
        n = len(data["text"])
        for i in range(n):
            text = (data["text"][i] or "").strip()
            try:
                conf = float(data["conf"][i]) / 100.0
            except (TypeError, ValueError):
                conf = -1.0
            if not text or conf < 0:
                continue
            x, y, w, h = (
                data["left"][i], data["top"][i],
                data["width"][i], data["height"][i],
            )
            words.append(OcrWord(text=text, conf=min(conf, 1.0),
                                 bbox=(float(x), float(y), float(x + w), float(y + h))))
        return OcrPageResult(words=words, width=image.width, height=image.height)


class NullOcrEngine:
    """引擎不可用：available()=False，调用即抛（调用方必须先检查）。"""

    name = "ocr-unavailable"
    version = "none"

    def available(self) -> bool:
        return False

    def image_to_words(self, image: Image.Image) -> OcrPageResult:
        raise RuntimeError("OCR 引擎不可用（NullOcrEngine 不产生任何猜测文本）")


def make_ocr_engine(config_name: str, languages: str) -> OcrEngine:
    if config_name.lower() in ("disabled", "none", "off"):
        return NullOcrEngine()
    try:
        engine = TesseractOcrEngine(languages)
        if engine.available():
            return engine
    except Exception:
        pass
    return NullOcrEngine()
