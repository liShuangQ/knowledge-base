import type { FastifyPluginAsync } from "fastify";

/** 当前主体上下文回显：用于验证认证链路与"伪造头无效"（Step 2） */
export const meRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/me",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "返回服务端解析的 PrincipalContext（租户/主体/组/角色/代际）",
        response: {
          200: {
            type: "object",
            required: [
              "tenant_id",
              "principal_id",
              "group_ids",
              "roles",
              "classification_clearance",
              "authz_generation",
              "request_id",
            ],
            properties: {
              tenant_id: { type: "string" },
              principal_id: { type: "string" },
              group_ids: { type: "array", items: { type: "string" } },
              roles: { type: "array", items: { type: "string" } },
              classification_clearance: { type: "string" },
              authz_generation: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      return {
        tenant_id: p.tenant_id,
        principal_id: p.principal_id,
        group_ids: p.group_ids,
        roles: p.roles,
        classification_clearance: p.classification_clearance,
        authz_generation: p.authz_generation,
        request_id: req.id,
      };
    },
  );
};
