-- Step 5：切块、索引代际与可见性发布（设计 §4.5/§4.6/§4.6.1/§5）
-- - index_generation：蓝绿索引代际（building/ready/active/retired），管线指纹变更必须新代际
-- - raw_chunk：检索最小单元账本（PG 侧），staged/active/retired 与 OpenSearch 文档状态一一对应
-- - index_tombstone：删除/撤权阻断栅栏的物理落地队列（先栅栏后异步清理，迟到任务不得复活）

-- 索引代际：parser/chunker/contextualizer/embedding 任一变更 → 新代际（设计 §4.5）
CREATE TABLE index_generation (
  generation_id    TEXT PRIMARY KEY,            -- gen:<指纹8>:<序号>
  pipeline         JSONB NOT NULL,              -- {chunker, contextualizer, embedding:{provider,model,dimension}, index_pipeline_version}
  fingerprint      TEXT NOT NULL,               -- 管线规范指纹（同指纹可多次蓝绿重建）
  status           TEXT NOT NULL DEFAULT 'building'
                   CHECK (status IN ('building','ready','active','retired')),
  physical_index   TEXT NOT NULL,               -- kb-chunks-<generation_id 去冒号>
  alias_read       TEXT NOT NULL DEFAULT 'kb-chunks-read',
  alias_write      TEXT NOT NULL DEFAULT 'kb-chunks-write',
  stats            JSONB NOT NULL DEFAULT '{}', -- {docs, chunks}（ready 校验用）
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  ready_at         TIMESTAMPTZ,
  activated_at     TIMESTAMPTZ,
  retired_at       TIMESTAMPTZ
);

CREATE INDEX idx_index_generation_status ON index_generation(status, created_at);

-- 检索最小单元（设计 §5 raw_chunk）：child 负责召回、parent 负责完整语义（small-to-big）
CREATE TABLE raw_chunk (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  doc_id           TEXT NOT NULL,
  version_id       TEXT NOT NULL,
  generation_id    TEXT NOT NULL,
  chunk_id         TEXT NOT NULL,               -- chk:<version 短码>-<序号>
  parent_chunk_id  TEXT,
  role             TEXT NOT NULL CHECK (role IN ('child','parent')),
  kind             TEXT NOT NULL,               -- section / paragraph / table / table_row_group / caption ...
  text             TEXT NOT NULL,               -- 原文证据文本（引用回显用）
  context_prefix   TEXT NOT NULL,               -- 上下文前缀（BM25 与向量输入共用，不得替代原文）
  index_text       TEXT NOT NULL,               -- context_prefix + text（BM25 body）
  acl_tokens       TEXT[] NOT NULL DEFAULT '{}',-- 允许主体 token（user:/group:/tenant:）；deny 由 PDP 查询期裁决
  chunk_hash       TEXT NOT NULL,               -- sha256(context_prefix+text+block_ids)
  embedding_model  TEXT NOT NULL,
  embedding        DOUBLE PRECISION[] NOT NULL, -- 向量账本（查询走 OpenSearch；PG 用于重建与对账）
  section_path     TEXT[] NOT NULL DEFAULT '{}',
  block_ids        TEXT[] NOT NULL DEFAULT '{}',
  page             INT,
  bbox             JSONB,
  table_ref        JSONB,
  provenance       TEXT NOT NULL DEFAULT 'extracted',
  state            TEXT NOT NULL DEFAULT 'staged'
                   CHECK (state IN ('staged','active','retired')),
  effective_from   TIMESTAMPTZ,
  effective_to     TIMESTAMPTZ,
  authority_level  TEXT NOT NULL DEFAULT 'normal',
  security_domain  TEXT,
  language         TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, doc_id, version_id, generation_id, chunk_id),
  FOREIGN KEY (tenant_id, doc_id, version_id)
    REFERENCES source_version(tenant_id, doc_id, version_id) ON DELETE CASCADE,
  FOREIGN KEY (generation_id) REFERENCES index_generation(generation_id)
);

-- 代际内激活 chunk 查询（对账热路径）
CREATE INDEX idx_raw_chunk_active
  ON raw_chunk(tenant_id, generation_id, state);
CREATE INDEX idx_raw_chunk_doc
  ON raw_chunk(tenant_id, doc_id, version_id);

-- 删除/撤权 tombstone：先栅栏（manifest.blocked + fencing_token++，同事务落此表），
-- 后异步物理清理 OpenSearch / raw_chunk；applied_at 为空表示待应用。
CREATE TABLE index_tombstone (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  doc_id         TEXT NOT NULL,
  version_id     TEXT,                          -- NULL = 整文档
  scope          TEXT NOT NULL CHECK (scope IN ('document','version')),
  reason         TEXT NOT NULL,
  fencing_token  BIGINT NOT NULL,               -- 落栅栏时的 manifest.fencing_token（迟到任务裁决依据）
  applied_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, doc_id)
    REFERENCES source_document(tenant_id, doc_id) ON DELETE CASCADE
);

CREATE INDEX idx_tombstone_pending ON index_tombstone(applied_at, created_at);
