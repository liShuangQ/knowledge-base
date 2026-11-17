-- Step 8：安全审计日志（设计 §12.2「审计日志防篡改、普通可观测日志与安全审计分离」）
-- 只记 id/动作/裁决/原因码/request_id——不含原文、token、证据内容（硬规则 8）。
-- 追加-only：应用代码不提供 UPDATE/DELETE 路径；保留期治理属 Step 12。
CREATE TABLE IF NOT EXISTS security_audit_log (
  id           BIGSERIAL PRIMARY KEY,
  tenant_id    TEXT        NOT NULL,
  principal_id TEXT        NOT NULL,
  -- 动作枚举（应用层约定）：access.denied / acl.replaced / document.deleted /
  -- version.retired / governance.updated
  action       TEXT        NOT NULL,
  resource_type TEXT       NOT NULL DEFAULT 'document',
  resource_id  TEXT,
  decision     TEXT        NOT NULL,
  -- 原因码（如 PDP deny reason：deny_rule/cross_tenant/...），非内容
  reason       TEXT,
  request_id   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_audit_tenant_time
  ON security_audit_log (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_action
  ON security_audit_log (tenant_id, action, created_at DESC);
