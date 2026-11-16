-- 基线租户种子（幂等）：本地 Keycloak realm 中固定测试身份所属的租户。
-- 必须先于任何 principal 首次认证存在——resolvePrincipal 对未知租户 fail closed，
-- 因此不能用管理 API 自举（管理员自己也要求租户存在）。
INSERT INTO tenant (tenant_id, name) VALUES
  ('tenant:a', '企业A（默认测试租户）'),
  ('tenant:b', '企业B（跨租户对照租户）')
ON CONFLICT (tenant_id) DO NOTHING;
