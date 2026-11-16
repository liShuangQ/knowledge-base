import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import { API_VERSION } from "@kb/contracts";
import { PgPolicyStore } from "@kb/policy";
import { closePool, getPool } from "./lib/db.js";
import { loadEnvFile } from "./lib/env.js";
import { keycloakConfigFromEnv, type KeycloakConfig } from "./lib/keycloak.js";
import { registerAuth } from "./plugins/auth.js";
import { healthRoutes, type Checkers } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { adminRoutes } from "./routes/admin.js";
import { accessRoutes } from "./routes/access.js";

export interface BuildAppOptions {
  /** 依赖检查器（测试注入用） */
  checkers?: Checkers;
  /** PDP/ACL 存取层（测试注入用；缺省基于 DATABASE_URL 连接池） */
  store?: PgPolicyStore;
  /** Keycloak 验证配置（测试注入用；缺省读环境变量） */
  keycloak?: KeycloakConfig;
}

function errorCodeFor(status: number): string {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 503) return "service_unavailable";
  if (status >= 500) return "internal_error";
  return "invalid_request";
}

export async function buildApp(
  opts: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env["LOG_LEVEL"] ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
    genReqId: () => randomUUID(),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Knowledge API",
        version: API_VERSION,
        description:
          "企业级知识库 API（Step 2：健康检查 + 认证/PrincipalContext + ACL/PDP 管理）",
      },
    },
  });

  // 每个响应带 request_id 头，与错误体中的 request_id 一致，便于 trace
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  // 错误/404 处理器必须在路由插件注册之前挂载：Fastify 在插件封装上下文构建时
  // 绑定 errorHandler，后挂载对已注册的子插件不生效（Step 2 修复的骨架隐患）
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: {
        code: "not_found",
        message: `路由不存在: ${req.method} ${req.url}`,
        request_id: req.id,
      },
    });
  });

  app.setErrorHandler((err, req, reply) => {
    const status =
      typeof err.statusCode === "number" && err.statusCode >= 400
        ? err.statusCode
        : 500;
    const isValidation =
      status === 400 &&
      Array.isArray((err as { validation?: unknown }).validation);
    const code = isValidation ? "invalid_request" : errorCodeFor(status);
    if (status >= 500) {
      req.log.error({ err }, "request failed");
    } else {
      req.log.warn({ err: err.message }, "request rejected");
    }
    reply.status(status).send({
      error: {
        code,
        message: status >= 500 ? "Internal Server Error" : err.message,
        request_id: req.id,
        ...(isValidation
          ? { details: (err as { validation: unknown }).validation }
          : {}),
      },
    });
  });

  // 本地直跑时从仓库根 .env 补环境变量（容器内已注入、且无 .env 文件，为 no-op）
  loadEnvFile();
  const store = opts.store ?? new PgPolicyStore(getPool());
  if (!opts.store) {
    // 使用默认连接池时随 app 关闭；外部注入的 store 由注入方负责生命周期
    app.addHook("onClose", async () => {
      await closePool();
    });
  }
  await registerAuth(app, {
    store,
    keycloak: opts.keycloak ?? keycloakConfigFromEnv(),
  });

  await app.register(healthRoutes, { prefix: "/", checkers: opts.checkers });
  await app.register(meRoutes);
  await app.register(accessRoutes, { store });
  await app.register(adminRoutes, { store });

  app.get("/openapi.json", { schema: { hide: true } }, async () =>
    app.swagger(),
  );

  return app;
}
