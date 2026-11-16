-- 事务型 outbox：数据库与搜索引擎间不做脆弱双写（设计 §4.6）
CREATE TABLE outbox (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        TEXT NOT NULL UNIQUE,
  tenant_id       TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  aggregate_type  TEXT NOT NULL,
  aggregate_id    TEXT NOT NULL,
  payload         JSONB NOT NULL,
  priority        INT NOT NULL DEFAULT 5,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ,
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT
);

-- 分发器按 未处理 + 优先级 + 可重试时间 扫描
CREATE INDEX idx_outbox_pending ON outbox(processed_at, priority, next_attempt_at);
