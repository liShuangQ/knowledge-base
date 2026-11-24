-- 产品化 P0-2（ADR-0007）：空间模型——租户下的第一级信息架构，权限可按空间批量继承。
-- 语义：文档的有效规则 = 文档自己的规则 ∪ 所属空间的规则；deny 优先不变（PDP 本身不改）。
-- 本文件可重复执行：DDL 用 IF NOT EXISTS / OR REPLACE，回填用 ON CONFLICT DO NOTHING。

-- 1) 空间：name 租户内唯一；每个租户至多一个默认空间
CREATE TABLE IF NOT EXISTS space (
  tenant_id   TEXT NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  space_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  is_default  BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, space_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_name
  ON space (tenant_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_space_default
  ON space (tenant_id) WHERE is_default;

-- 2) 存量租户补建默认空间（固定 ID default）。必须先于给 source_document 加外键
INSERT INTO space (tenant_id, space_id, name, is_default)
SELECT t.tenant_id, 'default', '默认空间', true
  FROM tenant t
 WHERE NOT EXISTS (
   SELECT 1 FROM space s WHERE s.tenant_id = t.tenant_id AND s.is_default
 )
ON CONFLICT DO NOTHING;

-- 3) 文档归属空间：非空、缺省 default——存量文档随列默认值全部迁入默认空间
ALTER TABLE source_document
  ADD COLUMN IF NOT EXISTS space_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_source_document_space
  ON source_document (tenant_id, space_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_source_document_space'
  ) THEN
    ALTER TABLE source_document
      ADD CONSTRAINT fk_source_document_space
      FOREIGN KEY (tenant_id, space_id) REFERENCES space (tenant_id, space_id);
  END IF;
END $$;

-- 4) 空间级授权规则：与 source_acl 同形（主体类型 / 效果 / 可选安全域），外键指向空间
CREATE TABLE IF NOT EXISTS space_acl (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  space_id        TEXT NOT NULL,
  principal_type  TEXT NOT NULL CHECK (principal_type IN ('user','group','tenant')),
  principal_id    TEXT NOT NULL,
  effect          TEXT NOT NULL CHECK (effect IN ('allow','deny')),
  security_domain TEXT,
  acl_source      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, space_id, principal_type, principal_id),
  FOREIGN KEY (tenant_id, space_id)
    REFERENCES space (tenant_id, space_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_space_acl_principal
  ON space_acl (tenant_id, principal_type, principal_id);

-- 5) 有效规则视图：凡用规则做授权判定或计算索引 token 的读路径一律读这里。
--    同一 (文档, 主体) 可能同时有文档级与空间级两行（如文档 allow + 空间 deny），都返回，由 deny 优先裁决。
CREATE OR REPLACE VIEW source_acl_effective AS
SELECT tenant_id, doc_id, principal_type, principal_id, effect, security_domain, acl_source,
       'document'::text AS scope
  FROM source_acl
UNION ALL
SELECT d.tenant_id, d.doc_id, a.principal_type, a.principal_id, a.effect, a.security_domain, a.acl_source,
       'space'::text AS scope
  FROM space_acl a
  JOIN source_document d
    ON d.tenant_id = a.tenant_id AND d.space_id = a.space_id;

-- 6) 新建租户自动带出默认空间：由触发器保证，不依赖某条代码路径
CREATE OR REPLACE FUNCTION kb_tenant_default_space() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO space (tenant_id, space_id, name, is_default)
  VALUES (NEW.tenant_id, 'default', '默认空间', true)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_tenant_default_space ON tenant;
CREATE TRIGGER trg_tenant_default_space
  AFTER INSERT ON tenant
  FOR EACH ROW EXECUTE FUNCTION kb_tenant_default_space();
