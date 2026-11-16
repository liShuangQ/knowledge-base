-- Step 4：混合解析与 DocumentIR —— IR 持久化、质量复核队列、版本解析字段
-- 设计 §4.3/§4.4：所有解析路线输出同一 DocumentIR；quality.status ∈ passed/review/failed
-- 分别驱动状态机 parsing → quality_checked / quality_review / failed（触发器仍兜底转换集）。

-- 版本侧补充解析信息（失败原因必须可追溯，不允许"解析为空但状态成功"）
ALTER TABLE source_version
  ADD COLUMN parse_error TEXT,
  ADD COLUMN parse_started_at TIMESTAMPTZ,
  ADD COLUMN parse_finished_at TIMESTAMPTZ;

-- DocumentIR 持久化表示（设计 §5 document_block 的 v1 形态：整棵 IR 以 jsonb 落库，
-- ir_hash 为规范化 JSON 的 sha256 —— 同一原文 + 同一解析器版本重复解析必须得到同一 hash）
CREATE TABLE document_ir (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  doc_id         TEXT NOT NULL,
  version_id     TEXT NOT NULL,
  ir_version     INT  NOT NULL DEFAULT 1,
  parser_name    TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  engines        JSONB NOT NULL DEFAULT '{}',  -- 引擎指纹：pymupdf/tesseract/python-docx 等的确切版本
  content_hash   TEXT NOT NULL,
  ir_hash        TEXT NOT NULL,
  ir             JSONB NOT NULL,
  quality_status TEXT NOT NULL CHECK (quality_status IN ('passed','review','failed')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, doc_id, version_id, parser_name, parser_version, ir_hash),
  FOREIGN KEY (tenant_id, doc_id, version_id)
    REFERENCES source_version(tenant_id, doc_id, version_id) ON DELETE CASCADE
);

-- 解析产物按版本检索（Step 5 切块器从此读取当前版本 IR）
CREATE INDEX idx_document_ir_version
  ON document_ir(tenant_id, doc_id, version_id, created_at DESC);

-- 质量复核队列：低置信度/关键对象待人工复核的版本（设计 §4.3 第 7 步）
-- 同一版本同时最多一条 pending（部分唯一索引保证），复核结论幂等落账。
CREATE TABLE quality_review_item (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  doc_id      TEXT NOT NULL,
  version_id  TEXT NOT NULL,
  reasons     JSONB NOT NULL,           -- [{code, detail, block_id?}]
  metrics     JSONB NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','approved','rejected')),
  note        TEXT,
  decided_by  TEXT,
  decided_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, doc_id, version_id)
    REFERENCES source_version(tenant_id, doc_id, version_id) ON DELETE CASCADE
);

-- 复核队列工作视图：待复核优先
CREATE INDEX idx_quality_review_pending
  ON quality_review_item(tenant_id, status, created_at);
CREATE UNIQUE INDEX uq_quality_review_pending_version
  ON quality_review_item(tenant_id, doc_id, version_id)
  WHERE status = 'pending';
