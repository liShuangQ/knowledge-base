/**
 * 产品化运营指标：只暴露聚合计数，不暴露问题、答案、证据或主体明细。
 * - kb-admin 固定查看本租户；
 * - kb-platform 可用 tenant_id 查看指定租户，缺省仍为本租户；
 * - 跨租户参数只对 kb-platform 放行，避免用参数混淆租户边界。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import { AuthError } from "../plugins/auth.js";
import {
  getMetricsOverview,
  METRICS_RANGES,
  MetricsValidationError,
} from "../services/metricsService.js";

export interface MetricsRoutesOptions {
  pool: Pool;
}

export const metricsRoutes: FastifyPluginAsync<MetricsRoutesOptions> = async (
  app,
  opts,
) => {
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  app.get<{
    Querystring: { range?: string; tenant_id?: string };
  }>(
    "/admin/metrics/overview",
    {
      ...guard,
      schema: {
        description:
          "运营指标总览（kb-admin 限本租户；kb-platform 可切换租户；仅聚合计数/字节/状态）",
        querystring: {
          type: "object",
          properties: {
            range: {
              type: "string",
              enum: [...METRICS_RANGES],
            },
            tenant_id: { type: "string", minLength: 1, maxLength: 255 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const requestedTenant = req.query.tenant_id?.trim();
      if (requestedTenant && !principal.roles.includes("kb-platform")) {
        if (requestedTenant !== principal.tenant_id) {
          throw new AuthError(403, "forbidden", "无权查看其他租户指标");
        }
      }
      if (requestedTenant && principal.roles.includes("kb-platform")) {
        // 平台角色仍校验目标租户是否存在：不存在时 404，防止把任意字符串当作用户输入回显。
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
          ...(await getMetricsOverview(opts.pool, {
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
