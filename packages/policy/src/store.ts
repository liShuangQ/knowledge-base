/**
 * PgPolicyStore：ACL / 租户 / 测试资源 / 授权代际 的 PostgreSQL 存取层。
 * 只做存取与投影，不做策略判断——决策全部在 pdp.ts 的纯函数里。
 */
import type { Pool, PoolClient } from "pg";
import {
  ACL_EFFECTS,
  ACL_PRINCIPAL_TYPES,
  type AclEffect,
  type AclPrincipalType,
  type AclRule,
  type ResourceFacts,
} from "./pdp.js";
import type { PrincipalContext } from "./principal.js";
import { IdentityFenceError, isTokenBeforeFence } from "./principal.js";

export interface AclEntryInput {
  principal_type: AclPrincipalType;
  principal_id: string;
  effect: AclEffect;
  security_domain?: string | null;
}

export class AclValidationError extends Error {}

export class TenantUnavailableError extends Error {}

/** ACL 规则集的合法性校验。文档级（source_acl）与空间级（space_acl）共用同一套：
 *  主体类型、效果、非空主体 ID，tenant 级规则只能指回本租户（防止跨租户写租户级规则），
 *  且同一主体在一条规则集里只能出现一次——两张表的唯一约束都是
 *  (租户, 对象, 主体类型, 主体 ID)，一个主体对一篇文档 / 一个空间只能有一条规则。 */
export function validateAclEntries(
  entries: AclEntryInput[],
  tenantId: string,
): void {
  if (!Array.isArray(entries)) {
    throw new AclValidationError("acl entries 必须是数组");
  }
  const seen = new Set<string>();
  for (const e of entries) {
    if (!ACL_PRINCIPAL_TYPES.includes(e.principal_type)) {
      throw new AclValidationError(
        `非法 principal_type: ${String(e.principal_type)}`,
      );
    }
    if (!ACL_EFFECTS.includes(e.effect)) {
      throw new AclValidationError(`非法 effect: ${String(e.effect)}`);
    }
    if (typeof e.principal_id !== "string" || e.principal_id.length === 0) {
      throw new AclValidationError("principal_id 不能为空");
    }
    if (e.principal_type === "tenant" && e.principal_id !== tenantId) {
      // 租户级规则只允许指回本租户，防止跨租户写租户级规则
      throw new AclValidationError(
        "tenant 级规则的 principal_id 必须等于 tenant_id",
      );
    }
    // 不在这里回显 principal_id：它可能是一个不该让调用方确认其存在的标识
    const key = `${e.principal_type}\u0000${e.principal_id}`;
    if (seen.has(key)) {
      throw new AclValidationError(
        `同一主体（${e.principal_type}）在一条规则集里只能有一条规则`,
      );
    }
    seen.add(key);
  }
}

interface AclRow {
  doc_id: string;
  principal_type: AclPrincipalType;
  principal_id: string;
  effect: AclEffect;
  security_domain: string | null;
}

/** 租户或测试资源不存在/租户未启用时抛错，调用方据此 404/403（fail closed） */
export class PgPolicyStore {
  constructor(private readonly pool: Pool) {}

  /** 幂等创建/启用租户（测试与管理用） */
  async ensureTenant(tenantId: string, name: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO tenant (tenant_id, name) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET name = EXCLUDED.name, status = 'active', updated_at = now()`,
      [tenantId, name],
    );
  }

  /** 幂等创建测试文档资源（不实现上传；source_type 固定 test_resource） */
  async ensureResource(
    tenantId: string,
    docId: string,
    securityDomain: string | null,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO source_document (tenant_id, doc_id, source_type, domain)
       VALUES ($1, $2, 'test_resource', $3)
       ON CONFLICT (tenant_id, doc_id) DO UPDATE SET domain = EXCLUDED.domain, updated_at = now()`,
      [tenantId, docId, securityDomain],
    );
  }

  /**
   * 整体替换一个资源的 ACL 规则集（同一事务内先删后插，避免半更新）。
   * 传入 tx 时由调用方管理事务（与 acl.replaced outbox 事件同事务提交，ADR-0007 §8）。
   */
  async replaceAcl(
    tenantId: string,
    docId: string,
    entries: AclEntryInput[],
    tx?: PoolClient,
  ): Promise<void> {
    if (tx) {
      await this.replaceAclIn(tx, tenantId, docId, entries);
      return;
    }
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.replaceAclIn(client, tenantId, docId, entries);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private async replaceAclIn(
    client: PoolClient,
    tenantId: string,
    docId: string,
    entries: AclEntryInput[],
  ): Promise<void> {
    validateAclEntries(entries, tenantId);
    const exists = await client.query(
      `SELECT 1 FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
      [tenantId, docId],
    );
    if (exists.rowCount === 0) {
      throw new AclValidationError(`资源不存在: ${tenantId}/${docId}`);
    }
    await client.query(
      `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
      [tenantId, docId],
    );
    for (const e of entries) {
      await client.query(
        `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, security_domain, acl_source)
         VALUES ($1, $2, $3, $4, $5, $6, 'local-admin-api')`,
        [
          tenantId,
          docId,
          e.principal_type,
          e.principal_id,
          e.effect,
          e.security_domain ?? null,
        ],
      );
    }
  }

  /**
   * 某篇文档的有效规则：文档自己的规则 ∪ 所属空间的规则（视图 source_acl_effective，
   * ADR-0007）。所有授权判定都从这里取规则；只读 source_acl 会漏掉空间级继承，
   * 空间级 deny 也就挡不住。规则来自哪一级由视图的 scope 区分，这里不返回。
   */
  async listAcl(tenantId: string, docId: string): Promise<AclRule[]> {
    const { rows } = await this.pool.query<AclRow>(
      `SELECT principal_type, principal_id, effect, security_domain
       FROM source_acl_effective WHERE tenant_id = $1 AND doc_id = $2
       ORDER BY principal_type, principal_id`,
      [tenantId, docId],
    );
    return rows.map((r) => ({
      principal_type: r.principal_type,
      principal_id: r.principal_id,
      effect: r.effect,
      security_domain: r.security_domain,
    }));
  }

  /** 单资源事实（供 decide 使用）：租户启用、资源存在、适用规则全集 */
  async resourceFacts(tenantId: string, docId: string): Promise<ResourceFacts> {
    const doc = await this.pool.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM source_document d JOIN tenant t ON t.tenant_id = d.tenant_id
         WHERE d.tenant_id = $1 AND d.doc_id = $2 AND t.status = 'active'
       ) AS ok`,
      [tenantId, docId],
    );
    const ok = doc.rows[0]?.ok === true;
    if (!ok) {
      // 区分"租户未启用"与"资源不存在"不向外部暴露；PDP 统一 fail closed
      const tenant = await this.pool.query<{ status: string }>(
        `SELECT status FROM tenant WHERE tenant_id = $1`,
        [tenantId],
      );
      const tenantActive = tenant.rows[0]?.status === "active";
      return { exists: false, tenant_active: tenantActive, rules: [] };
    }
    return {
      exists: true,
      tenant_active: true,
      rules: await this.listAcl(tenantId, docId),
    };
  }

  /** 批量事实：一次查询取全部规则与存在性（批量授权接口的数据底座） */
  async resourceFactsBatch(
    tenantId: string,
    docIds: string[],
  ): Promise<Map<string, ResourceFacts>> {
    const result = new Map<string, ResourceFacts>();
    if (docIds.length === 0) return result;
    const tenants = await this.pool.query<{ status: string }>(
      `SELECT status FROM tenant WHERE tenant_id = $1`,
      [tenantId],
    );
    const tenantActive = tenants.rows[0]?.status === "active";
    const docs = await this.pool.query<{ doc_id: string }>(
      `SELECT doc_id FROM source_document WHERE tenant_id = $1 AND doc_id = ANY($2)`,
      [tenantId, docIds],
    );
    const existing = new Set(docs.rows.map((r) => r.doc_id));
    const rules = await this.pool.query<AclRow>(
      `SELECT doc_id, principal_type, principal_id, effect, security_domain
       FROM source_acl_effective WHERE tenant_id = $1 AND doc_id = ANY($2)`,
      [tenantId, docIds],
    );
    for (const docId of docIds) {
      result.set(docId, {
        exists: existing.has(docId),
        tenant_active: tenantActive,
        rules: [],
      });
    }
    for (const r of rules.rows) {
      result.get(r.doc_id)?.rules.push({
        principal_type: r.principal_type,
        principal_id: r.principal_id,
        effect: r.effect,
        security_domain: r.security_domain,
      });
    }
    return result;
  }

  /**
   * 解析完整 PrincipalContext：校验租户存在且启用，检查身份变更栅栏（ADR-0006 §4），
   * 落档最近一次组关系，读取服务端 authz_generation（无记录时为基线 1）。
   * 租户不可用即抛错；token 签发早于栅栏抛 IdentityFenceError。
   */
  async resolvePrincipal(
    base: Omit<PrincipalContext, "authz_generation">,
    auth: { token_issued_at?: number } = {},
  ): Promise<PrincipalContext> {
    const state = await this.pool.query<{
      status: string;
      token_not_before: string | number | null;
    }>(
      `SELECT t.status, p.token_not_before
         FROM tenant t
         LEFT JOIN principal_authz_state p
           ON p.tenant_id = t.tenant_id AND p.principal_id = $2
        WHERE t.tenant_id = $1`,
      [base.tenant_id, base.principal_id],
    );
    const status = state.rows[0]?.status;
    if (status !== "active") {
      throw new TenantUnavailableError(`租户不可用: ${base.tenant_id}`);
    }
    // 栅栏检查先于组关系落档：被栅栏拒绝的 token 不算一次成功认证，
    // 不能用它携带的（已过期的）组关系覆盖 principal_authz_state.group_ids
    const fence = state.rows[0]?.token_not_before;
    if (
      isTokenBeforeFence(
        auth.token_issued_at,
        fence === null || fence === undefined ? null : Number(fence),
      )
    ) {
      throw new IdentityFenceError("access token 早于身份变更栅栏");
    }
    const gen = await this.pool.query<{ authz_generation: string }>(
      `INSERT INTO principal_authz_state (tenant_id, principal_id, group_ids)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, principal_id)
       DO UPDATE SET group_ids = EXCLUDED.group_ids, last_seen_at = now()
       RETURNING authz_generation`,
      [base.tenant_id, base.principal_id, base.group_ids],
    );
    return {
      ...base,
      authz_generation: Number(gen.rows[0]?.authz_generation ?? 1),
    };
  }

  /**
   * 身份变更栅栏（ADR-0006 §4）：记录 notBefore（epoch 秒，Keycloak 签发时钟）。
   * 只升不降——并发变更不会互相削弱；不动 authz_generation，代际提升另由
   * bumpAuthzGeneration 完成。主体从未认证过时建行。
   */
  async setIdentityFence(input: {
    tenant_id: string;
    principal_id: string;
    token_not_before: number;
  }): Promise<void> {
    if (
      !Number.isInteger(input.token_not_before) ||
      input.token_not_before <= 0
    ) {
      throw new Error("token_not_before 必须是正整数（epoch 秒）");
    }
    await this.pool.query(
      `INSERT INTO principal_authz_state (tenant_id, principal_id, group_ids, token_not_before)
       VALUES ($1, $2, '{}', $3)
       ON CONFLICT (tenant_id, principal_id)
       DO UPDATE SET token_not_before = GREATEST(
         COALESCE(principal_authz_state.token_not_before, 0),
         EXCLUDED.token_not_before)`,
      [input.tenant_id, input.principal_id, input.token_not_before],
    );
  }

  /**
   * 提升授权代际：按 principal 列表或按组（组内成员变化后使其缓存全部失效）。
   * 返回受影响的 principal 数量。按组提升依赖最近一次认证落档的组成员关系。
   */
  async bumpAuthzGeneration(input: {
    tenant_id: string;
    principal_ids?: string[];
    group_id?: string;
  }): Promise<number> {
    if (input.group_id !== undefined) {
      const r = await this.pool.query(
        `UPDATE principal_authz_state
         SET authz_generation = authz_generation + 1, last_seen_at = now()
         WHERE tenant_id = $1 AND group_ids @> ARRAY[$2]::text[]`,
        [input.tenant_id, input.group_id],
      );
      return r.rowCount ?? 0;
    }
    const ids = input.principal_ids ?? [];
    if (ids.length === 0) return 0;
    const r = await this.pool.query(
      `UPDATE principal_authz_state
       SET authz_generation = authz_generation + 1, last_seen_at = now()
       WHERE tenant_id = $1 AND principal_id = ANY($2)`,
      [input.tenant_id, ids],
    );
    return r.rowCount ?? 0;
  }

  /** 租户级代际提升：ACL/治理策略变化后使该租户全部主体缓存失效（Step 3） */
  async bumpTenantAuthzGeneration(tenantId: string): Promise<number> {
    const r = await this.pool.query(
      `UPDATE principal_authz_state
       SET authz_generation = authz_generation + 1, last_seen_at = now()
       WHERE tenant_id = $1`,
      [tenantId],
    );
    return r.rowCount ?? 0;
  }
}
