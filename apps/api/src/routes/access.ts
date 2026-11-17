import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import { decide } from "@kb/policy";
import type { PgPolicyStore } from "@kb/policy";
import { AuthError } from "../plugins/auth.js";
import { writeSecurityAudit } from "../services/securityAudit.js";

export interface AccessRoutesOptions {
  store: PgPolicyStore;
  /** Step 8：拒绝事件落 security_audit_log（追加-only 审计） */
  pool: Pool;
}

/**
 * 读取访问检查（Step 2 的出口代表）：资源租户固定为 caller 自己的租户，
 * 请求不能指定他人租户；决策只来自服务端 PDP，deny 一律 403 且不解释原因。
 */
export const accessRoutes: FastifyPluginAsync<AccessRoutesOptions> = async (
  app,
  opts,
) => {
  app.get<{ Params: { docId: string }; Querystring: { action?: string } }>(
    "/resources/:docId/access",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "对当前 principal 执行 PDP 读取检查；allow 200 / deny 403（fail closed）",
        querystring: {
          type: "object",
          properties: { action: { type: "string", enum: ["read"] } },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["decision", "doc_id", "authz_generation", "request_id"],
            properties: {
              decision: { type: "string", enum: ["allow"] },
              doc_id: { type: "string" },
              matched: {
                type: "object",
                properties: {
                  principal_type: { type: "string" },
                  principal_id: { type: "string" },
                  effect: { type: "string", enum: ["allow"] },
                },
              },
              authz_generation: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      const { docId } = req.params;
      const action = req.query.action ?? "read";
      const facts = await opts.store.resourceFacts(p.tenant_id, docId);
      const d = decide(
        p,
        { tenant_id: p.tenant_id, doc_id: docId, action },
        facts,
      );
      if (d.decision === "deny") {
        // 拒绝原因只进日志（审计），不进响应：不向未授权方泄露资源存在性/策略
        req.log.warn(
          {
            tenant_id: p.tenant_id,
            doc_id: docId,
            principal_id: p.principal_id,
            reason: d.reason,
          },
          "access denied by pdp",
        );
        // Step 8：安全审计（追加-only；原因码不含内容）
        await writeSecurityAudit(opts.pool, {
          tenant_id: p.tenant_id,
          principal_id: p.principal_id,
          action: "access.denied",
          resource_id: docId,
          decision: "deny",
          reason: d.reason,
          request_id: req.id,
        });
        throw new AuthError(403, "forbidden", "无权访问该资源");
      }
      return {
        decision: d.decision,
        doc_id: docId,
        matched: d.matched
          ? {
              principal_type: d.matched.principal_type,
              principal_id: d.matched.principal_id,
              effect: d.matched.effect,
            }
          : undefined,
        authz_generation: d.authz_generation,
        request_id: req.id,
      };
    },
  );
};
