"""可选开源复杂文档解析适配层（Docling，MIT License）。

定位：默认解析链路保持 pypdfium2/pypdf / python-docx / Tesseract 不变；启用
``DOCLING_ENABLED=true`` 后，PDF/DOCX/PPTX/XLSX/HTML 先由 Docling 做布局、
表格与阅读顺序识别，导出 Markdown，再交给本仓库的 Markdown 解析器生成
统一 DocumentIR——不改变 IR 契约、质量门禁、分块与检索链路。

为什么可选而不是默认依赖：
- Docling 会引入 PyTorch 等大体积依赖，默认镜像保持轻量；
- 复杂布局解析效果需按业务语料验证，不能让未验证的模型改变默认解析语义。

启用方式：
    pip install -r requirements-docling.txt
    DOCLING_ENABLED=true
首次运行 Docling 需要下载模型（离线环境可设置 DOCLING_ARTIFACTS_PATH）。
"""
from __future__ import annotations

import os
import tempfile
from typing import Any

from ..irschema import ParseOutput
from .markdown_parser import parse_markdown

PARSER_NAME = "docling-adapter"
PARSER_VERSION = "1.0.0"

DOCLING_EXTENSIONS = frozenset({"pdf", "docx", "pptx", "xlsx", "html", "htm"})


def _export_markdown(result: Any) -> str:
    doc = getattr(result, "document", result)
    export = getattr(doc, "export_to_markdown", None)
    if not callable(export):
        raise ValueError("Docling 返回对象缺少 export_to_markdown()")
    markdown = export()
    if not isinstance(markdown, str):
        raise ValueError("Docling export_to_markdown() 未返回字符串")
    return markdown


def parse_with_docling(
    data: bytes,
    extension: str,
    *,
    converter: Any | None = None,
) -> ParseOutput:
    """把字节交给 Docling 转 Markdown，再复用 Markdown 解析器产出 IR。"""
    ext = extension.lower().lstrip(".")
    if ext not in DOCLING_EXTENSIONS:
        raise ValueError(f"Docling 适配器不支持扩展名: {extension!r}")
    if converter is None:
        try:
            from docling.document_converter import DocumentConverter
        except ImportError as err:  # pragma: no cover - 默认环境未安装 docling
            raise ValueError(
                "DOCLING_ENABLED=true 但未安装 docling（请安装 requirements-docling.txt）"
            ) from err
        converter = DocumentConverter()

    # Docling 的 convert() 接受路径；用临时文件避免依赖其内存流类型的版本差异。
    tmp_path = ""
    try:
        with tempfile.NamedTemporaryFile(
            suffix=f".{ext}", delete=False
        ) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        result = converter.convert(tmp_path)
        markdown = _export_markdown(result)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    if not markdown.strip():
        raise ValueError("Docling 未产出可检索文本")
    output = parse_markdown(markdown.encode("utf-8"))
    output.engine_notes["docling"] = PARSER_VERSION
    output.engine_notes["docling_source_extension"] = ext
    return output
