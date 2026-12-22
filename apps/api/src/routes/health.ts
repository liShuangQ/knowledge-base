import type { FastifyPluginAsync } from "fastify";
import {
  API_SERVICE_NAME,
  API_VERSION,
  type DependencyHealth,
} from "@kb/contracts";
import {
  checkClamav,
  checkKeycloak,
  checkOpensearch,
  checkPostgres,
  checkRustfs,
  clamavAddressFromEnv,
  keycloakDiscoveryUrlFromEnv,
  type CheckResult,
} from "../lib/checks.js";
import { loadEnvFile } from "../lib/env.js";

export type Checkers = Record<string, () => Promise<CheckResult>>;

export interface HealthRoutesOptions {
  /** 依赖检查器（测试注入用）；缺省读取环境变量连接真实依赖 */
  checkers?: Checkers;
}

function defaultCheckers(): Checkers {
  loadEnvFile();
  return {
    postgres: () => checkPostgres(process.env["DATABASE_URL"] ?? ""),
    opensearch: () =>
      checkOpensearch(
        process.env["OPENSEARCH_NODE"] ?? "http://localhost:19200",
      ),
    rustfs: () =>
      checkRustfs(process.env["S3_ENDPOINT"] ?? "http://localhost:9000"),
    keycloak: () => checkKeycloak(keycloakDiscoveryUrlFromEnv()),
    clamav: () => {
      const { host, port } = clamavAddressFromEnv();
      return checkClamav(host, port);
    },
  };
}

export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (
  app,
  opts,
) => {
  const checkers = opts.checkers ?? defaultCheckers();
  const readyzResponseSchema = {
    type: "object",
    required: ["status", "request_id", "dependencies"],
    properties: {
      status: { type: "string", enum: ["ok", "degraded"] },
      request_id: { type: "string" },
      dependencies: { type: "array" },
    },
  } as const;

  app.get(
    "/healthz",
    {
      schema: {
        description: "进程存活探针（不检查依赖）",
        response: {
          200: {
            type: "object",
            required: ["status", "service", "version", "request_id"],
            properties: {
              status: { type: "string", enum: ["ok"] },
              service: { type: "string", enum: ["api"] },
              version: { type: "string" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => ({
      status: "ok",
      service: API_SERVICE_NAME,
      version: API_VERSION,
      request_id: req.id,
    }),
  );

  app.get(
    "/readyz",
    {
      schema: {
        description:
          "依赖就绪探针：postgres / opensearch / rustfs / keycloak 任一不健康返回 503",
        response: {
          200: readyzResponseSchema,
          503: readyzResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const entries = await Promise.all(
        Object.entries(checkers).map(
          async ([name, check]): Promise<DependencyHealth> => {
            const r = await check();
            const depName = name as DependencyHealth["name"];
            if (!r.healthy) {
              // N3：/readyz 无鉴权——依赖错误原文不进响应（ECONNREFUSED
              // 带内部 host:port）；分类码回显，细节进日志
              req.log.warn(
                `readyz 依赖不健康: ${name} (${r.error ?? "unknown"}) ${r.detail ?? ""}`,
              );
            }
            return r.healthy
              ? { name: depName, status: "healthy", latency_ms: r.latency_ms }
              : {
                  name: depName,
                  status: "unhealthy",
                  latency_ms: r.latency_ms,
                  error: r.error,
                };
          },
        ),
      );
      const allHealthy = entries.every((e) => e.status === "healthy");
      if (!allHealthy) reply.code(503);
      return {
        status: allHealthy ? "ok" : "degraded",
        request_id: req.id,
        dependencies: entries,
      };
    },
  );
};
