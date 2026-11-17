-- Step 7：用户反馈与待审核队列（设计 §15.1 POST /feedback；ADR-0003）
-- - 反馈只保存可审计骨架：query_id / answer_hash / evidence_ids / 类型 / 脱敏问题摘要，
--   默认不保存问题、回答、证据全文（硬规则 8）。
-- - 级联失效采用「读取时按 evidence/version 对 manifest + PDP 实时复核」：
--   证据被删除（tombstone）/ 撤版 / 撤权后，反馈立即判失效，管理页不回显失效摘要。
-- - group_ids 为反馈时主体组快照：管理端复核走真实 PDP 决策，不伪造授权。

-- /query 响应新增 answer_hash（sha256；不含原文），反馈提交时用于服务端一致性校验
ALTER TABLE query_run ADD COLUMN answer_hash TEXT;

CREATE TABLE feedback (
  id               TEXT PRIMARY KEY,            -- fb:<uuid>
  tenant_id        TEXT NOT NULL,
  principal_id     TEXT NOT NULL,
  query_id         TEXT NOT NULL REFERENCES query_run(id) ON DELETE CASCADE,
  answer_hash      TEXT NOT NULL,               -- 必须等于 query_run.answer_hash（API 校验）
  evidence_ids     TEXT[] NOT NULL DEFAULT '{}',-- ⊆ 该次 query_evidence 的证据 id
  group_ids        TEXT[] NOT NULL DEFAULT '{}',-- 反馈主体组快照（管理端失效复核 PDP 用）
  feedback_type    TEXT NOT NULL
                   CHECK (feedback_type IN ('helpful','not_helpful','outdated')),
  question_summary TEXT NOT NULL DEFAULT '',    -- 服务端脱敏裁剪后的摘要（≤64 字符）
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一主体对同一次查询的同一种反馈只留一条（幂等；改主意换类型提交）
  UNIQUE (query_id, principal_id, feedback_type)
);

CREATE INDEX idx_feedback_tenant ON feedback(tenant_id, created_at DESC);
CREATE INDEX idx_feedback_query ON feedback(query_id);
