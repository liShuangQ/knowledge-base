"""格式识别：三方一致性（扩展名 × magic × 内容），伪装文件明确失败。"""
from __future__ import annotations

import pytest

from conftest import fx
from kb_worker.detect import FormatError, detect_format, looks_like_text


def test_supported_families_match_magic():
    cases = [
        ("sample.txt", "txt", "text"),
        ("sample.md", "md", "text"),
        ("sample.html", "html", "text"),
        ("sample.json", "json", "text"),
        ("sample.xml", "xml", "text"),
        ("sample.csv", "csv", "text"),
        ("text.pdf", "pdf", "pdf"),
        ("sample.docx", "docx", "zip"),
        ("sample.xlsx", "xlsx", "zip"),
        ("sample.pptx", "pptx", "zip"),
        ("archive.zip", "zip", "zip"),
        ("img_text.png", "png", "image"),
        ("img_text.jpg", "jpg", "image"),
        ("img_text.webp", "webp", "image"),
        ("img_text.tiff", "tiff", "image"),
        ("email.eml", "eml", "text"),
        ("message.msg", "msg", "ole"),
    ]
    for name, ext, family in cases:
        detected = detect_format(fx(name), extension=ext, declared_mime=None)
        assert detected.family == family, f"{name} 期望 {family} 实测 {detected.family}"


def test_disguised_files_fail_closed():
    # PDF 字节伪装成 docx / zip 伪装成 pdf / 文本伪装成 png
    with pytest.raises(FormatError, match="不一致"):
        detect_format(fx("text.pdf"), extension="docx", declared_mime=None)
    with pytest.raises(FormatError, match="不一致"):
        detect_format(fx("archive.zip"), extension="pdf", declared_mime=None)
    with pytest.raises(FormatError, match="不一致"):
        detect_format(fx("sample.txt"), extension="png", declared_mime=None)
    # OLE 伪装成 zip 家族
    with pytest.raises(FormatError, match="不一致"):
        detect_format(fx("message.msg"), extension="docx", declared_mime=None)


def test_unsupported_extension_rejected():
    with pytest.raises(FormatError, match="不支持的扩展名"):
        detect_format(b"whatever", extension="exe", declared_mime=None)
    with pytest.raises(FormatError, match="不支持的扩展名"):
        detect_format(b"whatever", extension="doc", declared_mime=None)  # 旧格式不在矩阵


def test_binary_garbage_rejected():
    with pytest.raises(FormatError, match="无法识别"):
        detect_format(b"\x00\x01\x02\x03", extension="txt", declared_mime=None)


def test_looks_like_text_basic():
    assert looks_like_text("你好世界".encode("utf-8"))
    assert not looks_like_text(b"\x00\x01binary")
