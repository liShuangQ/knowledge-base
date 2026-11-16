-- 查询可见性与迟到任务裁决的唯一依据（设计 §4.6.1 统一可见性栅栏）
CREATE TABLE query_visibility_manifest (
  tenant_id                TEXT NOT NULL,
  doc_id                   TEXT NOT NULL,
  active_index_generation  TEXT,
  current_version_id       TEXT,
  fallback_version_id      TEXT,
  fencing_token            BIGINT NOT NULL DEFAULT 0,
  blocked                  BOOLEAN NOT NULL DEFAULT false,
  block_reason             TEXT,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES source_document(tenant_id, doc_id)
);
