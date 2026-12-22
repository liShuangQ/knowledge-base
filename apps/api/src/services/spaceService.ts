/**
 * 空间（产品化 P0-2，ADR-0007）：租户下的第一级信息架构，权限可按空间批量继承。
 *
 * 语义：文档的有效规则 = 文档自己的规则 ∪ 所属空间的规则。PDP 不改——它仍是对一组规则
 * 求值的纯函数，deny 优先。合并后自然得到：任一级的 deny 都生效；空间 allow 让成员看到
 * 空间内全部文档（除非被 deny）；文档级规则只能做加法或减法，挑不掉空间级 deny。
 *
 * 本服务负责四件事，全部在服务端裁决：
 * - 空间生命周期：创建 / 改名改描述 / 删除（仅空空间；默认空间不可删、不可改名）
 * - 空间级授权：整体替换 space_acl，并在同一事务内对空间内每篇文档发 acl.replaced
 * - 文档移动空间
 * - 上传写权限：非管理员只能传到默认空间，或对其有空间级 allow 且无 deny 的空间
 *
 * 生效时机：PDP 每次判定都读有效规则视图，规则一落库立即正确。acl.replaced 只负责让
 * 检索索引的预过滤 token 异步收敛；收敛窗口内新增的 allow 搜不到（少暴露），
 * 撤销与新增 deny 由 PDP 立即拦截（不会多暴露）。
 *
 * 租户边界：所有查询都以 (tenant_id, space_id) 定位，租户取自调用方主体；
 * 不属于本租户的空间与不存在的空间同款 404，不泄露存在性。
 */
import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  decide,
  validateAclEntries,
  type AclEntryInput,
  type AclRule,
  type PgPolicyStore,
  type PrincipalContext,
} from "@kb/policy";
import { insertOutboxEvent } from "../lib/queue.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import { writeSecurityAuditHard } from "./securityAudit.js";
import { summarizeEntries } from "./aclService.js";

/** 每个租户的默认空间固定用这个 ID（迁移 021 回填 + 触发器保证存在） */
export const DEFAULT_SPACE_ID = "default";

const NAME_MAX = 64;
const DESCRIPTION_MAX = 500;

export class SpaceError extends Error {
  constructor(
    public readonly statusCode: 400 | 403 | 404 | 409,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = "SpaceError";
  }
}

export interface SpaceView {
  space_id: string;
  name: string;
  description: string | null;
  is_default: boolean;
  doc_count: number;
}

interface SpaceRow {
  space_id: string;
  name: string;
  description: string | null;
  is_default: boolean;
  doc_count: number;
}

const SPACE_SELECT = `
  SELECT s.space_id, s.name, s.description, s.is_default,
         (SELECT count(*)::int FROM source_document d
           WHERE d.tenant_id = s.tenant_id AND d.space_id = s.space_id) AS doc_count
    FROM space s`;

interface SpaceDeps {
  pool: Pool;
  store: PgPolicyStore;
  /** 空间规则变更时同步做租户级缓存失效（纵深防御；缓存键含 authz_generation 已保证不命中） */
  cache?: SecureQueryCache;
}

type Actor = { tenant_id: string; principal_id: string };

function validateName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > NAME_MAX) {
    throw new SpaceError(400, `空间名称长度须为 1–${NAME_MAX} 个字符`, "name");
  }
  return name;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505"
  );
}

/** 取本租户的一个空间；不存在或不属于本租户都返回 null */
async function findSpace(
  q: Pool | PoolClient,
  tenantId: string,
  spaceId: string,
  lock?: "FOR UPDATE" | "FOR SHARE",
): Promise<SpaceRow | null> {
  const { rows } = await q.query<SpaceRow>(
    `${SPACE_SELECT} WHERE s.tenant_id = $1 AND s.space_id = $2 ${lock ?? ""}`,
    [tenantId, spaceId],
  );
  return rows[0] ?? null;
}

async function requireSpace(
  q: Pool | PoolClient,
  tenantId: string,
  spaceId: string,
  lock?: "FOR UPDATE",
): Promise<SpaceRow> {
  const space = await findSpace(q, tenantId, spaceId, lock);
  if (!space) throw new SpaceError(404, "空间不存在");
  return space;
}

// ---------------------------------------------------------------------------
// 读
// ---------------------------------------------------------------------------

/** 调用方可见的空间：管理员看本租户全部；普通用户看默认空间 + 对其有空间级 allow 且无 deny 的空间 */
export async function listSpacesFor(
  pool: Pool,
  principal: PrincipalContext,
): Promise<SpaceView[]> {
  const tenantId = principal.tenant_id;
  const { rows } = await pool.query<SpaceRow>(
    `${SPACE_SELECT} WHERE s.tenant_id = $1
      ORDER BY s.is_default DESC, s.name`,
    [tenantId],
  );
  if (principal.roles.includes("kb-admin")) return rows;
  const visible: SpaceRow[] = [];
  for (const space of rows) {
    if (space.is_default) {
      visible.push(space);
      continue;
    }
    const rules = await listSpaceRules(pool, tenantId, space.space_id);
    const d = decide(
      principal,
      { tenant_id: tenantId, doc_id: `space:${space.space_id}` },
      { exists: true, tenant_active: true, rules },
    );
    if (d.decision === "allow") visible.push(space);
  }
  return visible;
}

export async function getSpace(
  pool: Pool,
  tenantId: string,
  spaceId: string,
): Promise<SpaceView> {
  return requireSpace(pool, tenantId, spaceId);
}

/** 空间级规则（只读 space_acl，不含文档级） */
export async function listSpaceRules(
  q: Pool | PoolClient,
  tenantId: string,
  spaceId: string,
): Promise<AclRule[]> {
  const { rows } = await q.query<AclRule>(
    `SELECT principal_type, principal_id, effect, security_domain
       FROM space_acl WHERE tenant_id = $1 AND space_id = $2
      ORDER BY principal_type, principal_id`,
    [tenantId, spaceId],
  );
  return rows;
}

/** 批量取空间级规则（授权矩阵一次画一页文档，按所属空间归并） */
export async function listSpaceRulesBatch(
  q: Pool | PoolClient,
  tenantId: string,
  spaceIds: string[],
): Promise<Map<string, AclRule[]>> {
  const result = new Map<string, AclRule[]>(spaceIds.map((id) => [id, []]));
  if (spaceIds.length === 0) return result;
  const { rows } = await q.query<AclRule & { space_id: string }>(
    `SELECT space_id, principal_type, principal_id, effect, security_domain
       FROM space_acl WHERE tenant_id = $1 AND space_id = ANY($2)
      ORDER BY space_id, principal_type, principal_id`,
    [tenantId, spaceIds],
  );
  for (const r of rows) result.get(r.space_id)?.push(r);
  return result;
}

/** 文档所属空间：列表 / 详情 / 检索结果带出空间维度时用 */
export interface DocumentSpace {
  space_id: string;
  space_name: string | null;
}

/**
 * 批量取文档所属空间。这里不做任何授权判断：调用方只能在文档本身已对调用方可见
 * （PDP 已放行）之后才调用——空间名不单独泄露（ADR-0007 §6）。
 */
export async function spacesOfDocuments(
  q: Pool | PoolClient,
  tenantId: string,
  docIds: string[],
): Promise<Map<string, DocumentSpace>> {
  const result = new Map<string, DocumentSpace>();
  const ids = [...new Set(docIds)];
  if (ids.length === 0) return result;
  const { rows } = await q.query<DocumentSpace & { doc_id: string }>(
    `SELECT d.doc_id, d.space_id, sp.name AS space_name
       FROM source_document d
       LEFT JOIN space sp ON sp.tenant_id = d.tenant_id AND sp.space_id = d.space_id
      WHERE d.tenant_id = $1 AND d.doc_id = ANY($2)`,
    [tenantId, ids],
  );
  for (const r of rows) {
    result.set(r.doc_id, { space_id: r.space_id, space_name: r.space_name });
  }
  return result;
}

// ---------------------------------------------------------------------------
// 空间生命周期
// ---------------------------------------------------------------------------

export async function createSpace(
  pool: Pool,
  actor: Actor,
  input: { name: string; description?: string | null },
  reqId: string,
): Promise<SpaceView> {
  const name = validateName(input.name);
  const description = (input.description ?? "").trim() || null;
  if (description && description.length > DESCRIPTION_MAX) {
    throw new SpaceError(
      400,
      `空间描述最多 ${DESCRIPTION_MAX} 个字符`,
      "description",
    );
  }
  const spaceId = `sp-${randomBytes(6).toString("hex")}`;
  try {
    const { rows } = await pool.query<SpaceRow>(
      `INSERT INTO space (tenant_id, space_id, name, description)
       VALUES ($1, $2, $3, $4)
       RETURNING space_id, name, description, is_default, 0::int AS doc_count`,
      [actor.tenant_id, spaceId, name, description],
    );
    const space = rows[0]!;
    await writeSecurityAuditHard(pool, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: "space.created",
      resource_type: "space",
      resource_id: space.space_id,
      decision: "changed",
      request_id: reqId,
    });
    return space;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new SpaceError(409, "同名空间已存在", "name");
    }
    throw err;
  }
}

export async function updateSpace(
  pool: Pool,
  actor: Actor,
  spaceId: string,
  patch: { name?: string; description?: string | null },
  reqId: string,
): Promise<SpaceView> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const space = await requireSpace(
      client,
      actor.tenant_id,
      spaceId,
      "FOR UPDATE",
    );
    const name =
      patch.name === undefined ? space.name : validateName(patch.name);
    if (space.is_default && name !== space.name) {
      throw new SpaceError(400, "默认空间不可改名", "name");
    }
    const description =
      patch.description === undefined
        ? space.description
        : (patch.description ?? "").trim() || null;
    if (description && description.length > DESCRIPTION_MAX) {
      throw new SpaceError(
        400,
        `空间描述最多 ${DESCRIPTION_MAX} 个字符`,
        "description",
      );
    }
    const { rows } = await client.query<SpaceRow>(
      `UPDATE space SET name = $3, description = $4, updated_at = now()
        WHERE tenant_id = $1 AND space_id = $2
        RETURNING space_id, name, description, is_default,
                  (SELECT count(*)::int FROM source_document d
                    WHERE d.tenant_id = space.tenant_id AND d.space_id = space.space_id) AS doc_count`,
      [actor.tenant_id, spaceId, name, description],
    );
    await client.query("COMMIT");
    await writeSecurityAuditHard(pool, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: "space.updated",
      resource_type: "space",
      resource_id: spaceId,
      decision: "changed",
      request_id: reqId,
    });
    return rows[0]!;
  } catch (err) {
    await client.query("ROLLBACK");
    if (isUniqueViolation(err)) {
      throw new SpaceError(409, "同名空间已存在", "name");
    }
    throw err;
  } finally {
    client.release();
  }
}

/** 删除空空间。默认空间不可删；空间内仍有文档时拒绝——规则随空间级联删除，不会留下孤儿规则 */
export async function deleteSpace(
  pool: Pool,
  actor: Actor,
  spaceId: string,
  reqId: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const space = await requireSpace(
      client,
      actor.tenant_id,
      spaceId,
      "FOR UPDATE",
    );
    if (space.is_default) {
      throw new SpaceError(400, "默认空间不可删除");
    }
    if (space.doc_count > 0) {
      throw new SpaceError(
        409,
        `空间内仍有 ${space.doc_count} 篇文档，请先全部移出后再删除`,
      );
    }
    await client.query(
      `DELETE FROM space WHERE tenant_id = $1 AND space_id = $2`,
      [actor.tenant_id, spaceId],
    );
    await client.query("COMMIT");
    await writeSecurityAuditHard(pool, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: "space.deleted",
      resource_type: "space",
      resource_id: spaceId,
      decision: "changed",
      request_id: reqId,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 空间级授权
// ---------------------------------------------------------------------------

/**
 * 整体替换空间的授权规则，并让继承它的文档异步重算索引 token。
 *
 * 同一事务内：锁空间行（同一空间的规则变更串行化）→ 先删后插 → 对空间内每篇文档写
 * acl.replaced。提交后提升租户授权代际并失效查询缓存。
 * PDP 立即按新规则裁决，不依赖事件是否被消费。
 */
export async function replaceSpaceAcl(
  deps: SpaceDeps,
  input: {
    spaceId: string;
    entries: AclEntryInput[];
    actorPrincipalId: string;
    tenantId: string;
    requestId: string;
  },
): Promise<{ count: number; affected_docs: number; bumped: number }> {
  const { tenantId, spaceId } = input;
  validateAclEntries(input.entries, tenantId);
  const client = await deps.pool.connect();
  let affectedDocs!: number;
  try {
    await client.query("BEGIN");
    await requireSpace(client, tenantId, spaceId, "FOR UPDATE");
    await client.query(
      `DELETE FROM space_acl WHERE tenant_id = $1 AND space_id = $2`,
      [tenantId, spaceId],
    );
    for (const e of input.entries) {
      await client.query(
        `INSERT INTO space_acl
           (tenant_id, space_id, principal_type, principal_id, effect, security_domain, acl_source)
         VALUES ($1, $2, $3, $4, $5, $6, 'local-admin-api')`,
        [
          tenantId,
          spaceId,
          e.principal_type,
          e.principal_id,
          e.effect,
          e.security_domain ?? null,
        ],
      );
    }
    const docs = await client.query<{ doc_id: string }>(
      `SELECT doc_id FROM source_document WHERE tenant_id = $1 AND space_id = $2`,
      [tenantId, spaceId],
    );
    affectedDocs = docs.rowCount ?? 0;
    for (const { doc_id } of docs.rows) {
      await insertOutboxEvent(client, {
        event_type: "acl.replaced",
        tenant_id: tenantId,
        aggregate_type: "source_document",
        aggregate_id: doc_id,
        payload: { doc_id, reason: "space_acl" },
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
  const bumped = await deps.store.bumpTenantAuthzGeneration(tenantId);
  deps.cache?.invalidateTenant(tenantId);
  await writeSecurityAuditHard(deps.pool, {
    tenant_id: tenantId,
    principal_id: input.actorPrincipalId,
    action: "space.acl.replaced",
    resource_type: "space",
    resource_id: spaceId,
    decision: "changed",
    // P0-4 地基：记空间规则「谁被授予/撤销」（docs=N 为受影响文档数，附在尾部）
    reason: `${summarizeEntries(input.entries)};docs=${affectedDocs}`.slice(
      0,
      200,
    ),
    request_id: input.requestId,
  });
  return {
    count: input.entries.length,
    affected_docs: affectedDocs,
    bumped,
  };
}

// ---------------------------------------------------------------------------
// 文档移动
// ---------------------------------------------------------------------------

/** 把一篇文档移到另一个空间。规则本身不变，变的是它继承哪一组空间规则，所以同样发 acl.replaced */
export async function moveDocumentToSpace(
  deps: SpaceDeps,
  input: {
    docId: string;
    spaceId: string;
    actorPrincipalId: string;
    tenantId: string;
    requestId: string;
  },
): Promise<{ doc_id: string; from_space_id: string; space_id: string }> {
  const { tenantId, docId, spaceId } = input;
  const client = await deps.pool.connect();
  let from!: string;
  try {
    await client.query("BEGIN");
    await requireSpace(client, tenantId, spaceId);
    const doc = await client.query<{ space_id: string }>(
      `SELECT space_id FROM source_document
        WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [tenantId, docId],
    );
    if (doc.rows.length === 0) throw new SpaceError(404, "文档不存在");
    from = doc.rows[0]!.space_id;
    if (from !== spaceId) {
      await client.query(
        `UPDATE source_document SET space_id = $3, updated_at = now()
          WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId, spaceId],
      );
      await insertOutboxEvent(client, {
        event_type: "acl.replaced",
        tenant_id: tenantId,
        aggregate_type: "source_document",
        aggregate_id: docId,
        payload: { doc_id: docId, reason: "document_moved" },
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
  if (from !== spaceId) {
    await deps.store.bumpTenantAuthzGeneration(tenantId);
    deps.cache?.invalidateTenant(tenantId);
    await writeSecurityAuditHard(deps.pool, {
      tenant_id: tenantId,
      principal_id: input.actorPrincipalId,
      action: "document.moved",
      resource_type: "document",
      resource_id: docId,
      decision: "changed",
      // 批次3：移动会改变继承规则，记 from→to（此前只记 to，无法回答「从哪来」）
      reason: `from=${from}->to=${spaceId}`,
      request_id: input.requestId,
    });
  }
  return { doc_id: docId, from_space_id: from, space_id: spaceId };
}

/** 一次最多移动多少篇（产品化 P0-3 批量操作） */
export const BATCH_MOVE_MAX = 200;

/**
 * 批量移动文档到另一个空间（产品化 P0-3）。全有或全无：在一个事务里锁住全部文档，
 * 任何一篇不存在于本租户就整体不移动——否则管理员以为「都移过去了」，实际漏了几篇。
 * 已经在目标空间的文档原地不动、不发事件；其余每篇一条 acl.replaced（与单篇移动同语义）。
 */
export async function moveDocumentsToSpace(
  deps: SpaceDeps,
  input: {
    docIds: string[];
    spaceId: string;
    actorPrincipalId: string;
    tenantId: string;
    requestId: string;
  },
): Promise<{ moved: string[]; unchanged: number }> {
  const { tenantId, spaceId } = input;
  const docIds = [...new Set(input.docIds)];
  if (docIds.length === 0) {
    throw new SpaceError(400, "doc_ids 不能为空");
  }
  if (docIds.length > BATCH_MOVE_MAX) {
    throw new SpaceError(400, `一次最多移动 ${BATCH_MOVE_MAX} 篇`);
  }
  const client = await deps.pool.connect();
  const moved: string[] = [];
  const movedDocs: { doc_id: string; from_space: string }[] = [];
  let unchanged = 0;
  try {
    await client.query("BEGIN");
    await requireSpace(client, tenantId, spaceId);
    // 按 doc_id 排序加锁，避免与并发批量移动互相等死锁
    const docs = await client.query<{ doc_id: string; space_id: string }>(
      `SELECT doc_id, space_id FROM source_document
        WHERE tenant_id = $1 AND doc_id = ANY($2::text[])
        ORDER BY doc_id
        FOR UPDATE`,
      [tenantId, docIds],
    );
    if (docs.rows.length !== docIds.length) {
      // 只说少了几篇，不回显是哪几篇之外的存在性之外的信息（管理员本就能看全量，这里只是保持一致）
      throw new SpaceError(
        400,
        `有 ${docIds.length - docs.rows.length} 篇文档不存在或不属于本租户，未移动任何文档`,
      );
    }
    for (const doc of docs.rows) {
      if (doc.space_id === spaceId) {
        unchanged += 1;
        continue;
      }
      await client.query(
        `UPDATE source_document SET space_id = $3, updated_at = now()
          WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, doc.doc_id, spaceId],
      );
      await insertOutboxEvent(client, {
        event_type: "acl.replaced",
        tenant_id: tenantId,
        aggregate_type: "source_document",
        aggregate_id: doc.doc_id,
        payload: { doc_id: doc.doc_id, reason: "document_moved" },
        priority: 2,
      });
      movedDocs.push({ doc_id: doc.doc_id, from_space: doc.space_id });
      moved.push(doc.doc_id);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  if (moved.length > 0) {
    await deps.store.bumpTenantAuthzGeneration(tenantId);
    deps.cache?.invalidateTenant(tenantId);
    // 逐篇留痕：审计的最小对象是一篇文档，批量操作不合并成一条；
    // from 从锁定行取（批次3：移动会改变继承规则，from→to 都要可追溯）
    for (const doc of movedDocs) {
      await writeSecurityAuditHard(deps.pool, {
        tenant_id: tenantId,
        principal_id: input.actorPrincipalId,
        action: "document.moved",
        resource_type: "document",
        resource_id: doc.doc_id,
        decision: "changed",
        reason: `from=${doc.from_space}->to=${spaceId}`,
        request_id: input.requestId,
      });
    }
  }
  return { moved, unchanged };
}

/**
 * 上传写权限（在上传事务内调用）：管理员可传到本租户任意空间；非管理员只能传到默认空间，
 * 或对其有空间级 allow 且无 deny 的空间。对空间行加共享锁，事务提交前空间不会被删除。
 */
export async function assertCanUploadToSpace(
  client: PoolClient,
  principal: PrincipalContext,
  spaceId: string,
): Promise<void> {
  const tenantId = principal.tenant_id;
  const space = await findSpace(client, tenantId, spaceId, "FOR SHARE");
  if (!space) throw new SpaceError(404, "空间不存在");
  if (principal.roles.includes("kb-admin") || space.is_default) return;
  const rules = await listSpaceRules(client, tenantId, spaceId);
  const d = decide(
    principal,
    { tenant_id: tenantId, doc_id: `space:${spaceId}`, action: "write" },
    { exists: true, tenant_active: true, rules },
  );
  if (d.decision !== "allow") {
    throw new SpaceError(403, "没有向该空间上传的权限");
  }
}
