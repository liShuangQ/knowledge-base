"""Worker 配置（全部来自环境变量；缺省值与本地 compose 一致）。"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw else default


def _float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    return float(raw) if raw else default


def _bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class WorkerConfig:
    database_url: str
    s3_endpoint: str
    s3_access_key: str
    s3_secret_access_key: str
    s3_bucket: str
    s3_region: str
    clamav_host: str
    clamav_port: int
    clamav_timeout_ms: int

    # OCR 引擎：tesseract（本地真实引擎）。禁用时扫描件/图片进入复核而非伪造文本。
    ocr_engine: str = "tesseract"
    ocr_languages: str = field(default_factory=lambda: os.environ.get("OCR_LANGUAGES", "chi_sim+eng"))
    ocr_available: bool = True

    # 视觉复核适配器：无凭据时为 None（低置信度一律阻断发布，进入复核队列）
    vision_base_url: str | None = None
    vision_api_key: str | None = None
    vision_model: str | None = None

    # 可选开源复杂文档解析（Docling，MIT）：默认关闭，启用需安装 requirements-docling.txt
    docling_enabled: bool = False

    # ZIP 受控展开（与上传门禁同限；纵深防御，worker 侧再验一次）
    max_zip_entries: int = 2000
    max_zip_total_uncompressed: int = 256 * 1024 * 1024
    max_zip_compression_ratio: float = 100.0
    max_zip_depth: int = 1  # 上传门禁已拒绝嵌套压缩包；worker 再限深度 1

    # 单文件解析上限（字节）：超限明确失败，不静默截断
    max_parse_bytes: int = 128 * 1024 * 1024

    # H2 资源限额（解析器炸弹防护）：
    # - PDF 页数上限：超限整篇进 quality_review（人工裁决），不逐页渲染
    # - PDF 单页尺寸上限（磅，MediaBox 可控）：超限页跳过 OCR 渲染并记 review
    # - 图片像素上限：Pillow 解码前预检（MAX_IMAGE_PIXELS 同步收紧），
    #   超限明确失败——防构造超大位图打爆 worker 内存
    max_pdf_pages: int = 500
    max_pdf_page_pts: float = 20000.0
    max_image_pixels: int = 64_000_000

    # 质量门禁阈值（Step 4 固化；调整视为管线语义变更，需递增管线版本）
    pdf_scanned_chars_per_page: int = 32  # 每页可抽取字符低于此值 → 视为扫描页
    ocr_review_confidence: float = 0.80  # OCR 均值置信度低于此值 → quality_review
    ocr_failed_confidence: float = 0.35  # 极低置信度 → 无法可靠解析
    blank_page_ratio_review: float = 0.5  # 空白页占比高于此值 → quality_review
    min_text_chars: int = 1  # 有效文本字符数低于此值 → 空文档 → failed
    table_integrity_review: float = 0.90  # 表格行列一致性低于此值 → review

    # 执行器
    poll_interval_ms: int = 1000
    batch_size: int = 3
    stale_job_seconds: int = 300
    job_types: tuple[str, ...] = ("parse_version",)


def load_config() -> WorkerConfig:
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        raise RuntimeError("缺少环境变量 DATABASE_URL")
    return WorkerConfig(
        database_url=database_url,
        s3_endpoint=os.environ.get("S3_ENDPOINT", "http://localhost:9000"),
        s3_access_key=os.environ.get(
            "S3_ACCESS_KEY_ID", os.environ.get("RUSTFS_ACCESS_KEY", "kb-rustfs")
        ),
        s3_secret_access_key=os.environ.get(
            "S3_SECRET_ACCESS_KEY",
            os.environ.get("RUSTFS_SECRET_ACCESS_KEY", "kb-local-dev-rustfs"),
        ),
        s3_bucket=os.environ.get("S3_BUCKET", "kb-raw"),
        s3_region=os.environ.get("S3_REGION", "us-east-1"),
        clamav_host=os.environ.get("CLAMAV_HOST", "localhost"),
        clamav_port=_int("CLAMAV_PORT", 3310),
        clamav_timeout_ms=_int("CLAMAV_TIMEOUT_MS", 120_000),
        ocr_engine=os.environ.get("OCR_ENGINE", "tesseract"),
        ocr_languages=os.environ.get("OCR_LANGUAGES", "chi_sim+eng"),
        # 显式 OCR_ENGINE=disabled 用于测试「引擎不可用 → fail closed」路径
        ocr_available=os.environ.get("OCR_ENGINE", "tesseract").lower()
        not in ("disabled", "none", "off"),
        vision_base_url=os.environ.get("VISION_REVIEW_BASE_URL") or None,
        vision_api_key=os.environ.get("VISION_REVIEW_API_KEY") or None,
        vision_model=os.environ.get("VISION_REVIEW_MODEL") or None,
        docling_enabled=_bool("DOCLING_ENABLED", False),
        max_zip_entries=_int("MAX_ZIP_ENTRIES", 2000),
        max_zip_total_uncompressed=_int("MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES", 268_435_456),
        max_zip_compression_ratio=_float("MAX_ZIP_COMPRESSION_RATIO", 100.0),
        max_parse_bytes=_int("MAX_PARSE_BYTES", 128 * 1024 * 1024),
        max_pdf_pages=_int("PDF_MAX_PAGES", 500),
        max_pdf_page_pts=_float("PDF_MAX_PAGE_PTS", 20000.0),
        max_image_pixels=_int("MAX_IMAGE_PIXELS", 64_000_000),
        poll_interval_ms=_int("WORKER_POLL_INTERVAL_MS", 1000),
        batch_size=_int("WORKER_BATCH_SIZE", 3),
        stale_job_seconds=_int("WORKER_STALE_JOB_SECONDS", 300),
    )
