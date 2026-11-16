"""TXT：编码校验 + 段落结构（空行分段）。

编码：仅 UTF-8（上传门禁已拒 GBK 等；worker 再验一次，纵深防御）。
"""
from __future__ import annotations

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq

PARSER_NAME = "plain-text"
PARSER_VERSION = "1.0.0"


def parse_txt(data: bytes) -> ParseOutput:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as err:
        raise ValueError(f"文本非 UTF-8 编码（明确失败，不做编码猜测）: {err}") from err
    seq = BlockSeq("txt")
    blocks = []
    for para in _paragraphs(text):
        blocks.append(seq.make("p", para))
    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
    )
    return ParseOutput(blocks=blocks, metrics=metrics)


def _paragraphs(text: str) -> list[str]:
    out: list[str] = []
    current: list[str] = []
    for line in text.splitlines():
        if line.strip() == "":
            if current:
                out.append("\n".join(current))
                current = []
        else:
            current.append(line.rstrip())
    if current:
        out.append("\n".join(current))
    return out
