/**
 * 空间 API（产品化 P0-2，ADR-0007）。
 *
 * - GET /spaces：调用方可见的空间。管理员 = 本租户全部；普通用户 = 默认空间 + 被授权的空间
 * - 空间管理与空间级授权：仅 kb-admin。租户一律取自调用方主体，**请求里没有 tenant 参数**
 * - PATCH /documents/:docId/space：管理员把文档移到另一个空间
 *
 * 跨租户的空间与不存在的空间同款 404，不泄露存在性。页面不做任何权限判断。
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  AclValidationError,
  type AclEntryInput,
  type PgPolicyStore,
} from "@kb/policy";
import { AuthError } from "../plugins/auth.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import {
  BATCH_MOVE_MAX,
  createSpace,
  deleteSpace,
  getSpace,
  listSpaceRules,
  listSpacesFor,
  moveDocumentToSpace,
  moveDocumentsToSpace,
  replaceSpaceAcl,
  updateSpace,
} from "../services/spaceService.js";

export interface SpaceRoutesOptions {
  pool: Pool;
  store: PgPolicyStore;
  cache?: SecureQueryCache;
}

const spaceParams = {
  type: "object",
  required: ["spaceId"],
  properties: {
    spaceId: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
  },
} as const;

const spaceIdSchema = {
  type: "string",
  pattern: "^[a-z0-9][a-z0-9._-]{0,63}$",
} as const;

const nameSchema = { type: "string", minLength: 1, maxLength: 64 } as const;
const descriptionSchema = {
  type: ["string", "null"],
  maxLength: 500,
} as const;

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

function aclRuleView(rule: {
  principal_type: string;
  principal_id: string;
  effect: string;
  security_domain?: string | null;
}) {
  return {
    principal_type: rule.principal_type,
    principal_id: rule.principal_id,
    effect: rule.effect,
    security_domain: rule.security_domain ?? null,
  };
}

export const spaceRoutes: FastifyPluginAsync<SpaceRoutesOptions> = async (
  app,
  opts,
) => {
  const { pool, store } = opts;
  const deps = { pool, store, cache: opts.cache };
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  /** 租户与主体都取自已验证的主体上下文，请求里没有 tenant 参数 */
  const actorOf = (req: FastifyRequest) => {
    const p = req.principal!;
    return { tenant_id: p.tenant_id, principal_id: p.principal_id };
  };

  app.get("/spaces", { preHandler: app.authenticate }, async (req) => ({
    items: await listSpacesFor(pool, req.principal!),
    request_id: req.id,
  }));

  app.post<{ Body: { name: string; description?: string | null } }>(
    "/spaces",
    {
      ...guard,
      schema: {
        description: "新建空间（归属调用方租户；名称租户内唯一）",
        body: {
          type: "object",
          required: ["name"],
          properties: { name: nameSchema, description: descriptionSchema },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) =>
      reply.status(201).send({
        space: await createSpace(pool, actorOf(req), req.body, req.id),
        request_id: req.id,
      }),
  );

  app.patch<{
    Params: { spaceId: string };
    Body: { name?: string; description?: string | null };
  }>(
    "/spaces/:spaceId",
    {
      ...guard,
      schema: {
        description: "改空间名称或描述（默认空间不可改名）",
        params: spaceParams,
        body: {
          type: "object",
          minProperties: 1,
          properties: { name: nameSchema, description: descriptionSchema },
          additionalProperties: false,
        },
      },
    },
    async (req) => ({
      space: await updateSpace(
        pool,
        actorOf(req),
        req.params.spaceId,
        req.body,
        req.id,
      ),
      request_id: req.id,
    }),
  );

  app.delete<{ Params: { spaceId: string } }>(
    "/spaces/:spaceId",
    {
      ...guard,
      schema: {
        description: "删除空空间（默认空间不可删；空间内仍有文档时 409）",
        params: spaceParams,
      },
    },
    async (req) => {
      await deleteSpace(pool, actorOf(req), req.params.spaceId, req.id);
      return { ok: true, request_id: req.id };
    },
  );

  app.get<{ Params: { spaceId: string } }>(
    "/spaces/:spaceId/acl",
    {
      ...guard,
      schema: {
        description: "查看空间级授权规则（kb-admin）",
        params: spaceParams,
      },
    },
    async (req) => {
      const { tenant_id } = actorOf(req);
      // 存在性与租户归属由服务层裁决：不属于本租户的空间 404
      await getSpace(pool, tenant_id, req.params.spaceId);
      const rules = await listSpaceRules(pool, tenant_id, req.params.spaceId);
      return {
        space_id: req.params.spaceId,
        acl: rules.map(aclRuleView),
        request_id: req.id,
      };
    },
  );

  app.put<{ Params: { spaceId: string }; Body: { entries: AclEntryInput[] } }>(
    "/spaces/:spaceId/acl",
    {
      ...guard,
      schema: {
        description:
          "整体替换空间级授权规则；空间内文档继承的规则随之变化，授权判定立即生效，检索索引异步收敛",
        params: spaceParams,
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
      const actor = actorOf(req);
      try {
        const result = await replaceSpaceAcl(deps, {
          tenantId: actor.tenant_id,
          spaceId: req.params.spaceId,
          entries: req.body.entries,
          actorPrincipalId: actor.principal_id,
          requestId: req.id,
        });
        return { ...result, request_id: req.id };
      } catch (err) {
        if (err instanceof AclValidationError) {
          // 请求内容不合法（含 tenant 级规则指回别的租户），属 400 而非授权失败
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

  app.patch<{ Params: { docId: string }; Body: { space_id: string } }>(
    "/documents/:docId/space",
    {
      ...guard,
      schema: {
        description: "把文档移到另一个空间（kb-admin）",
        params: {
          type: "object",
          required: ["docId"],
          properties: {
            docId: { type: "string", minLength: 3, maxLength: 255 },
          },
        },
        body: {
          type: "object",
          required: ["space_id"],
          properties: { space_id: spaceIdSchema },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const actor = actorOf(req);
      return {
        ...(await moveDocumentToSpace(deps, {
          tenantId: actor.tenant_id,
          docId: req.params.docId,
          spaceId: req.body.space_id,
          actorPrincipalId: actor.principal_id,
          requestId: req.id,
        })),
        request_id: req.id,
      };
    },
  );

  // 批量移动（产品化 P0-3）：全有或全无
  app.post<{
    Body: { doc_ids: string[]; space_id: string };
  }>(
    "/admin/documents/move",
    {
      ...guard,
      schema: {
        description:
          "把多篇文档移到另一个空间（kb-admin；全有或全无：任何一篇不存在于本租户则一篇都不移）。" +
          "已经在目标空间的文档原地不动；其余每篇发 acl.replaced 并各记一条审计",
        body: {
          type: "object",
          required: ["doc_ids", "space_id"],
          properties: {
            doc_ids: {
              type: "array",
              minItems: 1,
              maxItems: BATCH_MOVE_MAX,
              items: { type: "string", minLength: 3, maxLength: 255 },
            },
            space_id: spaceIdSchema,
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const actor = actorOf(req);
      return {
        ...(await moveDocumentsToSpace(deps, {
          tenantId: actor.tenant_id,
          docIds: req.body.doc_ids,
          spaceId: req.body.space_id,
          actorPrincipalId: actor.principal_id,
          requestId: req.id,
        })),
        request_id: req.id,
      };
    },
  );
};
