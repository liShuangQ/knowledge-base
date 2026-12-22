/**
 * 质量运营总览路由（kb-admin 限本租户；kb-platform 可显式切换租户）。
 * 只返回聚合指标与告警，不返回问题、答案或证据原文。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import { AuthError } from "../plugins/auth.js";
import {
  METRICS_RANGES,
  MetricsValidationError,
} from "../services/metricsService.js";
import { getQualityOverview } from "../services/qualityService.js";

export interface QualityRoutesOptions {
  pool: Pool;
}

export const qualityRoutes: FastifyPluginAsync<QualityRoutesOptions> = async (
  app,
  opts,
) => {
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  app.get<{ Querystring: { range?: string; tenant_id?: string } }>(
    "/admin/quality/overview",
    {
      ...guard,
      schema: {
        description:
          "质量运营总览：评测趋势/回归、在线查询质量、反馈分诊与文档质量（kb-admin 限本租户；kb-platform 可切换租户）",
        querystring: {
          type: "object",
          properties: {
            range: { type: "string", enum: [...METRICS_RANGES] },
            tenant_id: { type: "string", minLength: 1, maxLength: 255 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const requestedTenant = req.query.tenant_id?.trim();
      if (
        requestedTenant &&
        !principal.roles.includes("kb-platform") &&
        requestedTenant !== principal.tenant_id
      ) {
        throw new AuthError(403, "forbidden", "无权查看其他租户质量指标");
      }
      if (requestedTenant && principal.roles.includes("kb-platform")) {
        const exists = await opts.pool.query<{ tenant_id: string }>(
          `SELECT tenant_id FROM tenant WHERE tenant_id = $1`,
          [requestedTenant],
        );
        if (exists.rowCount === 0) {
          throw new AuthError(404, "not_found", "租户不存在");
        }
      }
      const tenantId = requestedTenant || principal.tenant_id;
      try {
        return {
          ...(await getQualityOverview(opts.pool, {
            tenantId,
            range: req.query.range,
          })),
          request_id: req.id,
        };
      } catch (err) {
        if (err instanceof MetricsValidationError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );
};
