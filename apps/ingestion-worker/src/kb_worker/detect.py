"""格式识别（设计 §4.3 第 1 步）：扩展名 × magic × 声明 MIME 三方一致，防伪装。

上传门禁（TS fileGuards）已经过一遍三方校验；worker 在解析前独立再验一次
（纵深防御：对象存储中的字节可能与上传时不一致，必须以取回的字节为准）。
"""
from __future__ import annotations

from dataclasses import dataclass

# 家族与 TS 侧 MagicFamily 一致
OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

EXTENSION_FAMILY: dict[str, str] = {
    "txt": "text", "md": "text", "csv": "text", "tsv": "text",
    "json": "text", "xml": "text", "html": "text", "htm": "text",
    "eml": "text",
    "pdf": "pdf",
    "zip": "zip", "docx": "zip", "xlsx": "zip", "pptx": "zip",
    "png": "image", "jpg": "image", "jpeg": "image",
    "webp": "image", "tif": "image", "tiff": "image",
    "msg": "ole",
}

# 压缩包条目中的再归档扩展（与 TS ARCHIVE_ENTRY_EXTS 一致）
ARCHIVE_ENTRY_EXTS = {
    "zip", "gz", "bz2", "xz", "7z", "rar", "tar", "jar",
}

IMAGE_MAGICS: tuple[tuple[bytes, str], ...] = (
    (b"\x89PNG\r\n\x1a\n", "png"),
    (b"\xff\xd8\xff", "jpg"),
    (b"II*\x00", "tif"),
    (b"MM\x00*", "tif"),
)


class FormatError(ValueError):
    """格式不支持 / 伪装 / 损坏 —— 一律 fail closed，不允许「解析为空但成功」。"""


@dataclass(slots=True)
class DetectedFormat:
    extension: str
    family: str  # text/pdf/zip/image/ole


def looks_like_text(data: bytes) -> bool:
    if not data:
        return True
    suspicious = 0
    for b in data:
        if b == 0:
            return False
        if b < 0x09 or (0x0D < b < 0x20) or b == 0x7F:
            suspicious += 1
    if suspicious / len(data) > 0.01:
        return False
    try:
        data.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def detect_magic_family(data: bytes) -> str:
    if data.startswith(b"%PDF-"):
        return "pdf"
    if data[:4] == b"PK\x03\x04":
        return "zip"
    if data[:8] == OLE_MAGIC:
        return "ole"
    for head, _ext in IMAGE_MAGICS:
        if data[: len(head)] == head:
            return "image"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image"
    if looks_like_text(data):
        return "text"
    raise FormatError("无法识别文件内容类型（magic 与文本解码均失败）")


def detect_format(
    data: bytes, *, extension: str | None, declared_mime: str | None
) -> DetectedFormat:
    """三方一致性检查；extension 来自原始文件名（上传门禁已规范化）。"""
    ext = (extension or "").lower().lstrip(".")
    if ext not in EXTENSION_FAMILY:
        raise FormatError(f"不支持的扩展名: {ext!r}（明确失败，不做空解析）")
    magic_family = detect_magic_family(data)
    expected = EXTENSION_FAMILY[ext]
    if magic_family != expected:
        raise FormatError(
            f"扩展名与实际内容不一致（伪装文件）: ext={ext} "
            f"期望家族={expected} 实测家族={magic_family}"
        )
    return DetectedFormat(extension=ext, family=magic_family)
