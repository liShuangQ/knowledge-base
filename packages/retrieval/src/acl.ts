/**
 * ACL token：有效规则的 allow → 索引侧预过滤 token（设计 §6/§7.3）。
 * - 只投影 allow 规则（deny 优先由 PDP 在查询期终审，索引 token 仅做候选预过滤）
 * - 无任何 allow 规则的文档：token 集为空 → 不得进入查询索引（fail closed，任务层拒绝）
 * - 有效规则 = 文档自己的规则 ∪ 所属空间的规则（产品化 P0-2，ADR-0007）
 */
import type { Pool, PoolClient } from "pg";
import type { AclRule } from "@kb/policy";

/**
 * 取某篇文档的**有效规则**（视图 source_acl_effective：文档级 ∪ 所属空间级）。
 * 索引 token 与对账都必须从这里读：空间规则变更后，文档自己的 source_acl 行并不变，
 * 只读 source_acl 会算出陈旧的 token。
 */
export async function loadEffectiveAcl(
  q: Pool | PoolClient,
  tenantId: string,
  docId: string,
): Promise<AclRule[]> {
  const { rows } = await q.query<AclRule>(
    `SELECT principal_type, principal_id, effect, security_domain
       FROM source_acl_effective WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
  return rows;
}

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
