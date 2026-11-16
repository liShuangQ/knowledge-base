-- 源权限快照（allow/deny，deny 优先；Step 2 的 PDP 以此为数据底座）
CREATE TABLE source_acl (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  doc_id          TEXT NOT NULL,
  principal_type  TEXT NOT NULL CHECK (principal_type IN ('user','group','tenant')),
  principal_id    TEXT NOT NULL,
  effect          TEXT NOT NULL CHECK (effect IN ('allow','deny')),
  security_domain TEXT,
  acl_source      TEXT,
  synced_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, doc_id, principal_type, principal_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES source_document(tenant_id, doc_id)
);

-- 按主体反查可见文档是 PDP 热路径
CREATE INDEX idx_source_acl_principal
  ON source_acl(tenant_id, principal_type, principal_id);
