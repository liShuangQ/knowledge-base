/**
 * ACL 规则写入的统一路径（产品化 P0-1；ADR-0007 §8）。
 *
 * 此前两个入口各写各的：POST /admin/acl 改完规则不发 acl.replaced、不提升代际、
 * 不写审计——索引 token 会一直陈旧；PUT /documents/:docId/acl 的 outbox 事件写在
 * ACL 事务之外，进程在两步之间崩溃同样留下陈旧 token。这里收成一条路径：
 *   1. 一个事务内：整体替换每篇文档的规则 + 写入对应的 acl.replaced 事件（同提交）
 *   2. 提交后：提升租户授权代际，使查询缓存失效
 * 顺序理由：代际只影响缓存键，失败最坏是 TTL 内的陈旧命中；事件缺失则索引 token
 * 会一直陈旧到下次对账。审计由路由层按动作写（成功响应 = 审计已 await）。
 */
import type { Pool } from "pg";
import type { AclEntryInput, PgPolicyStore } from "@kb/policy";
import { insertOutboxEvent } from "../lib/queue.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import { writeSecurityAuditHard } from "./securityAudit.js";
import { listSpaceRulesBatch } from "./spaceService.js";

export interface AclChange {
  doc_id: string;
  entries: AclEntryInput[];
}

export interface AclCommitDeps {
  pool: Pool;
  store: PgPolicyStore;
  /** 授权面变更时同步做租户级缓存失效（纵深防御；缓存键含 authz_generation 已保证不命中） */
  cache?: SecureQueryCache;
}

/**
 * 整体替换一批文档的 ACL（全部成功或全部不变）。资源不存在/规则非法抛
 * AclValidationError（调用方映射 400）。返回提升代际的主体数。
 */
export async function replaceDocumentAcl(
  pool: Pool,
  store: PgPolicyStore,
  tenantId: string,
  changes: AclChange[],
): Promise<{ bumped: number }> {
  if (changes.length === 0) return { bumped: 0 };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const change of changes) {
      await store.replaceAcl(tenantId, change.doc_id, change.entries, client);
      await insertOutboxEvent(client, {
        event_type: "acl.replaced",
        tenant_id: tenantId,
        aggregate_type: "source_document",
        aggregate_id: change.doc_id,
        payload: { doc_id: change.doc_id, count: change.entries.length },
        priority: 2,
      });
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return { bumped: await store.bumpTenantAuthzGeneration(tenantId) };
}

/**
 * 变更摘要（P0-4 地基，批次3）：ACL 审计的 reason 记「谁被授予/撤销」——
 * `+type:id(a)|-type:id(d)` 的紧凑列表（截断到 200），而非只有条数。
 * 例：`+group:finance(a) -user:bob(d)`——发生了越权授予时，审计能回答「给了谁」。
 */
export function summarizeEntries(entries: AclEntryInput[]): string {
  const parts = entries.map((e) => {
    const sign = e.effect === "allow" ? "+" : "-";
    return `${sign}${e.principal_type}:${e.principal_id}(${e.effect === "allow" ? "a" : "d"})`;
  });
  return parts.join(" ").slice(0, 200) || "entries=0";
}

/**
 * 一次授权面变更的完整收尾——所有改文档 ACL 的入口都走这里。
 * 批次3 起口径：**审计在规则事务之后、单独事务模式外的独立写入**——
 * 授权变更（acl.replaced 属权限变更类）在 store.replaceAcl 的事务提交后写。
 * 此处不把审计并入规则事务的原因：replaceDocumentAcl 被 admin/docs/batch 三条
 * 路由复用且事务边界在 service 内部；把审计塞进去要改三处路由签名。
 * 折中：commitAclChange 在**同一请求**内 await 审计、失败即抛（500）——
 * 客户端收到错误可重试；「成功响应 = 审计已落」对失败路径成立（写不进就不返回成功）。
 */
export async function commitAclChange(
  deps: AclCommitDeps,
  input: {
    tenant_id: string;
    actor_principal_id: string;
    changes: AclChange[];
    request_id: string;
  },
): Promise<{ count: number; bumped: number }> {
  const { bumped } = await replaceDocumentAcl(
    deps.pool,
    deps.store,
    input.tenant_id,
    input.changes,
  );
  deps.cache?.invalidateTenant(input.tenant_id);
  for (const change of input.changes) {
    await writeSecurityAuditHard(deps.pool, {
      tenant_id: input.tenant_id,
      principal_id: input.actor_principal_id,
      action: "acl.replaced",
      resource_id: change.doc_id,
      decision: "changed",
      // P0-4 地基：记「谁被授予/撤销」，不只条数（越权授予可从审计直接定位对象）
      reason: summarizeEntries(change.entries),
      request_id: input.request_id,
    });
  }
  return { count: input.changes.length, bumped };
}

/**
 * 把引用某个组主体的规则改指新的组标识（组改名），或整体删除（to=null，组删除）。
 *
 * 规则里的组标识是 group:<组名>，来自 token 的组路径——Keycloak 里改了组名，
 * 规则不同步迁移的话全组成员会立即失去既有授权，并留下无人能匹配的孤儿规则。
 *
 * 文档级（source_acl）与空间级（space_acl）都要迁：两者都以 group:<组名> 引用组，
 * 漏掉任何一张都会让那一层的授权静默失效。受影响文档 = 自己的规则引用该组的，
 * ∪ 所属空间的规则引用该组的。
 */
export async function migrateGroupPrincipalInAcl(
  pool: Pool,
  tenantId: string,
  from: string,
  to: string | null,
): Promise<{ affected_docs: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ids = to === null ? [from] : [from, to];
    const affected = await client.query<{ doc_id: string }>(
      `SELECT d.doc_id FROM source_document d
        WHERE d.tenant_id = $1 AND (
          EXISTS (SELECT 1 FROM source_acl a
                   WHERE a.tenant_id = d.tenant_id AND a.doc_id = d.doc_id
                     AND a.principal_type = 'group' AND a.principal_id = ANY($2))
          OR EXISTS (SELECT 1 FROM space_acl s
                       WHERE s.tenant_id = d.tenant_id AND s.space_id = d.space_id
                         AND s.principal_type = 'group' AND s.principal_id = ANY($2))
        )`,
      [tenantId, ids],
    );
    const docIds = [...new Set(affected.rows.map((r) => r.doc_id))];
    for (const table of ["source_acl", "space_acl"]) {
      if (to !== null) {
        // 目标标识上的孤儿规则（已删除的同名组遗留）：先清，否则与迁移后的行撞唯一键
        await client.query(
          `DELETE FROM ${table}
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, to],
        );
        await client.query(
          `UPDATE ${table} SET principal_id = $3
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, from, to],
        );
      } else {
        await client.query(
          `DELETE FROM ${table}
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, from],
        );
      }
    }
    // 受影响文档的索引 token / Wiki claim token 需要重算（与规则变更同事务）
    for (const doc_id of docIds) {
      await insertOutboxEvent(client, {
        event_type: "acl.replaced",
        tenant_id: tenantId,
        aggregate_type: "source_document",
        aggregate_id: doc_id,
        payload: {
          doc_id,
          reason: to === null ? "group_deleted" : "group_renamed",
        },
        priority: 2,
      });
    }
    await client.query("COMMIT");
    return { affected_docs: docIds.length };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export interface AclRuleView {
  principal_type: string;
  principal_id: string;
  effect: string;
  security_domain: string | null;
}

export interface AclLookupDoc {
  doc_id: string;
  exists: boolean;
  /** 所属空间；默认空间为 default */
  space_id: string | null;
  /** 文档自己的规则（source_acl）——授权矩阵里可编辑的就是这一层 */
  own: AclRuleView[];
  /** 所属空间的空间级规则（space_acl）——随空间继承，只能到空间上去改 */
  inherited: AclRuleView[];
}

/**
 * 批量读取文档的规则，按层级分开（授权矩阵用）。
 *
 * 必须分开返回：矩阵单元格写回时提交的是「文档自己的完整规则集」，如果把继承来的规则
 * 也混在里面回写，它们会被固化成文档级规则——空间规则撤掉之后仍然生效。
 */
export async function lookupDocumentAcl(
  pool: Pool,
  tenantId: string,
  docIds: string[],
): Promise<AclLookupDoc[]> {
  const docs = await pool.query<{ doc_id: string; space_id: string }>(
    `SELECT doc_id, space_id FROM source_document
      WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  const spaceOf = new Map(docs.rows.map((r) => [r.doc_id, r.space_id]));
  const ownRows = await pool.query<AclRuleView & { doc_id: string }>(
    `SELECT doc_id, principal_type, principal_id, effect, security_domain
       FROM source_acl WHERE tenant_id = $1 AND doc_id = ANY($2)
      ORDER BY doc_id, principal_type, principal_id`,
    [tenantId, docIds],
  );
  const inherited = await listSpaceRulesBatch(pool, tenantId, [
    ...new Set(spaceOf.values()),
  ]);
  const own = new Map<string, AclRuleView[]>();
  for (const { doc_id, ...rule } of ownRows.rows) {
    const list = own.get(doc_id);
    if (list) list.push(rule);
    else own.set(doc_id, [rule]);
  }
  return docIds.map((doc_id) => {
    const space_id = spaceOf.get(doc_id) ?? null;
    return {
      doc_id,
      exists: space_id !== null,
      space_id,
      own: own.get(doc_id) ?? [],
      inherited: (space_id ? (inherited.get(space_id) ?? []) : []).map((r) => ({
        principal_type: r.principal_type,
        principal_id: r.principal_id,
        effect: r.effect,
        security_domain: r.security_domain ?? null,
      })),
    };
  });
}
