"""确定性语言检测（启发式）。

不做统计猜测：按字符集占比给出主语言，同一输入永远同一输出。
CJK 优先级最高（本地语料以中文为主）；纯符号/数字 → und。
"""
from __future__ import annotations

import unicodedata


def _ratio(text: str, predicate) -> float:
    if not text:
        return 0.0
    letters = [c for c in text if not c.isspace()]
    if not letters:
        return 0.0
    hits = sum(1 for c in letters if predicate(c))
    return hits / len(letters)


def detect_language(text: str) -> str:
    """返回 BCP-47 风格主语言标签（zh-CN / ja / ko / ru / en / und）。"""
    sample = unicodedata.normalize("NFC", text)
    cjk = _ratio(sample, lambda c: "\u4e00" <= c <= "\u9fff")
    kana = _ratio(sample, lambda c: "\u3040" <= c <= "\u30ff")
    hangul = _ratio(sample, lambda c: "\uac00" <= c <= "\ud7af")
    cyrillic = _ratio(sample, lambda c: "\u0400" <= c <= "\u04ff")
    latin = _ratio(sample, lambda c: c.isascii() and c.isalpha())

    if cjk >= 0.2:
        return "zh-CN"
    if kana >= 0.1:
        return "ja"
    if hangul >= 0.2:
        return "ko"
    if cyrillic >= 0.2:
        return "ru"
    if latin >= 0.2:
        return "en"
    # 既有 CJK 又有拉丁的混排：以占比更高者为主语言
    if cjk > 0 and cjk >= latin:
        return "zh-CN"
    if latin > 0:
        return "en"
    return "und"
