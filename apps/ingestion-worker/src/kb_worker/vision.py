"""视觉复核适配器（设计 §4.3 第 4 步「按需升级」；ADR-0004 真实适配器语义）。

有凭据（VISION_REVIEW_*）→ OpenAI 兼容视觉模型，输出**独立于** OCR 的描述块
（provenance=vision_model，绝不与 extracted/ocr 混存）；
无凭据 → UnavailableVisionAdapter：不产生任何内容，仅登记「需要视觉复核」，
低置信度页面留在 quality_review 队列等人工/等凭据 —— 阻断发布，不伪造结果。
H2 出网白名单：页面位图（原文）会发给该端点——公网主机必须列入
EGRESS_ALLOWED_HOSTS（与 TS 侧 packages/policy/src/egress.ts 同语义）。
"""
from __future__ import annotations

import base64
import json
import ipaddress
import os
import urllib.parse
import urllib.request
from dataclasses import dataclass


class EgressDeniedError(RuntimeError):
    """出网主机未授权（fail closed：调用方任务失败重试，不静默跳过）。"""


def assert_egress_allowed(url: str) -> None:
    """与 TS 侧 assertEgressAllowed 同语义：内网/私有段放行，公网需显式白名单。

    R5 修复：IPv6 字面量单独裁决——除 ::1 回环与 ::ffff:私有IPv4 映射外，
    其余 IPv6（含公网与 fe80/fc00 私有段）一律 fail closed，只能靠
    EGRESS_ALLOWED_HOSTS 显式授权（与 TS 侧 ipv6Verdict 同口径）。
    urllib 的 hostname 属性返回去方括号形式（2606:4700::1111）。
    """
    try:
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
    except ValueError as err:
        raise EgressDeniedError(f"出网 URL 无法解析: {url}") from err
    if not host:
        raise EgressDeniedError(f"出网 URL 缺少主机名: {url}")
    if ":" in host:
        # IPv6 字面量（服务名不含冒号）：仅回环与 IPv4 映射私有段放行
        if host == "::1":
            return
        try:
            addr = ipaddress.ip_address(host)
        except ValueError:
            addr = None
        if addr is not None:
            if addr.version == 6:
                # ::ffff:a.b.c.d（IPv4 映射）：按映射后的 IPv4 段裁决
                if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
                    if addr.ipv4_mapped.is_private or addr.ipv4_mapped.is_loopback:
                        return
                # 其余 IPv6（公网与私有段）fail closed——显式列入白名单才放行
            else:  # pragma: no cover —— hostname 含冒号且解析为 IPv4 不会出现
                if addr.is_private or addr.is_loopback:
                    return
        allow = {
            h.strip().lower()
            for h in os.environ.get("EGRESS_ALLOWED_HOSTS", "").split(",")
            if h.strip()
        }
        netloc = url.split("//", 1)[-1].split("/", 1)[0].split("?", 1)[0].lower()
        if host in allow or netloc in allow:
            return
        raise EgressDeniedError(
            f"出网被拒绝：{host} 未列入 EGRESS_ALLOWED_HOSTS（数据出境需显式授权）"
        )
    try:
        addr = ipaddress.ip_address(host)
        if addr.is_private or addr.is_loopback:
            return
    except ValueError:
        pass  # 主机名（非 IP 字面量）
    if "." not in host:
        return  # 容器内网服务名（keycloak/opensearch/…）
    allow = {
        h.strip().lower()
        for h in os.environ.get("EGRESS_ALLOWED_HOSTS", "").split(",")
        if h.strip()
    }
    if host in allow or url.split("//", 1)[-1].split("/", 1)[0].lower() in allow:
        return
    raise EgressDeniedError(
        f"出网被拒绝：{host} 未列入 EGRESS_ALLOWED_HOSTS（数据出境需显式授权）"
    )


@dataclass(slots=True)
class VisionDescription:
    text: str
    confidence: float
    model: str


class VisionReviewAdapter:
    """视觉复核适配器接口。"""

    name: str = "vision-review"

    @property
    def available(self) -> bool:
        raise NotImplementedError

    def describe_page(
        self, *, image_bytes: bytes, media_type: str, hint: str
    ) -> VisionDescription:
        """对单页图像生成描述（必须绑定原页面与坐标使用，不做证据替代）。"""
        raise NotImplementedError


class UnavailableVisionAdapter(VisionReviewAdapter):
    name = "vision-review-unavailable"

    @property
    def available(self) -> bool:
        return False

    def describe_page(self, *, image_bytes: bytes, media_type: str, hint: str
                      ) -> VisionDescription:
        raise RuntimeError(
            "视觉复核适配器未配置凭据（VISION_REVIEW_*）；"
            "低置信度内容必须留在复核队列，不得以模型猜测填充"
        )


class OpenAICompatVisionAdapter(VisionReviewAdapter):
    """OpenAI 兼容 Chat Completions 视觉模型（经配置接入，真实调用）。"""

    def __init__(self, base_url: str, api_key: str, model: str) -> None:
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._model = model
        self.name = f"vision-review:{model}"

    @property
    def available(self) -> bool:
        return bool(self._base_url and self._api_key and self._model)

    def describe_page(self, *, image_bytes: bytes, media_type: str, hint: str
                      ) -> VisionDescription:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        body = json.dumps({
            "model": self._model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": hint},
                        {"type": "image_url", "image_url": {
                            "url": f"data:{media_type};base64,{b64}"
                        }},
                    ],
                }
            ],
            "max_tokens": 800,
            "temperature": 0,
        }).encode("utf-8")
        req = urllib.request.Request(
            f"{self._base_url}/chat/completions",
            data=body,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self._api_key}",
            },
            method="POST",
        )
        # H2：页面位图是原文——公网端点必须显式授权（fail closed）
        assert_egress_allowed(f"{self._base_url}/chat/completions")
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310 - 白名单内端点
            payload = json.loads(resp.read().decode("utf-8"))
        text = payload["choices"][0]["message"]["content"].strip()
        # 视觉描述无标定置信度：固定保守值（0.5），永远触发复核路由而不是直通
        return VisionDescription(text=text, confidence=0.5, model=self._model)


def make_vision_adapter(
    base_url: str | None, api_key: str | None, model: str | None
) -> VisionReviewAdapter:
    if base_url and api_key and model:
        adapter = OpenAICompatVisionAdapter(base_url, api_key, model)
        if adapter.available:
            return adapter
    return UnavailableVisionAdapter()
