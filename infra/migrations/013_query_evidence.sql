-- Step 6：混合检索、重排、证据与引用 API（设计 §7.2/§7.4/§7.5）
-- - query_run：一次 /query 的可审计骨架（不含问题/答案原文；只记路由/计数/管线版本）
-- - query_evidence：证据账本（evidence_id 可打开；引用必须回到原文版本、页码、
--   bbox/表格位置）。摘录只存已授权主体自己的查询产物，打开时仍逐条复核
--   PDP + manifest 版本（§6.2 第 4 道），阻断/撤权后立即不可打开。

-- 查询运行账本：审计与防退化观测（不落问题/答案原文——日志/账本不含敏感正文）
CREATE TABLE query_run (
  id               TEXT PRIMARY KEY,            -- q:<uuid>
  tenant_id        TEXT NOT NULL,
  principal_id     TEXT NOT NULL,
  route            TEXT NOT NULL CHECK (route IN ('exact','semantic')),
  mode             TEXT NOT NULL
                   CHECK (mode IN ('answer','partial','refusal')),
  refusal_reason   TEXT,                        -- no_evidence / unanswerable / generation_unavailable
  generation_id    TEXT,                        -- 检索时代际
  retrieval_version TEXT NOT NULL,
  rerank_provider  TEXT NOT NULL,
  model            TEXT NOT NULL,               -- 生成管线标识（mock 也如实记录）
  evidence_count   INT NOT NULL DEFAULT 0,
  claim_count      INT NOT NULL DEFAULT 0,
  dropped_claims   INT NOT NULL DEFAULT 0,      -- 引用校验删除的 claim 数
  recalls          JSONB NOT NULL DEFAULT '{}', -- {bm25, vector}
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_query_run_tenant ON query_run(tenant_id, principal_id, created_at DESC);

-- 证据账本（设计 §5 evidence_item + §7.4 证据包）
CREATE TABLE query_evidence (
  id               TEXT PRIMARY KEY,            -- ev:<uuid>
  query_id         TEXT NOT NULL REFERENCES query_run(id) ON DELETE CASCADE,
  tenant_id        TEXT NOT NULL,
  principal_id     TEXT NOT NULL,               -- 证据归属于发起查询的主体（打开时复核）
  doc_id           TEXT NOT NULL,
  version_id       TEXT NOT NULL,
  chunk_id         TEXT NOT NULL,
  parent_chunk_id  TEXT,
  doc_title        TEXT NOT NULL,
  section_path     TEXT NOT NULL,
  excerpt          TEXT NOT NULL,               -- 已授权摘录（引用面板回显；不进日志）
  context_prefix   TEXT NOT NULL,
  block_ids        TEXT[] NOT NULL DEFAULT '{}',
  page             INT,
  bbox             JSONB,
  table_ref        JSONB,
  chunk_hash       TEXT,
  content_hash     TEXT NOT NULL,
  authority_level  TEXT,
  effective_from   TIMESTAMPTZ,
  effective_to     TIMESTAMPTZ,
  security_domain  TEXT,
  sources          TEXT[] NOT NULL DEFAULT '{}',-- bm25 / vector
  rrf_rank         INT,
  rerank_score     DOUBLE PRECISION,
  conflict         BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_query_evidence_lookup
  ON query_evidence(tenant_id, principal_id, id);
CREATE INDEX idx_query_evidence_query
  ON query_evidence(query_id);
