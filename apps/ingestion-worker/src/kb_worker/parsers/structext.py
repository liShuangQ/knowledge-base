"""JSON / XML：结构化文本的结构保留抽取。

- JSON：dict 逐键、list 逐项成块；「对象数组」进阶为表格（列 = 首见键序）。
- XML：叶节点文本成块，section_path = 标签路径（命名空间剥离）。
两者都不猜测语义：只忠实转写结构与文本。
"""
from __future__ import annotations

import json
import xml.etree.ElementTree as ET

from ..irschema import ParseOutput, QualityMetrics
from .common import BlockSeq, TableStats

PARSER_NAME_JSON = "json-native"
PARSER_VERSION = "1.0.0"


def parse_json(data: bytes) -> ParseOutput:
    try:
        text = data.decode("utf-8")
        root = json.loads(text)
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise ValueError(f"JSON 解析失败（明确失败）: {err}") from err

    seq = BlockSeq("json")
    blocks = []
    stats = TableStats()

    if isinstance(root, list) and root and all(isinstance(x, dict) for x in root):
        # 对象数组 → 表格（表头 = 首见键序，保证确定性）
        columns: list[str] = []
        for item in root:
            for key in item:
                if key not in columns:
                    columns.append(key)
        table_id = "tbl:1"
        blocks.append(seq.make("table", " | ".join(columns),
                               table_ref={"table_id": table_id, "row": 0,
                                          "columns": columns}))
        for r, item in enumerate(root, start=1):
            row = [_stable(item.get(c)) for c in columns]
            stats.observe(len(columns), len(row))
            blocks.append(seq.make("tr", " | ".join(row),
                                   table_ref={"table_id": table_id, "row": r,
                                              "columns": columns}))
    elif isinstance(root, dict):
        for key, value in root.items():
            blocks.append(seq.make("p", f"{key}: {_stable(value)}",
                                   section_path=[key]))
    elif isinstance(root, list):
        for i, item in enumerate(root):
            blocks.append(seq.make("p", f"[{i}]: {_stable(item)}"))
    else:
        blocks.append(seq.make("p", _stable(root)))

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
        table_integrity=stats.integrity,
    )
    return ParseOutput(blocks=blocks, metrics=metrics)


def _stable(value, _depth: int = 0) -> str:
    """紧凑、键排序的稳定序列化（保证同输入同输出）。"""
    if _depth > 24:
        return "…"
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True,
                          separators=(",", ":"), default=str)
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


PARSER_NAME_XML = "xml-native"


def parse_xml(data: bytes) -> ParseOutput:
    try:
        root = ET.fromstring(data.decode("utf-8"))
    except (UnicodeDecodeError, ET.ParseError) as err:
        raise ValueError(f"XML 解析失败（明确失败）: {err}") from err

    seq = BlockSeq("xml")
    blocks = []

    def local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1]

    def walk(el: ET.Element, path: list[str]) -> None:
        children = list(el)
        own_text = (el.text or "").strip()
        if not children and own_text:
            blocks.append(seq.make("p", own_text, section_path=list(path)))
        elif children and own_text:
            blocks.append(seq.make("p", own_text, section_path=list(path)))
        for child in children:
            walk(child, path + [local(child.tag)])

    walk(root, [local(root.tag)])
    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
    )
    return ParseOutput(blocks=blocks, metrics=metrics)
