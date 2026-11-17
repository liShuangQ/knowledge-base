-- Step 9：LLM Wiki 派生知识层（设计 §8、§6.3 Wiki 权限算法）。
-- 数据模型四件套：wiki_page / wiki_claim / wiki_claim_source_ref / wiki_dependency_edge，
-- 外加 wiki_review_decision 审核记录（追加-only）。
-- 原则：
-- - Wiki 是可重建的派生视图：删除 wiki_* 表不丢失任何原文知识；
-- - claim 是 Wiki 事实与权限的最小单元；页面只做组织与展示投影；
-- - 索引与返回单元只允许 claim，禁止页面全文进检索；
-- - 页面/claim 状态机：draft → published/active → stale/conflict → deprecated；
--   非 active（draft/stale/conflict/deprecated）不参与事实回答；
-- - 立即失效：查询期精确门（必需来源 PDP + manifest 版本终审）在服务端代码，
--   本表状态迁移与 OS 清理是异步收敛（正确性不依赖异步任务成功）。

CREATE TABLE IF NOT EXISTS wiki_page (
  tenant_id       TEXT NOT NULL,
  page_id         TEXT NOT NULL,               -- wp:<sha256(security_domain|entity)[:16]> 稳定身份（重编译复用）
  entity_name     TEXT NOT NULL,               -- 实体/概念/主题名（= 页面标题内容；可见性在代码投影）
  security_domain TEXT NOT NULL DEFAULT 'default', -- 跨安全域不合并编译（§6.3）
  page_type       TEXT NOT NULL DEFAULT 'concept'
                  CHECK (page_type IN ('entity','concept','topic')),
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','published','stale','conflict','deprecated')),
  page_version    BIGINT NOT NULL DEFAULT 1,   -- 原子发布版本（重编译 +1）
  review_status   TEXT NOT NULL DEFAULT 'pending_review'
                  CHECK (review_status IN ('pending_review','approved','auto_published','rejected')),
  title           TEXT NOT NULL,               -- 缺省 = entity_name（标题可见性=交集投影，代码裁决）
  summary         TEXT,                        -- 编译摘要（可见性=交集投影；由 summary_claim_ids 支撑）
  summary_claim_ids TEXT[] NOT NULL DEFAULT '{}',
  compiler        TEXT NOT NULL,               -- deterministic-mock-v1(...) / 真实模型 id（血缘）
  created_by      TEXT NOT NULL DEFAULT 'system:wiki-compiler',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, page_id),
  UNIQUE (tenant_id, security_domain, entity_name)
);

CREATE INDEX IF NOT EXISTS idx_wiki_page_status
  ON wiki_page (tenant_id, status, updated_at DESC);

-- claim：Wiki 事实与权限的最小单元（§5 wiki_claim）
CREATE TABLE IF NOT EXISTS wiki_claim (
  tenant_id      TEXT NOT NULL,
  claim_id       TEXT NOT NULL,                -- wc:<uuid>
  page_id        TEXT NOT NULL,
  page_version   BIGINT NOT NULL,              -- 归属页面版本（原子发布对齐）
  claim_version  INT NOT NULL DEFAULT 1,
  text           TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft','active','stale','conflict','deprecated')),
  risk           TEXT NOT NULL DEFAULT 'low' CHECK (risk IN ('low','high')),
  review_status  TEXT NOT NULL DEFAULT 'pending'
                 CHECK (review_status IN ('pending','auto_published','approved','rejected')),
  -- 低风险自动发布时抽样标记（审核队列展示用；非内容）
  sampled        BOOLEAN NOT NULL DEFAULT false,
  confidence     REAL,                         -- 编译器自报；确定性 mock 恒 1
  codes          TEXT[] NOT NULL DEFAULT '{}', -- 精确编号（与 raw 索引同一 extract 口径）
  invalid_reason TEXT,                         -- stale/conflict/deprecated 原因码（非内容）
  invalidated_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, claim_id)
);

CREATE INDEX IF NOT EXISTS idx_wiki_claim_page
  ON wiki_claim (tenant_id, page_id, state);
CREATE INDEX IF NOT EXISTS idx_wiki_claim_state
  ON wiki_claim (tenant_id, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_wiki_claim_review
  ON wiki_claim (tenant_id, review_status, risk, created_at)
  WHERE review_status = 'pending';

-- claim 来源血缘（§5 claim_source_ref / §6.3 required vs supporting）：
-- 用户对**全部必需来源**可见才可见该 claim；supporting 按当前 principal 过滤。
-- version_id 固定到编译时的当前版本——来源更新后旧引用立即过期（查询期版本终审）。
CREATE TABLE IF NOT EXISTS wiki_claim_source_ref (
  tenant_id   TEXT NOT NULL,
  claim_id    TEXT NOT NULL,
  ref_role    TEXT NOT NULL CHECK (ref_role IN ('required','supporting')),
  doc_id      TEXT NOT NULL,
  version_id  TEXT NOT NULL,
  chunk_ids   TEXT[] NOT NULL DEFAULT '{}',    -- 回查 raw 的定位（回查入口）
  block_ids   TEXT[] NOT NULL DEFAULT '{}',
  page        INT,
  ordinal     INT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, claim_id, doc_id, version_id, ref_role)
);

CREATE INDEX IF NOT EXISTS idx_wiki_claim_ref_doc
  ON wiki_claim_source_ref (tenant_id, doc_id, version_id);
CREATE INDEX IF NOT EXISTS idx_wiki_claim_ref_claim
  ON wiki_claim_source_ref (tenant_id, claim_id);

-- 依赖图（§5 dependency_edge）：来源版本 → block → claim/page。
-- 影响分析与增量失效的查询入口：按 doc/version 找受影响派生物。
CREATE TABLE IF NOT EXISTS wiki_dependency_edge (
  tenant_id        TEXT NOT NULL,
  source_doc_id    TEXT NOT NULL,
  source_version_id TEXT NOT NULL,
  block_id         TEXT,
  target_type      TEXT NOT NULL CHECK (target_type IN ('claim','page')),
  target_id        TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_doc_id, source_version_id, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_wiki_edge_doc
  ON wiki_dependency_edge (tenant_id, source_doc_id, source_version_id);
CREATE INDEX IF NOT EXISTS idx_wiki_edge_target
  ON wiki_dependency_edge (tenant_id, target_type, target_id);

-- 审核记录（追加-only；决策人不改历史）：高风险 claim 人工审核、低风险抽样复核。
CREATE TABLE IF NOT EXISTS wiki_review_decision (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  claim_id    TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  reviewer    TEXT NOT NULL,
  note        TEXT,
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wiki_review_claim
  ON wiki_review_decision (tenant_id, claim_id, decided_at DESC);
