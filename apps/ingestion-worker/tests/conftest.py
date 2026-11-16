"""pytest 公共夹具：路径、配置、解析上下文、集成环境探测。"""
from __future__ import annotations

import os
import sys

import pytest

WORKER_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO_ROOT = os.path.dirname(os.path.dirname(WORKER_ROOT))
FIXTURES = os.path.join(REPO_ROOT, "tests", "fixtures", "golden")

sys.path.insert(0, os.path.join(WORKER_ROOT, "src"))
os.environ.setdefault("DATABASE_URL", "")  # 单元测试不依赖 DB

from kb_worker.config import WorkerConfig  # noqa: E402
from kb_worker.ocr import make_ocr_engine  # noqa: E402
from kb_worker.parsers import ParseContext  # noqa: E402
from kb_worker.vision import make_vision_adapter  # noqa: E402


def fx(name: str) -> bytes:
    with open(os.path.join(FIXTURES, name), "rb") as fh:
        return fh.read()


def integration_env() -> bool:
    """集成测试条件：DATABASE_URL 指向的库已完成迁移（compose 环境）。"""
    url = os.environ.get("DATABASE_URL", "").strip()
    return bool(url)


@pytest.fixture(scope="session")
def config() -> WorkerConfig:
    return WorkerConfig(
        database_url=os.environ.get("DATABASE_URL", "postgres://kb@localhost/kb"),
        s3_endpoint=os.environ.get("S3_ENDPOINT", "http://localhost:9000"),
        s3_access_key=os.environ.get(
            "S3_ACCESS_KEY_ID", os.environ.get("RUSTFS_ACCESS_KEY", "kb-rustfs")
        ),
        s3_secret_access_key=os.environ.get(
            "S3_SECRET_ACCESS_KEY",
            os.environ.get("RUSTFS_SECRET_KEY", "kb-local-dev-rustfs"),
        ),
        s3_bucket=os.environ.get("S3_BUCKET", "kb-raw"),
        s3_region=os.environ.get("S3_REGION", "us-east-1"),
        clamav_host=os.environ.get("CLAMAV_HOST", "localhost"),
        clamav_port=int(os.environ.get("CLAMAV_PORT", "3310")),
        clamav_timeout_ms=int(os.environ.get("CLAMAV_TIMEOUT_MS", "120000")),
    )


@pytest.fixture(scope="session")
def ctx(config) -> ParseContext:
    """真实解析上下文：tesseract 可用则用真引擎，否则 Null（对应路径显式断言）。"""
    return ParseContext(
        config=config,
        ocr=make_ocr_engine(
            os.environ.get("OCR_ENGINE", "tesseract"),
            os.environ.get("OCR_LANGUAGES", "chi_sim+eng"),
        ),
        vision=make_vision_adapter(None, None, None),
    )


@pytest.fixture(scope="session")
def no_ocr_ctx(config) -> ParseContext:
    """OCR 引擎不可用的上下文（fail closed 路径专用）。"""
    return ParseContext(
        config=config,
        ocr=make_ocr_engine("disabled", "chi_sim+eng"),
        vision=make_vision_adapter(None, None, None),
    )


def ocr_available() -> bool:
    try:
        import shutil

        return shutil.which("tesseract") is not None
    except Exception:
        return False


requires_ocr = pytest.mark.skipif(
    not ocr_available(), reason="宿主机无 tesseract（容器验收环境已内置）"
)
requires_integration = pytest.mark.skipif(
    not integration_env(), reason="需要 DATABASE_URL（compose 环境 make test-* 内运行）"
)
