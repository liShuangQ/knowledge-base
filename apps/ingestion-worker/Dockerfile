# syntax=docker/dockerfile:1
# Step 4 解析 Worker：Python 3.12 + Tesseract OCR（eng + chi_sim）+ 固定版本解析库。
# 引擎指纹（requirements.txt 精确锁定 + tesseract apt 版本）属于解析语义：
# 任何升级必须递增 PARSE_PIPELINE_VERSION 并重跑解析回归。

FROM python:3.12-slim@sha256:4a68d3169325c47e1bafbb86425220f03fbdff6f079a419e8d39407183288217

# 网络受限环境：debian 官方源在部分内网极慢，用 USTC 镜像（内容一致）
RUN sed -i 's|http://deb.debian.org|http://mirrors.ustc.edu.cn|g' /etc/apt/sources.list.d/debian.sources

# tesseract-ocr：真实本地 OCR 引擎（非 mock）；语言包固定 eng + chi_sim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/apps/ingestion-worker

# 先装依赖利用层缓存（受限网络：pypi 官方源在内网极慢，用阿里云镜像，内容一致）
COPY apps/ingestion-worker/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --timeout 120 --retries 5 \
    -i https://mirrors.aliyun.com/pypi/simple/ \
    -r /tmp/requirements.txt

ENV PYTHONPATH=/app/apps/ingestion-worker/src \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    DOCUMENT_IR_SCHEMA=/app/packages/contracts/schemas/document-ir.schema.json

# 应用源码 + 跨语言契约 + golden fixtures（tests/ 在 .dockerignore 中按需放行）
COPY apps/ingestion-worker /app/apps/ingestion-worker
COPY packages/contracts/schemas /app/packages/contracts/schemas
COPY packages/contracts/index.js /app/packages/contracts/index.js
COPY tests/fixtures/golden /app/tests/fixtures/golden

# 非 root 运行
RUN useradd --create-home --uid 10001 kbworker \
  && chown -R kbworker:kbworker /app
USER kbworker

CMD ["python", "-m", "kb_worker.worker"]
