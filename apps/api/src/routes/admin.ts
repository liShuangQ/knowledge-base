import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import {
  AclValidationError,
  type AclEntryInput,
  type AclPrincipalType,
  type PgPolicyStore,
} from "@kb/policy";
import { assertOwnTenant, AuthError } from "../plugins/auth.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import { commitAclChange } from "../services/aclService.js";

export interface AdminRoutesOptions {
  store: PgPolicyStore;
  /** 产品化 P0-1：ACL 写入走统一路径（事务事件 + 代际 + 审计），需要连接池 */
  pool: Pool;
  /** 授权面变更时同步做租户级缓存失效（纵深防御） */
  cache?: SecureQueryCache;
}

const idPattern = /^[a-z0-9][a-z0-9:._-]*$/i;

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

/**
 * 最小管理 API（Step 2）：租户 / 测试文档资源 / ACL 规则集 / 授权代际。
 * 全部要求 kb-admin 角色；普通用户不能自行提权（requireAdmin 在代码层执行）。
 * H1 加固：全部端点限本租户（assertOwnTenant）——此前 body/params 的 tenant_id
 * 未校验归属，任意租户的 kb-admin 可跨租户读写 ACL/代际（越权 + 主体标识侦察）。
 * 本步不实现上传——资源仅是 ACL 的挂靠对象。
 */
export const adminRoutes: FastifyPluginAsync<AdminRoutesOptions> = async (
  app,
  opts,
) => {
  const { store } = opts;
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  app.post<{ Body: { tenant_id: string; name: string } }>(
    "/admin/tenants",
    {
      ...guard,
      schema: {
        description: "幂等创建/启用租户（kb-admin）",
        body: {
          type: "object",
          required: ["tenant_id", "name"],
          properties: {
            tenant_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 64,
            },
            name: { type: "string", minLength: 1, maxLength: 255 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["tenant_id"],
            properties: { tenant_id: { type: "string" } },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.body.tenant_id);
      await store.ensureTenant(req.body.tenant_id, req.body.name);
      return { tenant_id: req.body.tenant_id };
    },
  );

  app.post<{
    Body: {
      tenant_id: string;
      doc_id: string;
      security_domain?: string | null;
    };
  }>(
    "/admin/resources",
    {
      ...guard,
      schema: {
        description: "幂等创建测试文档资源（挂靠 ACL 用；不实现上传）",
        body: {
          type: "object",
          required: ["tenant_id", "doc_id"],
          properties: {
            tenant_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 64,
            },
            doc_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 255,
            },
            security_domain: { type: ["string", "null"], maxLength: 255 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["tenant_id", "doc_id"],
            properties: {
              tenant_id: { type: "string" },
              doc_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.body.tenant_id);
      await store.ensureResource(
        req.body.tenant_id,
        req.body.doc_id,
        req.body.security_domain ?? null,
      );
      return { tenant_id: req.body.tenant_id, doc_id: req.body.doc_id };
    },
  );

  app.post<{
    Body: { tenant_id: string; doc_id: string; entries: AclEntryInput[] };
  }>(
    "/admin/acl",
    {
      ...guard,
      schema: {
        description: "整体替换资源的 ACL 规则集（deny 优先由 PDP 保证）",
        body: {
          type: "object",
          required: ["tenant_id", "doc_id", "entries"],
          properties: {
            tenant_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 64,
            },
            doc_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 255,
            },
            entries: { type: "array", maxItems: 200, items: aclEntrySchema },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["count"],
            properties: {
              count: { type: "integer" },
              bumped: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.body.tenant_id);
      try {
        // 产品化 P0-1（ADR-0007 §8）：此前这里只替换规则，不发 acl.replaced、
        // 不提升代际、不写审计——索引 token 会一直陈旧。统一走 aclService 的写入路径
        const result = await commitAclChange(
          { pool: opts.pool, store, cache: opts.cache },
          {
            tenant_id: req.body.tenant_id,
            actor_principal_id: req.principal!.principal_id,
            changes: [{ doc_id: req.body.doc_id, entries: req.body.entries }],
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
          // 请求内容不合法（含资源不存在），属 400 而非授权失败
          const bad = new AuthError(400, "invalid_request", err.message);
          throw bad;
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { tenantId: string; docId: string } }>(
    "/admin/resources/:tenantId/:docId",
    {
      ...guard,
      schema: {
        description: "查看测试资源与其 ACL（kb-admin）",
        response: {
          200: {
            type: "object",
            required: ["tenant_id", "doc_id", "acl"],
            properties: {
              tenant_id: { type: "string" },
              doc_id: { type: "string" },
              domain: { type: ["string", "null"] },
              acl: { type: "array", items: aclEntrySchema },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { tenantId, docId } = req.params;
      assertOwnTenant(req, tenantId);
      const facts = await store.resourceFacts(tenantId, docId);
      if (!facts.exists) {
        reply.code(404);
        return {
          error: {
            code: "not_found",
            message: "资源不存在",
            request_id: req.id,
          },
        };
      }
      const domain = await store.listAcl(tenantId, docId);
      return {
        tenant_id: tenantId,
        doc_id: docId,
        acl: domain.map((r) => ({
          principal_type: r.principal_type,
          principal_id: r.principal_id,
          effect: r.effect,
          security_domain: r.security_domain ?? null,
        })),
      };
    },
  );

  app.post<{
    Body: { tenant_id: string; principal_ids?: string[]; group_id?: string };
  }>(
    "/admin/authz/bump",
    {
      ...guard,
      schema: {
        description:
          "提升授权代际：组成员变化 / ACL 策略变化后，使相关 principal 的缓存失效",
        body: {
          type: "object",
          required: ["tenant_id"],
          properties: {
            tenant_id: {
              type: "string",
              pattern: idPattern.source,
              minLength: 3,
              maxLength: 64,
            },
            principal_ids: {
              type: "array",
              items: { type: "string", minLength: 1, maxLength: 255 },
              maxItems: 1000,
            },
            group_id: { type: "string", minLength: 1, maxLength: 255 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["bumped"],
            properties: { bumped: { type: "integer" } },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.body.tenant_id);
      const { tenant_id, principal_ids, group_id } = req.body;
      if (!principal_ids && !group_id) {
        throw new AuthError(
          403,
          "forbidden",
          "需要 principal_ids 或 group_id 之一",
        );
      }
      const bumped = await store.bumpAuthzGeneration({
        tenant_id,
        principal_ids,
        group_id,
      });
      return { bumped };
    },
  );
};

// 供类型引用（避免 AclPrincipalType 仅类型导入被 tree-shake 影响）
export type { AclPrincipalType };
