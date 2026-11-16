-- 不可变原文版本（状态机见设计 §4.2；业务有效时间与系统记录时间分离）
CREATE TABLE source_version (
  id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              TEXT NOT NULL,
  doc_id                 TEXT NOT NULL,
  version_id             TEXT NOT NULL,
  content_hash           TEXT NOT NULL,
  storage_key            TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'uploaded',
  effective_from         TIMESTAMPTZ,
  effective_to           TIMESTAMPTZ,
  recorded_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at             TIMESTAMPTZ,
  supersedes_version_id  TEXT,
  parser_name            TEXT,
  parser_version         TEXT,
  ir_hash                TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, doc_id, version_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES source_document(tenant_id, doc_id),
  CHECK (status IN ('uploaded','quarantined','scanning','rejected','parsing',
                    'quality_review','quality_checked','indexing','published',
                    'superseded','blocked','tombstoned','failed'))
);

-- 发布状态查询是热路径
CREATE INDEX idx_source_version_status ON source_version(tenant_id, status);
