/**
 * 治理 API（ADR-0004 Step 3 完整版，全部 kb-admin）：
 * 业务域/权威级别/生效时间、ACL 规则集（变更后提升租户授权代际）、
 * 租户配额管理、任务队列运维（列表/死信回放）、outbox 只读视图。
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
import { AuthError } from "../plugins/auth.js";
import {
  AUTHORITY_LEVELS,
  decideQualityReview,
  getQuota,
  GovernanceValidationError,
  listQualityReviewItems,
  setQuota,
  updateGovernance,
  type QualityReviewStatus,
} from "../services/governanceService.js";
import { listJobs, listOutbox, requeueDeadJob } from "../lib/queue.js";

export interface GovernanceRoutesOptions {
  store: PgPolicyStore;
  pool: Pool;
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
          effective_from: req.body.effective_from ?? undefined,
          effective_to: req.body.effective_to ?? undefined,
        });
      } catch (err) {
        if (err instanceof GovernanceValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
      await store.bumpTenantAuthzGeneration(principal.tenant_id);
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
        await store.replaceAcl(
          principal.tenant_id,
          req.params.docId,
          req.body.entries,
        );
      } catch (err) {
        if (err instanceof AclValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
      const bumped = await store.bumpTenantAuthzGeneration(principal.tenant_id);
      return { count: req.body.entries.length, bumped, request_id: req.id };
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
    Body: { quota_total_bytes?: number; quota_max_files?: number };
  }>(
    "/admin/quotas/:tenantId",
    {
      ...guard,
      schema: {
        description: "调整租户配额（只能调大调小上限，不影响已存内容）",
        body: {
          type: "object",
          properties: {
            quota_total_bytes: { type: "integer", minimum: 1 },
            quota_max_files: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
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
    Querystring: { status?: string; tenant_id?: string; limit?: number };
  }>(
    "/admin/jobs",
    {
      ...guard,
      schema: {
        description: "任务队列视图（按状态/租户过滤）",
        querystring: {
          type: "object",
          properties: {
            status: { type: "string", enum: [...JOB_STATUSES] },
            tenant_id: { type: "string", maxLength: 64 },
            limit: { type: "integer", minimum: 1, maximum: 500 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const jobs = await listJobs(pool, {
        status: req.query.status as JobStatus | undefined,
        tenant_id: req.query.tenant_id,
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
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        throw new AuthError(400, "invalid_request", "任务 id 非法");
      }
      const ok = await requeueDeadJob(pool, id);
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
      const items = await listOutbox(pool, {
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
      });
      return { item, request_id: req.id };
    },
  );
};
