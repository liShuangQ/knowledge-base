-- 评测中心产品化（路线图 G9/P1-5 前置）：管理员可建用例集、触发评测运行并留存记录。
-- 红线（沿用 Step 11 口径）：运行明细不落模型回答与证据原文——failing_cases
-- 只存 case_id / tags / failureNotes（runner 自产的结构性失败说明）。
-- run_scope 说明：内置集运行统一播种/清理 t-eval 评测租户，跨租户并发会互相
-- 踩踏语料，因此除「同租户单飞」外，内置集运行还需全局串行（服务层以咨询锁
-- + uq_eval_run_set_active 兜底）；自建集按租户单飞即可。

CREATE TABLE eval_case_set (
  id           TEXT PRIMARY KEY,            -- evs:<uuid>
  tenant_id    TEXT NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  cases        JSONB NOT NULL,              -- EvalCase[]（入库前已通过严格校验）
  cases_sha256 TEXT NOT NULL,               -- 原始 JSONL 文本指纹（追溯用）
  source       TEXT NOT NULL CHECK (source IN ('builtin','custom')),
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE INDEX idx_eval_case_set_tenant ON eval_case_set(tenant_id, created_at DESC);

CREATE TABLE eval_run (
  id            TEXT PRIMARY KEY,           -- evr:<uuid>
  tenant_id     TEXT NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  case_set_id   TEXT NOT NULL REFERENCES eval_case_set(id) ON DELETE CASCADE,
  run_scope     TEXT NOT NULL CHECK (run_scope IN ('builtin','custom')),
  config        JSONB NOT NULL,             -- {provider, useRerank, limit, principal?（自建集主体快照）}
  status        TEXT NOT NULL CHECK (status IN ('queued','running','passed','failed','error')),
  totals        JSONB,
  slices        JSONB,
  gates         JSONB,
  failing_cases JSONB,                      -- [{case_id, tags, failureNotes}]
  versions      JSONB,                      -- embedder/generator/wiki/agent/retrieval 管线指纹
  error         TEXT,
  created_by    TEXT NOT NULL,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_eval_run_tenant_created ON eval_run(tenant_id, created_at DESC);

-- 同租户单飞：queued/running 期间不允许再入队（部分唯一索引，DB 层兜底）
CREATE UNIQUE INDEX uq_eval_run_tenant_active
  ON eval_run(tenant_id) WHERE status IN ('queued','running');

-- 同用例集单飞（内置集行为跨租户共享受此约束；跨租户的内置集行为各自
-- 独立行，全局串行由服务层咨询锁保证，见 evalAdminService）
CREATE UNIQUE INDEX uq_eval_run_set_active
  ON eval_run(case_set_id) WHERE status IN ('queued','running');
