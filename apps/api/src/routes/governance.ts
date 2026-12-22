/**
 * 治理 API（ADR-0004 Step 3 完整版，全部 kb-admin；Step 8 加固）：
 * 业务域/权威级别/生效时间、ACL 规则集（变更后提升租户授权代际）、
 * 租户配额管理、任务队列运维（列表/死信回放）、outbox 只读视图。
 * Step 8 新增：授权变更类操作落 security_audit_log（追加-only 审计）、
 * 同步失效安全查询缓存（纵深防御；缓存键含 authz_generation 已保证不命中）、
 * GET /admin/security-audit 审计查询。
 * 普通用户不可自行提权：requireAdmin 在代码层执行，拒绝不解释细节。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import {
  AclValidationError,
  type AclEntryInput,
  type PgPolicyStore,
} from "@kb/policy";
import type { JobStatus } from "@kb/contracts";
import { JOB_STATUSES } from "@kb/contracts";
import { assertOwnTenant, AuthError } from "../plugins/auth.js";
import {
  MetadataValidationError,
  applyMetaPatch,
  normalizeMetaPatch,
  normalizeTags,
} from "../services/documentMetadata.js";
import {
  AUTHORITY_LEVELS,
  decideQualityReview,
  getQuota,
  GovernanceValidationError,
  listQualityReviewItems,
  listTenantsForPlatform,
  setQuota,
  setTenantStatus,
  updateGovernance,
  type QualityReviewStatus,
} from "../services/governanceService.js";
import {
  listJobs,
  listOutbox,
  requeueDeadJob,
  enqueueJob,
} from "../lib/queue.js";
import {
  deleteDocument,
  GovernanceIndexError,
  retireVersion,
  type IndexServiceDeps,
} from "../services/indexService.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import { commitAclChange, lookupDocumentAcl } from "../services/aclService.js";
import {
  writeSecurityAudit,
  writeSecurityAuditHard,
} from "../services/securityAudit.js";

export interface GovernanceRoutesOptions {
  store: PgPolicyStore;
  pool: Pool;
  /** Step 5 索引治理（删除/撤版触达可见性栅栏与 tombstone） */
  indexDeps?: IndexServiceDeps;
  /** Step 8：授权变更时同步做租户级缓存失效（纵深防御） */
  cache?: SecureQueryCache;
}

const docIdPattern = /^[a-z0-9][a-z0-9:._-]{2,254}$/i;

const aclEntrySchema = {
  type: "object",
  required: ["principal_type", "principal_id", "effect"],
  properties: {
    principal_type: { type: "string", enum: ["user", "group", "tenant"] },
    principal_id: { type: "string", minLength: 1, maxLength: 255 },
    effect: { type: "string", enum: ["allow", "deny"] },
    security_domain: { type: ["string", "null"], maxLength: 255 },
  },
  additionalProperties: false,
} as const;

export const governanceRoutes: FastifyPluginAsync<
  GovernanceRoutesOptions
> = async (app, opts) => {
  const { store, pool } = opts;
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };
  /** 授权面变更后的统一收尾：审计落库 + 租户级缓存失效。
   *  批次3 起用硬模式：权限变更（删除/撤版/ACL/治理字段）的审计写失败即抛错
   *  （调用方 5xx）——「成功响应 = 审计已落」对失败路径成立，规则生效而审计
   *  缺失且无人知晓的状态不再可能。观测类事件（access.denied）仍用软模式。 */
  const afterAuthzChange = async (
    principal: { tenant_id: string; principal_id: string },
    entry: Omit<
      Parameters<typeof writeSecurityAuditHard>[1],
      "tenant_id" | "principal_id" | "request_id"
    >,
    reqId: string,
  ): Promise<void> => {
    await writeSecurityAuditHard(pool, {
      ...entry,
      tenant_id: principal.tenant_id,
      principal_id: principal.principal_id,
      request_id: reqId,
    });
    opts.cache?.invalidateTenant(principal.tenant_id);
  };

  app.patch<{
    Params: { docId: string };
    Body: {
      domain?: string | null;
      authority_level?: string;
      version_id?: string;
      effective_from?: string | null;
      effective_to?: string | null;
    };
  }>(
    "/documents/:docId/governance",
    {
      ...guard,
      schema: {
        description:
          "设置文档治理字段：业务域 / 权威级别 / 生效时间窗（作用于指定或最新版本）",
        params: {
          type: "object",
          required: ["docId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
          },
        },
        body: {
          type: "object",
          properties: {
            domain: { type: ["string", "null"], maxLength: 255 },
            authority_level: { type: "string", enum: [...AUTHORITY_LEVELS] },
            version_id: { type: "string", maxLength: 255 },
            effective_from: { type: ["string", "null"] },
            effective_to: { type: ["string", "null"] },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      try {
        await updateGovernance(pool, principal.tenant_id, req.params.docId, {
          domain: req.body.domain,
          authority_level: req.body.authority_level as
            (typeof AUTHORITY_LEVELS)[number] | undefined,
          version_id: req.body.version_id,
          // R9：区分三态——undefined（未提供，不动）/ null（清空）/ 合法
          // ISO 字符串（设置）。此前 ?? undefined 把 null 吞回「未提供」，
          // 已设的生效窗口无法清空
          effective_from: req.body.effective_from,
          effective_to: req.body.effective_to,
        });
      } catch (err) {
        if (err instanceof GovernanceValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
      await store.bumpTenantAuthzGeneration(principal.tenant_id);
      await afterAuthzChange(
        principal,
        {
          action: "governance.updated",
          resource_id: req.params.docId,
          decision: "changed",
          reason: "governance fields updated (authz-relevant)",
        },
        req.id,
      );
      return { ok: true, request_id: req.id };
    },
  );

  app.put<{
    Params: { docId: string };
    Body: { entries: AclEntryInput[] };
  }>(
    "/documents/:docId/acl",
    {
      ...guard,
      schema: {
        description:
          "整体替换文档 ACL 规则集（deny 优先由 PDP 保证），并提升租户授权代际",
        params: {
          type: "object",
          required: ["docId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
          },
        },
        body: {
          type: "object",
          required: ["entries"],
          properties: {
            entries: { type: "array", maxItems: 200, items: aclEntrySchema },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      try {
        // 统一写入路径（aclService）：规则与 acl.replaced 事件同事务提交，之后提升
        // 租户代际使查询缓存失效。Step 5 起索引 token 由事件异步重算；
        // 查询期 PDP 终审兜底，索引 token 只是候选预过滤
        const result = await commitAclChange(
          { pool, store, cache: opts.cache },
          {
            tenant_id: principal.tenant_id,
            actor_principal_id: principal.principal_id,
            changes: [{ doc_id: req.params.docId, entries: req.body.entries }],
            request_id: req.id,
          },
        );
        return {
          count: result.count,
          bumped: result.bumped,
          request_id: req.id,
        };
      } catch (err) {
        if (err instanceof AclValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

  // ---- 产品化 P0-1/P0-2：授权矩阵的批量读写（kb-admin；租户取自主体） ----

  app.post<{ Body: { doc_ids: string[] } }>(
    "/admin/acl/lookup",
    {
      ...guard,
      schema: {
        description:
          "批量读取文档的授权规则（授权矩阵用），按层级分开：own 是文档自己的规则（可在这里改），" +
          "inherited 是所属空间的空间级规则（只能到空间上去改）。不存在的文档返回 exists=false，不区分原因",
        body: {
          type: "object",
          required: ["doc_ids"],
          properties: {
            doc_ids: {
              type: "array",
              minItems: 1,
              maxItems: 200,
              items: { type: "string", minLength: 3, maxLength: 255 },
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const docIds = [...new Set(req.body.doc_ids)];
      const items = await lookupDocumentAcl(pool, principal.tenant_id, docIds);
      return { items, request_id: req.id };
    },
  );

  app.post<{
    Body: { changes: Array<{ doc_id: string; entries: AclEntryInput[] }> };
  }>(
    "/admin/acl/batch",
    {
      ...guard,
      schema: {
        description:
          "批量整体替换多篇文档的 ACL（全部成功或全部不变）；一次提升租户授权代际，逐文档落审计",
        body: {
          type: "object",
          required: ["changes"],
          properties: {
            changes: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: {
                type: "object",
                required: ["doc_id", "entries"],
                properties: {
                  doc_id: { type: "string", pattern: docIdPattern.source },
                  entries: {
                    type: "array",
                    maxItems: 200,
                    items: aclEntrySchema,
                  },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const seen = new Set<string>();
      for (const change of req.body.changes) {
        if (seen.has(change.doc_id)) {
          return reply.status(400).send({
            error: {
              code: "invalid_request",
              message: "changes 中 doc_id 重复",
              request_id: req.id,
            },
          });
        }
        seen.add(change.doc_id);
      }
      try {
        const result = await commitAclChange(
          { pool, store, cache: opts.cache },
          {
            tenant_id: principal.tenant_id,
            actor_principal_id: principal.principal_id,
            changes: req.body.changes,
            request_id: req.id,
          },
        );
        return {
          applied: result.count,
          bumped: result.bumped,
          request_id: req.id,
        };
      } catch (err) {
        if (err instanceof AclValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { tenantId: string } }>(
    "/admin/quotas/:tenantId",
    {
      ...guard,
      schema: {
        description: "查看租户配额与当前用量",
      },
    },
    async (req, reply) => {
      assertOwnTenant(req, req.params.tenantId);
      const info = await getQuota(pool, req.params.tenantId);
      if (!info) {
        reply.code(404);
        return {
          error: {
            code: "not_found",
            message: "租户不存在",
            request_id: req.id,
          },
        };
      }
      return { ...info, request_id: req.id };
    },
  );

  app.put<{
    Params: { tenantId: string };
    Body: {
      quota_total_bytes?: number;
      quota_max_files?: number;
      recycle_retention_days?: number;
    };
  }>(
    "/admin/quotas/:tenantId",
    {
      ...guard,
      schema: {
        description:
          "调整租户配额与回收站保留期（保留期只用于回收站展示与提示；到期清除第一版未实现）",
        body: {
          type: "object",
          properties: {
            quota_total_bytes: { type: "integer", minimum: 1 },
            quota_max_files: { type: "integer", minimum: 1 },
            recycle_retention_days: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.params.tenantId);
      try {
        const info = await setQuota(pool, req.params.tenantId, req.body);
        return { ...info, request_id: req.id };
      } catch (err) {
        if (err instanceof GovernanceValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

  app.get<{
    Querystring: { status?: string; limit?: number };
  }>(
    "/admin/jobs",
    {
      ...guard,
      schema: {
        description: "任务队列视图（按状态过滤；租户固定取自主体，不跨租户）",
        querystring: {
          type: "object",
          properties: {
            status: { type: "string", enum: [...JOB_STATUSES] },
            limit: { type: "integer", minimum: 1, maximum: 500 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      // H1 加固：租户强制取自主体——此前省略 tenant_id 会返回全部租户任务（含 last_error）
      const jobs = await listJobs(pool, {
        status: req.query.status as JobStatus | undefined,
        tenant_id: principal.tenant_id,
        limit: req.query.limit,
      });
      return {
        items: jobs.map((j) => ({
          id: j.id,
          tenant_id: j.tenant_id,
          job_type: j.job_type,
          idempotency_key: j.idempotency_key,
          status: j.status,
          priority: j.priority,
          attempts: j.attempts,
          max_attempts: j.max_attempts,
          next_attempt_at: new Date(j.next_attempt_at).toISOString(),
          last_error: j.last_error,
        })),
        request_id: req.id,
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/admin/jobs/:id/retry",
    {
      ...guard,
      schema: {
        description: "死信任务回放（dead → pending，attempts 清零）",
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        throw new AuthError(400, "invalid_request", "任务 id 非法");
      }
      // H1 加固：限定本租户死信——此前任意 kb-admin 可回放其他租户的任务
      const ok = await requeueDeadJob(pool, id, principal.tenant_id);
      if (!ok) {
        reply.code(404);
        return {
          error: {
            code: "not_found",
            message: "死信任务不存在",
            request_id: req.id,
          },
        };
      }
      return { id, status: "pending", request_id: req.id };
    },
  );

  app.get<{ Querystring: { unprocessed?: boolean; limit?: number } }>(
    "/admin/outbox",
    {
      ...guard,
      schema: {
        description: "outbox 事件视图（默认全部；unprocessed=true 只看待分发）",
        querystring: {
          type: "object",
          properties: {
            unprocessed: { type: "boolean" },
            limit: { type: "integer", minimum: 1, maximum: 500 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      // H1 加固：outbox 视图限本租户——事件 payload 不跨租户暴露
      const items = await listOutbox(pool, {
        tenantId: principal.tenant_id,
        unprocessedOnly: req.query.unprocessed === true,
        limit: req.query.limit,
      });
      return {
        items: items.map((e) => ({
          ...e,
          processed_at: e.processed_at ? e.processed_at.toISOString() : null,
        })),
        request_id: req.id,
      };
    },
  );

  // ---- Step 4：质量复核队列（kb-admin） ----

  app.get<{
    Querystring: { status?: QualityReviewStatus; limit?: number };
  }>(
    "/admin/quality-review",
    {
      ...guard,
      schema: {
        description:
          "质量复核队列（默认 pending）：低置信度/关键对象待人工复核的版本",
        querystring: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["pending", "approved", "rejected"],
            },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const items = await listQualityReviewItems(pool, principal.tenant_id, {
        status: req.query.status,
        limit: req.query.limit,
      });
      return { items, request_id: req.id };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { decision: "approve" | "reject"; note?: string };
  }>(
    "/admin/quality-review/:id/decision",
    {
      ...guard,
      schema: {
        description:
          "复核裁决：approve → quality_checked（放行索引）；reject → failed（fail closed）",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", pattern: "^[0-9]+$" } },
        },
        body: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["approve", "reject"] },
            note: { type: "string", maxLength: 1000 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const item = await decideQualityReview(pool, {
        tenantId: principal.tenant_id,
        itemId: Number(req.params.id),
        decision: req.body.decision,
        note: req.body.note,
        decidedBy: principal.principal_id,
        requestId: req.id,
      });
      return { item, request_id: req.id };
    },
  );

  // ---- Step 5：删除 / 撤版 / 索引重建（全部 kb-admin；先栅栏后物理清理） ----

  const requireIndexDeps = (): IndexServiceDeps => {
    if (!opts.indexDeps) {
      throw new Error("索引服务未装配（indexDeps 缺失）");
    }
    return opts.indexDeps;
  };

  app.delete<{ Params: { docId: string }; Body?: { reason?: string } }>(
    "/documents/:docId",
    {
      ...guard,
      schema: {
        description:
          "删除文档：同事务竖阻断栅栏（manifest.blocked + fencing_token++）并落 tombstone，" +
          "版本 published→blocked→tombstoned；OpenSearch 物理清理异步执行；" +
          "迟到发布/激活任务被栅栏拒绝，不得复活旧内容",
        params: {
          type: "object",
          required: ["docId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
          },
        },
        body: {
          type: "object",
          properties: { reason: { type: "string", maxLength: 200 } },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const result = await deleteDocument(requireIndexDeps(), {
        tenantId: principal.tenant_id,
        docId: req.params.docId,
        reason: req.body?.reason ?? "admin delete",
        actor: principal.principal_id,
      });
      await store.bumpTenantAuthzGeneration(principal.tenant_id);
      await afterAuthzChange(
        principal,
        {
          action: "document.deleted",
          resource_id: req.params.docId,
          decision: "changed",
          reason: (req.body?.reason ?? "admin delete").slice(0, 200),
        },
        req.id,
      );
      return { ...result, request_id: req.id };
    },
  );

  // 标签与自定义元数据（产品化 P0-3）：仅 kb-admin；只记条数的审计。
  // tags 传了就整体替换；meta 是补丁（键 → 字符串，null 表示删除这个键）。都不传则 400
  app.patch<{
    Params: { docId: string };
    Body: { tags?: string[]; meta?: Record<string, string | null> };
  }>(
    "/documents/:docId/metadata",
    {
      ...guard,
      schema: {
        description:
          "设置文档的标签与自定义元数据（kb-admin）。tags 整体替换（最多 20 个，每个 1–32 个字符）；" +
          "meta 是补丁：键为字母数字下划线点连字符（≤64），值为字符串（≤256），null 表示删除该键，合并后最多 20 对。" +
          "标签与元数据不参与授权裁决。审计只记条数",
        params: {
          type: "object",
          required: ["docId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
          },
        },
        body: {
          type: "object",
          minProperties: 1,
          properties: {
            tags: {
              type: "array",
              maxItems: 20,
              items: { type: "string", maxLength: 32 },
            },
            meta: {
              type: "object",
              maxProperties: 20,
              additionalProperties: {
                type: ["string", "null"],
                maxLength: 256,
              },
            },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["doc_id", "tags", "meta"],
            properties: {
              doc_id: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
              meta: {
                type: "object",
                additionalProperties: { type: "string" },
              },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const { tenant_id: tenantId } = principal;
      const { docId } = req.params;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // 校验先于任何读写：不合法的请求在事务里直接回滚，什么都不会改。
        // 放在 try 里面是为了让校验错误走下面的 400 映射（在 try 外面抛会变成 500）
        const tags =
          req.body.tags === undefined ? null : normalizeTags(req.body.tags);
        const metaPatch =
          req.body.meta === undefined
            ? null
            : normalizeMetaPatch(req.body.meta);
        const doc = await client.query<{
          meta: Record<string, string>;
          tags: string[];
        }>(
          `SELECT meta, tags FROM source_document
            WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
          [tenantId, docId],
        );
        if (doc.rows.length === 0) {
          throw new GovernanceValidationError(`文档不存在: ${docId}`);
        }
        const current = doc.rows[0]!.meta ?? {};
        // 元数据是补丁；合并后超出「每篇最多 N 对」在这里判（要看到数据库里已有的）
        const meta = metaPatch ? applyMetaPatch(current, metaPatch) : current;
        const nextTags = tags ?? doc.rows[0]!.tags ?? [];
        await client.query(
          `UPDATE source_document
              SET tags = $3::text[], meta = $4::jsonb, updated_at = now()
            WHERE tenant_id = $1 AND doc_id = $2`,
          [tenantId, docId, nextTags, JSON.stringify(meta)],
        );
        await client.query("COMMIT");
        // 只记条数：标签与元数据的值是业务内容，不进审计
        await writeSecurityAudit(pool, {
          tenant_id: tenantId,
          principal_id: principal.principal_id,
          action: "document.metadata.updated",
          resource_type: "document",
          resource_id: docId,
          decision: "changed",
          reason: `tags=${nextTags.length};meta=${Object.keys(meta).length}`,
          request_id: req.id,
        });
        return {
          doc_id: docId,
          tags: nextTags,
          meta,
          request_id: req.id,
        };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        if (err instanceof MetadataValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        if (err instanceof GovernanceValidationError) {
          throw new AuthError(404, "not_found", err.message);
        }
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // 批量删除（产品化 P0-3）：逐篇走上面同一条删除闭环，不合并事务。
  // 删除闭环本身是「栅栏 + 墓碑 + 版本终态化」的安全操作，每篇各自成立、各自审计；
  // 一篇失败不影响其余篇，结果里逐篇如实返回，让管理员知道还有哪几篇要重试
  app.post<{ Body: { doc_ids: string[]; reason?: string } }>(
    "/admin/documents/delete",
    {
      ...guard,
      schema: {
        description:
          "批量删除文档（kb-admin）：每篇走与单篇删除相同的闭环（阻断栅栏 + 墓碑 + 版本终态化），" +
          "逐篇记审计。一篇失败不影响其余篇；响应逐篇返回成功与失败",
        body: {
          type: "object",
          required: ["doc_ids"],
          properties: {
            doc_ids: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: { type: "string", minLength: 3, maxLength: 255 },
            },
            reason: { type: "string", maxLength: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const reason = req.body.reason?.trim() || "admin batch delete";
      const deleted: string[] = [];
      const failed: { doc_id: string; message: string }[] = [];
      for (const docId of [...new Set(req.body.doc_ids)]) {
        try {
          await deleteDocument(requireIndexDeps(), {
            tenantId: principal.tenant_id,
            docId,
            reason,
            actor: principal.principal_id,
          });
        } catch (err) {
          failed.push({
            doc_id: docId,
            message:
              err instanceof GovernanceIndexError ? err.message : "删除失败",
          });
          continue;
        }
        deleted.push(docId);
        await afterAuthzChange(
          principal,
          {
            action: "document.deleted",
            resource_id: docId,
            decision: "changed",
            reason: reason.slice(0, 200),
          },
          req.id,
        );
      }
      if (deleted.length > 0) {
        await store.bumpTenantAuthzGeneration(principal.tenant_id);
      }
      return { deleted, failed, request_id: req.id };
    },
  );

  app.post<{
    Params: { docId: string; versionId: string };
    Body?: { reason?: string };
  }>(
    "/documents/:docId/versions/:versionId/retire",
    {
      ...guard,
      schema: {
        description:
          "撤版：当前版本退出查询。存在 fallback 则 current 回退（旧版恢复可见），" +
          "否则 manifest 阻断；该版本 chunk 由 tombstone 异步清理",
        params: {
          type: "object",
          required: ["docId", "versionId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
            versionId: { type: "string", maxLength: 255 },
          },
        },
        body: {
          type: "object",
          properties: { reason: { type: "string", maxLength: 200 } },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      try {
        const result = await retireVersion(requireIndexDeps(), {
          tenantId: principal.tenant_id,
          docId: req.params.docId,
          versionId: req.params.versionId,
          reason: req.body?.reason ?? "admin retire",
          actor: principal.principal_id,
        });
        await store.bumpTenantAuthzGeneration(principal.tenant_id);
        await afterAuthzChange(
          principal,
          {
            action: "version.retired",
            resource_id: `${req.params.docId}#${req.params.versionId}`,
            decision: "changed",
            reason: (req.body?.reason ?? "admin retire").slice(0, 200),
          },
          req.id,
        );
        return { ...result, request_id: req.id };
      } catch (err) {
        if (err instanceof GovernanceIndexError) {
          throw new AuthError(409, "conflict", err.message);
        }
        throw err;
      }
    },
  );

  app.post<{
    Params: { docId: string; versionId: string };
  }>(
    "/documents/:docId/versions/:versionId/reindex",
    {
      ...guard,
      schema: {
        description:
          "手动重排索引（kb-admin）：ACL 补齐后重放被拒版本、或修复漂移；" +
          "时间戳幂等键允许重复触发",
        params: {
          type: "object",
          required: ["docId", "versionId"],
          properties: {
            docId: { type: "string", pattern: docIdPattern.source },
            versionId: { type: "string", maxLength: 255 },
          },
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      requireIndexDeps();
      const { job } = await enqueueJob(pool, {
        tenant_id: principal.tenant_id,
        job_type: "index_version",
        idempotency_key: `index:${req.params.docId}/${req.params.versionId}:${Date.now()}`,
        priority: 3,
        payload: {
          tenant_id: principal.tenant_id,
          doc_id: req.params.docId,
          version_id: req.params.versionId,
        },
      });
      return { job_id: job.id, request_id: req.id };
    },
  );

  app.get(
    "/admin/platform/tenants",
    {
      // P1-13：租户列表是全局数据（ADR-0009）——租户级 kb-admin 不得看到其它租户
      preHandler: [app.authenticate, app.requirePlatform],
      schema: {
        description:
          "租户列表与用量汇总（平台级 kb-platform；ADR-0009 全局数据）",
      },
    },
    async (req) => {
      const items = await listTenantsForPlatform(pool);
      return { items, request_id: req.id };
    },
  );

  app.put<{
    Params: { tenantId: string };
    Body: { status: "active" | "disabled" };
  }>(
    "/admin/platform/tenants/:tenantId/status",
    {
      preHandler: [app.authenticate, app.requirePlatform],
      schema: {
        description:
          "租户禁用/启用（平台级 kb-platform）。禁用后该租户全部认证即刻 403" +
          "（resolvePrincipal 既有检查），已有 token 立即失效",
        params: {
          type: "object",
          required: ["tenantId"],
          properties: { tenantId: { type: "string", minLength: 1 } },
        },
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["active", "disabled"] },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const item = await setTenantStatus(
        pool,
        req.params.tenantId,
        req.body.status,
      );
      if (!item) {
        reply.code(404);
        return {
          error: {
            code: "not_found",
            message: "租户不存在",
            request_id: req.id,
          },
        };
      }
      // 平台操作留痕（同 platform.rebuild 口径）：谁在何时禁用/启用了哪个租户。
      // R7：硬模式——租户启停是权限面变更（全员访问面），审计写失败即失败，
      // 「成功响应 = 审计已落」
      await writeSecurityAuditHard(pool, {
        tenant_id: req.principal!.tenant_id,
        principal_id: req.principal!.principal_id,
        action: "platform.tenant_status",
        resource_type: "tenant",
        resource_id: req.params.tenantId,
        decision: "changed",
        reason: `status=${req.body.status}`,
        request_id: req.id,
      });
      return { ...item, request_id: req.id };
    },
  );

  app.post<{ Body?: { force?: boolean } }>(
    "/admin/index/rebuild",
    {
      // ADR-0009：全局代际翻转是平台操作——rebuildGeneration 的 SQL 不带租户条件，
      // 索引重建会触及全部租户（真实嵌入下含费用与出境），租户级 kb-admin 一律 403
      preHandler: [app.authenticate, app.requirePlatform],
      schema: {
        description:
          "索引蓝绿重建（平台级 kb-platform）：新代际全量构建（building）→ 校验文档数/chunk 数/ACL 抽样（ready）" +
          "→ manifest 激活 + 别名切换（active）；管线指纹未变更时需 force=true",
        body: {
          type: "object",
          properties: { force: { type: "boolean" } },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      requireIndexDeps();
      const { job } = await enqueueJob(pool, {
        tenant_id: "system",
        job_type: "rebuild_index",
        idempotency_key: `rebuild:${Date.now()}`,
        priority: 2,
        max_attempts: 2,
        payload: { force: req.body?.force === true },
      });
      // ADR-0009：平台操作留痕（谁触发了全局重建，force 与否影响代价）。
      // R7：硬模式——全局索引重建影响全租户检索面
      await writeSecurityAuditHard(pool, {
        tenant_id: req.principal!.tenant_id,
        principal_id: req.principal!.principal_id,
        action: "platform.rebuild",
        resource_type: "index_generation",
        resource_id: String(job.id),
        decision: "changed",
        reason: `force=${req.body?.force === true}`,
        request_id: req.id,
      });
      return { job_id: job.id, request_id: req.id };
    },
  );

  // ---- Step 8：安全审计查询（kb-admin；只读、租户作用域、无内容字段） ----

  app.get<{
    Querystring: {
      action?: string;
      limit?: number;
      principal_id?: string;
      resource_id?: string;
      from?: string;
      to?: string;
      cursor?: number;
    };
  }>(
    "/admin/security-audit",
    {
      ...guard,
      schema: {
        description:
          "安全审计日志（追加-only）：授权拒绝与授权变更事件；只含 id/动作/原因码，不含内容。" +
          "筛选：action / principal_id / resource_id / from..to（ISO 时间，含端点）；" +
          "cursor=上一页末条 id（id 降序翻页，可翻到更早的历史，不再只能看最近 200 条）",
        querystring: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "access.denied",
                "acl.replaced",
                "document.deleted",
                "version.retired",
                "governance.updated",
                // 产品化 P0-1：身份与组管理
                "user.created",
                "user.updated",
                "user.disabled",
                "user.enabled",
                "user.password_reset",
                "group.created",
                "group.updated",
                "group.deleted",
                "group.members_changed",
                // 产品化 P0-2：空间与空间级授权
                "space.created",
                "space.updated",
                "space.deleted",
                "space.acl.replaced",
                "document.moved",
                // P0-3：标签与元数据、批量操作（批量沿用 document.moved / document.deleted）
                "document.metadata.updated",
                // P0-3 / ADR-0008：回收站恢复
                "document.restored",
                // 批次4 / ADR-0008 §4：到期/手动清除（物理删除原文件与账本行）
                "document.purged",
                // 批次3 勘误：此前漏列的已写入动作——Agent 工具授权与 Wiki 审核决策
                // 是安全事件，漏列导致 API 无法按 action 检索（能写入却筛不出来）
                "wiki.review.decided",
                "agent.tool.executed",
                "agent.tool.denied",
                // ADR-0009：平台级操作（索引重建入队）
                "platform.rebuild",
                // ADR-0009 / P1-13：平台级租户禁用/启用（R7 勘误：写入端
                // 早已写入，读取端漏列导致「能写入却筛不出来」——同类第三次）
                "platform.tenant_status",
                // R7 补：质量复核裁决（决定版本能否发布，治理动作必须有审计）
                "quality.review.decided",
                // 对抗性审查 N1（2026-12-15）：评测中心治理动作（写入端新增，
                // 读取端同步列全——批次3 勘误的教训：写入端加了动作、读取端
                // enum 漏列会导致「能写入却筛不出来」）
                "eval.caseset.created",
                "eval.caseset.updated",
                "eval.caseset.deleted",
                "eval.run.started",
                // 质量运营：反馈分诊与纠正入库
                "feedback.triaged",
                "feedback.promoted",
              ],
            },
            limit: { type: "integer", minimum: 1, maximum: 200 },
            principal_id: { type: "string", minLength: 1, maxLength: 255 },
            resource_id: { type: "string", minLength: 1, maxLength: 255 },
            from: { type: "string", format: "date-time" },
            to: { type: "string", format: "date-time" },
            cursor: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const limit = req.query.limit ?? 50;
      const params: unknown[] = [principal.tenant_id, limit];
      const conds: string[] = [`tenant_id = $1`];
      if (req.query.action) {
        params.push(req.query.action);
        conds.push(`action = $${params.length}`);
      }
      if (req.query.principal_id) {
        params.push(req.query.principal_id);
        conds.push(`principal_id = $${params.length}`);
      }
      if (req.query.resource_id) {
        params.push(req.query.resource_id);
        conds.push(`resource_id = $${params.length}`);
      }
      if (req.query.from) {
        params.push(new Date(req.query.from));
        conds.push(`created_at >= $${params.length}`);
      }
      if (req.query.to) {
        params.push(new Date(req.query.to));
        conds.push(`created_at <= $${params.length}`);
      }
      if (req.query.cursor) {
        params.push(req.query.cursor);
        conds.push(`id < $${params.length}`);
      }
      const where = `WHERE ${conds.join(" AND ")}`;
      const { rows } = await pool.query<{
        id: string;
        action: string;
        principal_id: string;
        resource_id: string | null;
        decision: string;
        reason: string | null;
        request_id: string | null;
        created_at: Date;
      }>(
        `SELECT id, action, principal_id, resource_id, decision, reason, request_id, created_at
           FROM security_audit_log ${where}
          ORDER BY id DESC LIMIT $2`,
        params,
      );
      const items = rows.map((r) => ({
        ...r,
        id: Number(r.id),
        created_at: r.created_at.toISOString(),
      }));
      return {
        items,
        // 满页时给下一页游标（末条 id）；不足 limit 说明已翻到底
        next_cursor:
          items.length === limit && items.length > 0
            ? items[items.length - 1]!.id
            : null,
        request_id: req.id,
      };
    },
  );
};
