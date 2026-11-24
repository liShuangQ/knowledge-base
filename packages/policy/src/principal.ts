/**
 * PrincipalContext（设计 §6.1）：由服务端从已验证 JWT 构造，前端传入的
 * user_id / tenant_id / group_ids 一律不作为授权依据。
 */
export interface PrincipalContext {
  tenant_id: string;
  /** 形如 user:{sub}（sub 来自已验证 token） */
  principal_id: string;
  /** 形如 group:finance（由 Keycloak 组路径 /finance 规范化） */
  group_ids: string[];
  /** 形如 kb-admin */
  roles: string[];
  classification_clearance: string;
  /** 服务端解析的授权代际（缓存键组成部分，设计 §6.5） */
  authz_generation: number;
}

/** 已验证 access token 中我们关心的声明子集 */
export interface VerifiedTokenClaims {
  sub?: unknown;
  kb_tenant?: unknown;
  kb_roles?: unknown;
  kb_clearance?: unknown;
  groups?: unknown;
}

/** Keycloak 组路径 /finance → group:finance；非字符串/空值原样丢弃 */
export function normalizeGroupPath(path: unknown): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  const trimmed = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  return `group:${trimmed}`;
}

function toStringArray(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function firstString(value: unknown): string | null {
  const arr = toStringArray(value);
  return arr[0] ?? null;
}

export class PrincipalBuildError extends Error {}

/** access token 落在身份变更栅栏之前（ADR-0006 §4）：必须重新登录 */
export class IdentityFenceError extends Error {}

/**
 * 身份变更栅栏判定（ADR-0006 §4）：token 签发时刻早于栅栏即拒绝。
 *
 * issuedAt 与 tokenNotBefore 都是 epoch 秒，且同源于 Keycloak 的签发时钟——栅栏值取自
 * 「变更完成之后」签发的一枚 token 的 iat（见 apps/api identityService.applyIdentityChange），
 * 所以这里不做时钟容差。若改用数据库本机时钟再加容差，被撤权的人只要持续刷新 token，
 * 手里就总有一张落在容差窗口内、仍带旧组的 token。
 *
 * 栅栏已设而 token 没有 iat：无法证明它足够新，fail closed。
 * 栅栏为 NULL（从未变更）：一律放行，与引入栅栏之前的行为一致。
 */
export function isTokenBeforeFence(
  issuedAt: number | undefined,
  tokenNotBefore: number | null,
): boolean {
  if (tokenNotBefore === null) return false;
  if (issuedAt === undefined || !Number.isFinite(issuedAt)) return true;
  return issuedAt < tokenNotBefore;
}

/**
 * 从已验证 token 声明构造 PrincipalContext（不含 authz_generation，
 * 该值必须由服务端授权状态库解析后填入——见 PgPolicyStore.resolvePrincipal）。
 * 任何必需声明缺失/非法都抛错（fail closed），绝不猜测默认租户。
 */
export function buildPrincipalFromClaims(
  claims: VerifiedTokenClaims,
): Omit<PrincipalContext, "authz_generation"> {
  const sub = firstString(claims.sub);
  const tenant = firstString(claims.kb_tenant);
  if (!sub) throw new PrincipalBuildError("token 缺少 sub 声明");
  if (!tenant) throw new PrincipalBuildError("token 缺少 kb_tenant 声明");
  if (!/^[a-z0-9][a-z0-9:_-]*$/i.test(tenant)) {
    throw new PrincipalBuildError(`kb_tenant 声明非法: ${tenant}`);
  }
  const groupIds = toStringArray(claims.groups)
    .map(normalizeGroupPath)
    .filter((g): g is string => g !== null);
  return {
    tenant_id: tenant,
    principal_id: `user:${sub}`,
    group_ids: [...new Set(groupIds)].sort(),
    roles: [...new Set(toStringArray(claims.kb_roles))].sort(),
    classification_clearance: firstString(claims.kb_clearance) ?? "internal",
  };
}
