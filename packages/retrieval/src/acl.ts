/**
 * ACL token：source_acl 允许规则 → 索引侧预过滤 token（设计 §6/§7.3）。
 * - 只投影 allow 规则（deny 优先由 PDP 在查询期终审，索引 token 仅做候选预过滤）
 * - 无任何 allow 规则的文档：token 集为空 → 不得进入查询索引（fail closed，任务层拒绝）
 */
import type { AclRule } from "@kb/policy";

export function allowTokens(rules: AclRule[]): string[] {
  const tokens = new Set<string>();
  for (const r of rules) {
    if (r.effect !== "allow") continue;
    tokens.add(`${r.principal_type}:${r.principal_id}`);
  }
  return [...tokens].sort();
}

/** principal 的查询 token 集（user 自身 + 所属组 + 租户） */
export function principalTokens(input: {
  principal_id: string;
  group_ids: string[];
  tenant_id: string;
}): string[] {
  return [
    `user:${input.principal_id}`,
    ...input.group_ids.map((g) => `group:${g}`),
    `tenant:${input.tenant_id}`,
  ];
}
