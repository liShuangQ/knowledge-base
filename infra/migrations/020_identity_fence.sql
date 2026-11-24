-- 产品化 P0-1（ADR-0006 §4）：身份变更栅栏。
-- token_not_before：该主体在此值之前签发的 access token 一律被认证层拒绝。
-- 单位是 epoch 秒，取自 Keycloak 的签发时钟（变更完成后签发的服务账号 token 的 iat + 1），
-- 与被检 token 的 iat 同源——所以比对不需要时钟容差。
-- NULL = 无栅栏（从未经控制台变更）。与 authz_generation 分工：代际让查询缓存失效，
-- 栅栏让旧 token 本身失效；两者都要做。
ALTER TABLE principal_authz_state
  ADD COLUMN token_not_before BIGINT;
