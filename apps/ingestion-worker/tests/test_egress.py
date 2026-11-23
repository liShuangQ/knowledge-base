"""H2 出网白名单（worker 侧）：与 TS 侧 packages/policy/src/egress.ts 同语义。"""
from __future__ import annotations

import pytest

from kb_worker.vision import assert_egress_allowed, EgressDeniedError


def test_private_and_service_names_allowed():
    assert_egress_allowed("http://10.1.7.241:3001/v1")
    assert_egress_allowed("http://opensearch:9200")
    assert_egress_allowed("http://127.0.0.1:8081")


def test_public_host_denied_without_allowlist(monkeypatch):
    monkeypatch.delenv("EGRESS_ALLOWED_HOSTS", raising=False)
    with pytest.raises(EgressDeniedError, match="未列入"):
        assert_egress_allowed("https://api.openai.com/v1")


def test_public_host_allowed_when_listed(monkeypatch):
    monkeypatch.setenv("EGRESS_ALLOWED_HOSTS", "api.openai.com,gw:8443")
    assert_egress_allowed("https://api.openai.com/v1")
    assert_egress_allowed("https://gw:8443/x")


def test_bad_url_rejected():
    with pytest.raises(EgressDeniedError):
        assert_egress_allowed("")
