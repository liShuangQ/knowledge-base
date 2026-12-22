-- 质量运营闭环（反馈分诊/入库 + 在线查询延迟/筛选落账）。
-- 1) query_run：记录查询延迟与生效的文档级筛选，供质量看板按时间/空间分析。
ALTER TABLE query_run
  ADD COLUMN IF NOT EXISTS latency_ms INTEGER,
  ADD COLUMN IF NOT EXISTS filters JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2) feedback：分诊状态与评测入库锚点（既有反馈默认 open）。
ALTER TABLE feedback
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS resolution_note TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS resolved_by TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS promoted_case_set_id TEXT,
  ADD COLUMN IF NOT EXISTS promoted_case_id TEXT;

ALTER TABLE feedback
  DROP CONSTRAINT IF EXISTS feedback_status_check;
ALTER TABLE feedback
  ADD CONSTRAINT feedback_status_check
  CHECK (status IN ('open', 'resolved', 'dismissed', 'promoted'));

CREATE INDEX IF NOT EXISTS idx_feedback_tenant_status
  ON feedback (tenant_id, status, created_at DESC);

-- 3) 分诊事件流水：谁在何时把哪条反馈改成了什么状态（不含问题/答案原文）。
CREATE TABLE IF NOT EXISTS feedback_triage_event (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL
              CHECK (action IN ('resolve', 'dismiss', 'promote_to_eval')),
  note        TEXT NOT NULL DEFAULT '',
  case_set_id TEXT,
  case_id     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_feedback_triage_feedback
  ON feedback_triage_event (tenant_id, feedback_id, created_at DESC);
