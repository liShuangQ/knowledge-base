/**
 * 产品化 P0-5：站内通知路由（收件箱/未读数/标记已读）。
 * 认证即用（所有角色可见本人通知——audience 由服务端按 principal 裁决）。
 * 红线：响应只有类型化 title/doc_id，无内容字段。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import {
  listNotifications,
  markAllRead,
  markRead,
} from "../services/notificationService.js";

export interface NotificationRoutesOptions {
  pool: Pool;
}

export const notificationRoutes: FastifyPluginAsync<
  NotificationRoutesOptions
> = async (app, opts) => {
  const { pool } = opts;
  app.get<{ Querystring: { limit?: number } }>(
    "/notifications",
    {
      preHandler: app.authenticate,
      schema: {
        description: "我的收件箱：最近通知 + 未读数（audience 服务端裁决）",
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["items", "unread", "request_id"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: [
                    "id",
                    "type",
                    "title",
                    "doc_id",
                    "created_at",
                    "read",
                  ],
                  properties: {
                    id: { type: "integer" },
                    type: { type: "string" },
                    title: { type: "string" },
                    doc_id: { type: ["string", "null"] },
                    created_at: { type: "string" },
                    read: { type: "boolean" },
                  },
                },
              },
              unread: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      const view = await listNotifications(
        pool,
        {
          tenant_id: p.tenant_id,
          principal_id: p.principal_id,
          roles: p.roles,
        },
        { limit: req.query.limit },
      );
      return { ...view, request_id: req.id };
    },
  );

  app.put<{ Params: { id: number } }>(
    "/notifications/:id/read",
    {
      preHandler: app.authenticate,
      schema: {
        description: "标记一条通知已读（幂等；越权通知返回 404）",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "integer", minimum: 1 } },
        },
        response: {
          200: {
            type: "object",
            required: ["ok", "request_id"],
            properties: {
              ok: { type: "boolean" },
              request_id: { type: "string" },
            },
          },
          404: {
            type: "object",
            properties: {
              error: { type: "object" },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const p = req.principal!;
      const ok = await markRead(
        pool,
        {
          tenant_id: p.tenant_id,
          principal_id: p.principal_id,
          roles: p.roles,
        },
        req.params.id,
      );
      if (!ok) {
        reply.code(404);
        return {
          error: {
            code: "not_found",
            message: "通知不存在或对本主体不可见",
            request_id: req.id,
          },
        };
      }
      return { ok: true, request_id: req.id };
    },
  );

  app.put(
    "/notifications/read-all",
    {
      preHandler: app.authenticate,
      schema: {
        description: "当前可见未读全部标记已读，返回清零条数",
        response: {
          200: {
            type: "object",
            required: ["marked", "request_id"],
            properties: {
              marked: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      const marked = await markAllRead(pool, {
        tenant_id: p.tenant_id,
        principal_id: p.principal_id,
        roles: p.roles,
      });
      return { marked, request_id: req.id };
    },
  );
};
