-- 服务端授权状态（Step 2）：principal 档案 + authz_generation
-- - group_ids 为「最近一次认证时观察到」的组成员关系快照（来自已验证 JWT，不信任前端）
-- - authz_generation 是授权代际：组成员关系或 ACL 策略变化后必须提升，
--   使缓存键（设计 §6.5：tenant/principal/permission fingerprint/authz_generation）失效
-- - 默认值 1：从未见过策略变更的主体使用基线代际
CREATE TABLE principal_authz_state (
  tenant_id        TEXT NOT NULL REFERENCES tenant(tenant_id),
  principal_id     TEXT NOT NULL,
  group_ids        TEXT[] NOT NULL DEFAULT '{}',
  authz_generation BIGINT NOT NULL DEFAULT 1,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id)
);

-- 按组提升代际（组内成员变化后失效相关主体）走该索引
CREATE INDEX idx_principal_authz_group ON principal_authz_state USING gin (group_ids);
