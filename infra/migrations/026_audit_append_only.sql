-- 批次3（P0-4 地基）：security_audit_log 的数据库级追加-only。
-- 此前仅为应用层约定（无 UPDATE/DELETE 路径）；任何直连库的人/脚本/恢复流程都可改删。
-- 触发器与 025 的 revocation_journal 同机制：拒绝 UPDATE/DELETE，插入不受影响。
-- 测试侧清理用 SET session_replication_role = replica 绕过（运维操作，非应用路径）。
CREATE OR REPLACE FUNCTION kb_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security_audit_log 追加-only：禁止 %', TG_OP;
END $$;

DROP TRIGGER IF EXISTS trg_audit_append_only ON security_audit_log;
CREATE TRIGGER trg_audit_append_only
  BEFORE UPDATE OR DELETE ON security_audit_log
  FOR EACH ROW EXECUTE FUNCTION kb_audit_append_only();

-- 读取端点筛选维度的支撑索引（批次3：principal_id / resource_id / created_at 过滤）
CREATE INDEX IF NOT EXISTS idx_security_audit_principal
  ON security_audit_log (tenant_id, principal_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_resource
  ON security_audit_log (tenant_id, resource_id, id DESC);
