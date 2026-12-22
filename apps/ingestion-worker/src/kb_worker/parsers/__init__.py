"""解析器注册表：扩展名 → 格式专用解析器（设计 §4.3「本地第一」）。

所有解析器输出同一 ParseOutput → DocumentIR；不允许解析器直接决定检索 chunk。
ctx 承载跨解析器资源（OCR 引擎、视觉适配器、clamd、限额、展开深度）。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from ..config import WorkerConfig
from ..irschema import ParseOutput
from ..ocr import OcrEngine, make_ocr_engine
from ..vision import VisionReviewAdapter, make_vision_adapter
from ..clamd import clamd_scan_bytes


@dataclass(slots=True)
class ParseContext:
    config: WorkerConfig
    ocr: OcrEngine = field(default_factory=lambda: make_ocr_engine("tesseract", "chi_sim+eng"))
    vision: VisionReviewAdapter = field(
        default_factory=lambda: make_vision_adapter(None, None, None)
    )
    depth: int = 0  # 受控展开深度（根文档 = 0）
    # 测试注入点：无 clamd 环境下的确定性替身（生产不设置）
    clamd_fn: Callable[[bytes], "str | None"] | None = None

    def child(self) -> "ParseContext":
        return ParseContext(config=self.config, ocr=self.ocr, vision=self.vision,
                            depth=self.depth + 1, clamd_fn=self.clamd_fn)

    def clamd_scan(self, data: bytes) -> str | None:
        """逐条目/附件扫描；返回恶意签名或 None。不可用抛 ClamdUnavailableError。"""
        if self.clamd_fn is not None:
            return self.clamd_fn(data)
        return clamd_scan_bytes(self.config.clamav_host, self.config.clamav_port,
                                data, self.config.clamav_timeout_ms)


ParserFn = Callable[[bytes, ParseContext], ParseOutput]

# 扩展名 → 解析函数；名字/版本在函数体内由各解析器模块提供（PARSER_META）
REGISTRY: dict[str, ParserFn] = {}
PARSER_META: dict[str, tuple[str, str]] = {}

# 可选 Docling 适配器覆盖的扩展名（与 docling_adapter.DOCLING_EXTENSIONS 一致；
# 此处复制常量是为了避免默认环境 import docling 依赖）。
DOCLING_EXTENSIONS = frozenset({"pdf", "docx", "pptx", "xlsx", "html", "htm"})


def _register(*extensions: str, name: str, version: str):
    def wrap(fn: ParserFn):
        for ext in extensions:
            REGISTRY[ext] = fn
            PARSER_META[ext] = (name, version)
        return fn
    return wrap


@_register("txt", name="plain-text", version="1.0.0")
def _txt(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .textlike import parse_txt

    return parse_txt(data)


@_register("md", name="markdown-native", version="1.0.0")
def _md(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .markdown_parser import parse_markdown

    return parse_markdown(data)


@_register("html", "htm", name="html-native", version="1.0.0")
def _html(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .html_parser import parse_html

    return parse_html(data)


@_register("json", name="json-native", version="1.0.0")
def _json(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .structext import parse_json

    return parse_json(data)


@_register("xml", name="xml-native", version="1.0.0")
def _xml(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .structext import parse_xml

    return parse_xml(data)


@_register("csv", name="delimited-native", version="1.0.0")
def _csv(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .tabledata import parse_delimited

    return parse_delimited(data, ",")


@_register("tsv", name="delimited-native", version="1.0.0")
def _tsv(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .tabledata import parse_delimited

    return parse_delimited(data, "\t")


@_register("docx", name="docx-native", version="1.0.0")
def _docx(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .docx_parser import parse_docx

    return parse_docx(data)


@_register("xlsx", name="xlsx-native", version="1.0.0")
def _xlsx(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .xlsx_parser import parse_xlsx

    return parse_xlsx(data)


@_register("pptx", name="pptx-native", version="1.0.0")
def _pptx(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .pptx_parser import parse_pptx

    return parse_pptx(data)


@_register("pdf", name="hybrid-pdf", version="2.0.0")
def _pdf(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .pdf_parser import parse_pdf

    return parse_pdf(
        data,
        ocr_engine=ctx.ocr,
        scanned_chars_per_page=ctx.config.pdf_scanned_chars_per_page,
        max_pages=ctx.config.max_pdf_pages,
        max_page_pts=ctx.config.max_pdf_page_pts,
    )


@_register("png", "jpg", "jpeg", "webp", "tif", "tiff", name="image-ocr", version="1.1.0")
def _image(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .image_parser import parse_image

    return parse_image(
        data, ocr_engine=ctx.ocr, max_pixels=ctx.config.max_image_pixels
    )


@_register("eml", name="eml-native", version="1.0.0")
def _eml(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .emailmsg import parse_eml

    return parse_eml(data, ctx=ctx)


@_register("msg", name="msg-native", version="1.0.0")
def _msg(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .emailmsg import parse_msg

    return parse_msg(data, ctx=ctx)


@_register("zip", name="zip-controlled", version="1.0.0")
def _zip(data: bytes, ctx: ParseContext) -> ParseOutput:
    from .zip_parser import parse_zip

    return parse_zip(data, ctx=ctx)


def parser_info(
    extension: str, *, docling_enabled: bool = False
) -> tuple[str, str]:
    """(parser_name, parser_version)；不支持的扩展名明确报错。"""
    if docling_enabled and extension in DOCLING_EXTENSIONS:
        return ("docling-adapter", "1.0.0")
    meta = PARSER_META.get(extension)
    if meta is None:
        from ..detect import FormatError

        raise FormatError(f"不支持的扩展名: {extension!r}")
    return meta


def parse_bytes(data: bytes, extension: str, ctx: ParseContext) -> ParseOutput:
    if ctx.config.docling_enabled and extension in DOCLING_EXTENSIONS:
        from .docling_adapter import parse_with_docling

        return parse_with_docling(data, extension)
    fn = REGISTRY.get(extension)
    if fn is None:
        from ..detect import FormatError

        raise FormatError(f"不支持的扩展名: {extension!r}（明确失败，不做空解析）")
    return fn(data, ctx)
