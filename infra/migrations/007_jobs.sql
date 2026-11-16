-- 可靠任务队列：幂等键 + 状态机 + 重试/死信 + FOR UPDATE SKIP LOCKED 认领（Step 3 消费）
CREATE TABLE job (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  job_type        TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','running','succeeded','failed','dead')),
  priority        INT NOT NULL DEFAULT 5,
  payload         JSONB,
  attempts        INT NOT NULL DEFAULT 0,
  max_attempts    INT NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by       TEXT,
  locked_at       TIMESTAMPTZ,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (job_type, idempotency_key)
);

-- 认领扫描热路径：pending + 优先级 + 到期
CREATE INDEX idx_job_claim ON job(status, priority, next_attempt_at);
