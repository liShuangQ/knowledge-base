-- 文档逻辑身份（不随版本变化）
CREATE TABLE source_document (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           TEXT NOT NULL REFERENCES tenant(tenant_id),
  doc_id              TEXT NOT NULL,
  source_type         TEXT NOT NULL DEFAULT 'upload',
  domain              TEXT,
  owner               TEXT,
  authority_level     TEXT NOT NULL DEFAULT 'normal',
  current_version_id  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, doc_id)
);

CREATE INDEX idx_source_document_tenant ON source_document(tenant_id);
