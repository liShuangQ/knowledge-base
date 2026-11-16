"""视觉复核适配器（设计 §4.3 第 4 步「按需升级」；ADR-0004 真实适配器语义）。

有凭据（VISION_REVIEW_*）→ OpenAI 兼容视觉模型，输出**独立于** OCR 的描述块
（provenance=vision_model，绝不与 extracted/ocr 混存）；
无凭据 → UnavailableVisionAdapter：不产生任何内容，仅登记「需要视觉复核」，
低置信度页面留在 quality_review 队列等人工/等凭据 —— 阻断发布，不伪造结果。
"""
from __future__ import annotations

import base64
import json
import urllib.request
from dataclasses import dataclass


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
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310 - 固定配置端点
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
