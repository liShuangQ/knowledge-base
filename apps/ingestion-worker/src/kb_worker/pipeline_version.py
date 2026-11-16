"""解析管线版本。

与 packages/contracts/index.js 的 PARSE_PIPELINE_VERSION 保持一致（同一事实源的
两侧镜像）；一致性由 tests/test_pipeline_contract.py 守卫：任何解析器/OCR 引擎的
语义变更都必须同时递增两侧版本，从而改变 parse_version 任务的幂等键，触发重解析。
"""

PARSE_PIPELINE_VERSION = "1.0.0"
