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
import { writeSecurityAudit } from "./securityAudit.js";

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
 * 一次授权面变更的完整收尾——所有改文档 ACL 的入口都走这里：
 * 规则 + 事件同事务 → 提升代际 → 缓存失效 → 逐文档审计（await，成功响应 = 审计已落）。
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
    await writeSecurityAudit(deps.pool, {
      tenant_id: input.tenant_id,
      principal_id: input.actor_principal_id,
      action: "acl.replaced",
      resource_id: change.doc_id,
      decision: "changed",
      reason: `entries=${change.entries.length}`,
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
 * 当前只涉及 source_acl。P0-2 引入空间后，space_acl 同样以 group:<组名> 引用组，
 * 届时必须把空间级规则并入这里（否则改组名会让空间级授权静默失效）。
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
      `SELECT DISTINCT doc_id FROM source_acl
        WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = ANY($2)`,
      [tenantId, ids],
    );
    const docIds = [...new Set(affected.rows.map((r) => r.doc_id))];
    if (docIds.length > 0) {
      if (to !== null) {
        // 目标标识上的孤儿规则（已删除的同名组遗留）：先清，否则与迁移后的行撞唯一键
        await client.query(
          `DELETE FROM source_acl
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, to],
        );
        await client.query(
          `UPDATE source_acl SET principal_id = $3
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, from, to],
        );
      } else {
        await client.query(
          `DELETE FROM source_acl
            WHERE tenant_id = $1 AND principal_type = 'group' AND principal_id = $2`,
          [tenantId, from],
        );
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
