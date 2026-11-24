/**
 * 身份与组管理 API（产品化 P0-1，ADR-0006）。
 *
 * - 全部 kb-admin（authenticate + requireAdmin）；**租户一律取自调用方主体，请求里没有
 *   tenant 参数**。对象的归属复核在 identityService（从 Keycloak 取回后逐条比对 kb_tenant）。
 * - 「不存在」与「不属于本租户」同款 404，不泄露他租户对象的存在性。
 * - 身份管理通道未配置/出网被拒时，本插件整体 503（preHandler 短路，在鉴权之后——
 *   不向未认证方暴露通道状态），不影响其它端点。
 * - 本插件有自己的作用域错误处理器：把服务层/Keycloak 错误转成固定文案的错误体
 *   （不回传 Keycloak 的 errorMessage——它可能回显提交的姓名/邮箱）；
 *   鉴权、校验等其它错误原样交回根错误处理器。
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { PgPolicyStore } from "@kb/policy";
import { KeycloakAdminError } from "../lib/keycloakAdmin.js";
import type { KeycloakAdminClient } from "../lib/keycloakAdmin.js";
import * as identity from "../services/identityService.js";
import { IdentityError } from "../services/identityService.js";

export interface AdminIdentityRoutesOptions {
  store: PgPolicyStore;
  pool: Pool;
  /** null = 通道未配置或不可用：全部身份管理端点返回 503 */
  admin: KeycloakAdminClient | null;
}

interface MappedError {
  status: number;
  code: string;
  message: string;
  field?: string;
}

/** 服务层/Keycloak 错误 → 固定文案的错误体；其它错误返回 null（交回根处理器） */
function mapError(err: unknown): MappedError | null {
  if (err instanceof IdentityError) {
    return {
      status: err.statusCode,
      code:
        err.statusCode === 409
          ? "conflict"
          : err.statusCode === 404
            ? "not_found"
            : "invalid_request",
      message: err.message,
      ...(err.field ? { field: err.field } : {}),
    };
  }
  if (!(err instanceof KeycloakAdminError)) return null;
  if (err.kind === "conflict") {
    return { status: 409, code: "conflict", message: "名称或邮箱已被占用" };
  }
  if (err.kind === "invalid") {
    return {
      status: 400,
      code: "invalid_request",
      message: err.field
        ? `提交的内容不符合规则（字段：${err.field}）`
        : "提交的内容不符合规则",
      ...(err.field ? { field: err.field } : {}),
    };
  }
  if (err.kind === "not_found") {
    return { status: 404, code: "not_found", message: "对象不存在或已被删除" };
  }
  const message =
    err.kind === "unauthorized" || err.kind === "forbidden"
      ? "身份管理通道未授权：服务账号配置或权限有误"
      : err.kind === "unavailable"
        ? "身份管理服务暂不可用，请稍后重试"
        : "身份管理服务拒绝了请求";
  return { status: 503, code: "service_unavailable", message };
}

export const adminIdentityRoutes: FastifyPluginAsync<
  AdminIdentityRoutesOptions
> = async (app, opts) => {
  const { store, pool, admin } = opts;
  // admin 为 null 时 guard 会在进入处理器前短路，deps 不会被用到
  const deps: identity.IdentityDeps = {
    pool,
    store,
    admin: admin!,
    log: app.log,
  };

  // 作用域错误处理器：先记下继承自父作用域的处理器，未映射的错误交回给它
  const inheritedErrorHandler = app.errorHandler;
  app.setErrorHandler((err, req, reply) => {
    const mapped = mapError(err);
    if (!mapped) {
      inheritedErrorHandler(err, req, reply);
      return;
    }
    if (mapped.status === 503) {
      // 只记错误类别与状态码；不记请求体（含姓名/邮箱/用户名）
      req.log.error(
        {
          kind: err instanceof KeycloakAdminError ? err.kind : "unexpected",
          status: err instanceof KeycloakAdminError ? err.status : 0,
        },
        "identity admin channel failure",
      );
    }
    reply.status(mapped.status).send({
      error: {
        code: mapped.code,
        message: mapped.message,
        request_id: req.id,
        ...(mapped.field ? { field: mapped.field } : {}),
      },
    });
  });

  const requireChannel = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> => {
    if (!admin) {
      return reply.status(503).send({
        error: {
          code: "service_unavailable",
          message: "身份管理通道未配置或不可用",
          request_id: req.id,
        },
      });
    }
  };
  const guard = {
    preHandler: [app.authenticate, app.requireAdmin, requireChannel],
  };

  const actorOf = (req: FastifyRequest) => {
    const p = req.principal!;
    return { tenant_id: p.tenant_id, principal_id: p.principal_id };
  };
  const tenantOf = (req: FastifyRequest) => req.principal!.tenant_id;

  const idParams = {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    },
  } as const;

  const pageQuery = {
    type: "object",
    properties: {
      search: { type: "string", maxLength: 100 },
      first: { type: "integer", minimum: 0, maximum: 100_000 },
      max: { type: "integer", minimum: 1, maximum: 100 },
    },
    additionalProperties: false,
  } as const;

  const namesSchema = {
    type: "object",
    minProperties: 1,
    properties: {
      first_name: { type: "string", minLength: 1, maxLength: 100 },
      last_name: { type: "string", minLength: 1, maxLength: 100 },
      email: { type: "string", minLength: 3, maxLength: 254 },
    },
    additionalProperties: false,
  } as const;

  // ---- 用户 ----

  app.get<{ Querystring: { search?: string; first?: number; max?: number } }>(
    "/admin/identity/users",
    { ...guard, schema: { querystring: pageQuery } },
    async (req) => ({
      ...(await identity.listUsers(deps, tenantOf(req), req.query)),
      request_id: req.id,
    }),
  );

  app.post<{ Body: identity.CreateUserInput }>(
    "/admin/identity/users",
    {
      ...guard,
      schema: {
        description:
          "建用户（归属调用方租户）。响应一次性返回初始密码，不落库、不进日志与审计",
        body: {
          type: "object",
          required: ["username", "first_name", "last_name", "email"],
          properties: {
            username: { type: "string", minLength: 3, maxLength: 64 },
            first_name: { type: "string", minLength: 1, maxLength: 100 },
            last_name: { type: "string", minLength: 1, maxLength: 100 },
            email: { type: "string", minLength: 3, maxLength: 254 },
            group_ids: {
              type: "array",
              maxItems: 20,
              items: { type: "string", minLength: 1, maxLength: 128 },
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const result = await identity.createUser(
        deps,
        actorOf(req),
        req.body,
        req.id,
      );
      reply.header("cache-control", "no-store");
      return reply.status(201).send({ ...result, request_id: req.id });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/admin/identity/users/:id",
    { ...guard, schema: { params: idParams } },
    async (req) => ({
      user: await identity.getUser(deps, tenantOf(req), req.params.id),
      request_id: req.id,
    }),
  );

  app.patch<{
    Params: { id: string };
    Body: { first_name?: string; last_name?: string; email?: string };
  }>(
    "/admin/identity/users/:id",
    {
      ...guard,
      schema: { params: idParams, body: namesSchema },
    },
    async (req) => ({
      user: await identity.updateUserProfile(
        deps,
        actorOf(req),
        req.params.id,
        req.body,
        req.id,
      ),
      request_id: req.id,
    }),
  );

  app.post<{ Params: { id: string } }>(
    "/admin/identity/users/:id/disable",
    {
      ...guard,
      schema: {
        description:
          "禁用用户：旧 token 立即失效、会话注销；需重新登录（启用后）",
        params: idParams,
      },
    },
    async (req) => ({
      ...(await identity.setUserEnabled(
        deps,
        actorOf(req),
        req.params.id,
        false,
        req.id,
      )),
      request_id: req.id,
    }),
  );

  app.post<{ Params: { id: string } }>(
    "/admin/identity/users/:id/enable",
    { ...guard, schema: { params: idParams } },
    async (req) => ({
      ...(await identity.setUserEnabled(
        deps,
        actorOf(req),
        req.params.id,
        true,
        req.id,
      )),
      request_id: req.id,
    }),
  );

  app.post<{ Params: { id: string } }>(
    "/admin/identity/users/:id/reset-password",
    {
      ...guard,
      schema: {
        description:
          "重置密码：服务端生成新密码，仅在本次响应返回一次；旧 token 立即失效",
        params: idParams,
      },
    },
    async (req, reply) => {
      const result = await identity.resetPassword(
        deps,
        actorOf(req),
        req.params.id,
        req.id,
      );
      reply.header("cache-control", "no-store");
      return { ...result, request_id: req.id };
    },
  );

  // ---- 组 ----

  app.get<{ Querystring: { search?: string } }>(
    "/admin/identity/groups",
    {
      ...guard,
      schema: {
        querystring: {
          type: "object",
          properties: { search: { type: "string", maxLength: 100 } },
          additionalProperties: false,
        },
      },
    },
    async (req) => ({
      items: await identity.listGroups(deps, tenantOf(req), {
        search: req.query.search,
      }),
      request_id: req.id,
    }),
  );

  app.post<{ Body: { name: string } }>(
    "/admin/identity/groups",
    {
      ...guard,
      schema: {
        description: "建组（归属调用方租户；组名在 realm 内全局唯一）",
        body: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string", minLength: 1, maxLength: 64 } },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) =>
      reply.status(201).send({
        group: await identity.createGroup(
          deps,
          actorOf(req),
          req.body.name,
          req.id,
        ),
        request_id: req.id,
      }),
  );

  app.get<{ Params: { id: string } }>(
    "/admin/identity/groups/:id",
    { ...guard, schema: { params: idParams } },
    async (req) => ({
      group: await identity.getGroup(deps, tenantOf(req), req.params.id),
      request_id: req.id,
    }),
  );

  app.patch<{ Params: { id: string }; Body: { name: string } }>(
    "/admin/identity/groups/:id",
    {
      ...guard,
      schema: {
        description:
          "改组名：同步迁移引用该组的 ACL 规则（group:<旧名> → group:<新名>），成员须重新登录",
        params: idParams,
        body: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string", minLength: 1, maxLength: 64 } },
          additionalProperties: false,
        },
      },
    },
    async (req) => ({
      ...(await identity.renameGroup(
        deps,
        actorOf(req),
        req.params.id,
        req.body.name,
        req.id,
      )),
      request_id: req.id,
    }),
  );

  app.delete<{ Params: { id: string } }>(
    "/admin/identity/groups/:id",
    {
      ...guard,
      schema: {
        description: "删除空组并清理引用它的 ACL 规则；组内仍有成员时 409",
        params: idParams,
      },
    },
    async (req) => ({
      ...(await identity.deleteGroup(
        deps,
        actorOf(req),
        req.params.id,
        req.id,
      )),
      request_id: req.id,
    }),
  );

  app.get<{
    Params: { id: string };
    Querystring: { search?: string; first?: number; max?: number };
  }>(
    "/admin/identity/groups/:id/members",
    { ...guard, schema: { params: idParams, querystring: pageQuery } },
    async (req) => ({
      ...(await identity.listGroupMembers(
        deps,
        tenantOf(req),
        req.params.id,
        req.query,
      )),
      request_id: req.id,
    }),
  );

  app.put<{ Params: { id: string }; Body: { user_ids: string[] } }>(
    "/admin/identity/groups/:id/members",
    {
      ...guard,
      schema: {
        description:
          "整体替换组的本租户成员集合；成员变更即时生效（旧 token 失效、会话注销）",
        params: idParams,
        body: {
          type: "object",
          required: ["user_ids"],
          properties: {
            user_ids: {
              type: "array",
              maxItems: 500,
              items: { type: "string", minLength: 1, maxLength: 128 },
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => ({
      ...(await identity.setGroupMembers(
        deps,
        actorOf(req),
        req.params.id,
        req.body.user_ids,
        req.id,
      )),
      request_id: req.id,
    }),
  );
};
