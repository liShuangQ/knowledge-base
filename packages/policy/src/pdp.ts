/**
 * PDP：确定性授权决策（设计 §3.1 / §6.1）。
 * 规则求值顺序固定：跨租户拒绝 → 租户未启用 → 资源不存在 → deny 优先 →
 * 任一 allow 放行 → 其余一律拒绝（fail closed）。
 * 决策不涉及模型、prompt 或前端行为；本模块保持纯函数，便于完整矩阵测试。
 */
import type { PrincipalContext } from "./principal.js";

export const ACL_EFFECTS = ["allow", "deny"] as const;
export type AclEffect = (typeof ACL_EFFECTS)[number];

export const ACL_PRINCIPAL_TYPES = ["user", "group", "tenant"] as const;
export type AclPrincipalType = (typeof ACL_PRINCIPAL_TYPES)[number];

/** 单条 ACL 规则（source_acl 表一行的投影） */
export interface AclRule {
  principal_type: AclPrincipalType;
  principal_id: string;
  effect: AclEffect;
  security_domain?: string | null;
}

export interface DecisionRequest {
  /** 资源所属租户（API 层固定取 principal.tenant_id，此处再校验一次作纵深防御） */
  tenant_id: string;
  doc_id: string;
  /** 本期动作固定为 read；预留后续 write/admin 细分 */
  action?: string;
}

export type DenyReason =
  | "cross_tenant"
  | "tenant_inactive"
  | "unknown_resource"
  | "deny_rule"
  | "no_matching_allow";

export interface PdpDecision {
  decision: "allow" | "deny";
  reason: "allow" | DenyReason;
  /** 命中的规则（allow 时返回；deny 时不返回规则，避免向未授权方泄露策略细节） */
  matched?: AclRule;
  authz_generation: number;
}

export interface ResourceFacts {
  /** 资源（tenant, doc）是否存在且未删除 */
  exists: boolean;
  /** 资源租户是否启用 */
  tenant_active: boolean;
  rules: AclRule[];
}

function isApplicable(
  rule: AclRule,
  principal: PrincipalContext,
  req: DecisionRequest,
): boolean {
  switch (rule.principal_type) {
    case "user":
      return rule.principal_id === principal.principal_id;
    case "group":
      return principal.group_ids.includes(rule.principal_id);
    case "tenant":
      return rule.principal_id === req.tenant_id;
    default:
      return false;
  }
}

/** 单资源决策（纯函数）。deny 永远优先于 allow；无匹配规则即拒绝。 */
export function decide(
  principal: PrincipalContext,
  req: DecisionRequest,
  facts: ResourceFacts,
): PdpDecision {
  const base = { authz_generation: principal.authz_generation };
  if (principal.tenant_id !== req.tenant_id) {
    return { decision: "deny", reason: "cross_tenant", ...base };
  }
  if (!facts.tenant_active) {
    return { decision: "deny", reason: "tenant_inactive", ...base };
  }
  if (!facts.exists) {
    return { decision: "deny", reason: "unknown_resource", ...base };
  }
  const applicable = facts.rules.filter((r) => isApplicable(r, principal, req));
  const deny = applicable.find((r) => r.effect === "deny");
  if (deny) {
    return { decision: "deny", reason: "deny_rule", ...base };
  }
  const allow = applicable.find((r) => r.effect === "allow");
  if (allow) {
    return { decision: "allow", reason: "allow", matched: allow, ...base };
  }
  return { decision: "deny", reason: "no_matching_allow", ...base };
}

/** 批量授权（Step 2 要求的批量接口）：对每个资源独立决策，未知资源 fail closed。 */
export function decideBatch(
  principal: PrincipalContext,
  requests: DecisionRequest[],
  factsOf: (req: DecisionRequest) => ResourceFacts,
): PdpDecision[] {
  return requests.map((req) => decide(principal, req, factsOf(req)));
}
