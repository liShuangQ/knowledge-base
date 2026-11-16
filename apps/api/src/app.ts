import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import { API_VERSION } from "@kb/contracts";
import { healthRoutes, type Checkers } from "./routes/health.js";

export interface BuildAppOptions {
  /** 依赖检查器（测试注入用） */
  checkers?: Checkers;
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
          "企业级知识库 API（Step 1 骨架：健康检查、OpenAPI、统一错误结构、request_id）",
      },
    },
  });

  // 每个响应带 request_id 头，与错误体中的 request_id 一致，便于 trace
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  await app.register(healthRoutes, { prefix: "/", checkers: opts.checkers });

  app.get("/openapi.json", { schema: { hide: true } }, async () =>
    app.swagger(),
  );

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

  return app;
}
