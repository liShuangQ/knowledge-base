"""跨语言契约守卫：Python 与 TS 两侧的解析管线版本必须一致。"""
from __future__ import annotations

import os
import re

import pytest

from conftest import REPO_ROOT
from kb_worker.pipeline_version import PARSE_PIPELINE_VERSION


def _ts_source_path() -> str:
    env_path = os.environ.get("KB_CONTRACTS_INDEX")
    if env_path and os.path.isfile(env_path):
        return env_path
    return os.path.join(REPO_ROOT, "packages", "contracts", "index.js")


def test_parse_pipeline_version_matches_ts_side():
    path = _ts_source_path()
    assert os.path.isfile(path), f"找不到 TS 契约源: {path}"
    with open(path, encoding="utf-8") as fh:
        source = fh.read()
    match = re.search(r'PARSE_PIPELINE_VERSION\s*=\s*"([^"]+)"', source)
    assert match, "packages/contracts/index.js 中未找到 PARSE_PIPELINE_VERSION"
    assert match.group(1) == PARSE_PIPELINE_VERSION, (
        f"解析管线版本漂移: TS={match.group(1)} Python={PARSE_PIPELINE_VERSION}；"
        f"两侧必须同时递增（语义变更时）"
    )


def test_parse_pipeline_version_is_semver():
    assert re.fullmatch(r"\d+\.\d+\.\d+", PARSE_PIPELINE_VERSION)
