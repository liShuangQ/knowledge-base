import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import type { Checkers } from "../src/routes/health.js";
import { checkPostgres } from "../src/lib/checks.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const healthyCheckers: Checkers = {
  postgres: async () => ({ healthy: true, latency_ms: 1 }),
};
const degradedCheckers: Checkers = {
  postgres: async () => ({ healthy: true, latency_ms: 1 }),
  // N3：响应里的 error 是分类码语义（原文进服务端日志，不回显拓扑）
  opensearch: async () => ({
    healthy: false,
    latency_ms: 2,
    error: "connection",
  }),
};

describe("GET /healthz", () => {
  it("返回 ok、版本与 request_id，并回写 x-request-id 头", async () => {
    app = await buildApp({ checkers: {} });
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    const requestId = String(res.headers["x-request-id"]);
    expect(requestId.length).toBeGreaterThan(0);
    const body = res.json();
    expect(body).toEqual({
      status: "ok",
      service: "api",
      version: body.version,
      request_id: requestId,
    });
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("GET /readyz", () => {
  it("全部依赖健康时返回 200 ok", async () => {
    app = await buildApp({ checkers: healthyCheckers });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "ok",
      request_id: res.json().request_id,
      dependencies: [{ name: "postgres", status: "healthy", latency_ms: 1 }],
    });
  });

  it("任一依赖不健康时返回 503 degraded，且错误结构带分类码（N3：原文不回显）", async () => {
    app = await buildApp({ checkers: degradedCheckers });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("degraded");
    expect(body.dependencies).toEqual(
      expect.arrayContaining([
        {
          name: "opensearch",
          status: "unhealthy",
          latency_ms: 2,
          error: "connection",
        },
      ]),
    );
  });

  it("N3：真实检查失败回分类码——错误原文（含 host:port）不出现在响应里", async () => {
    // checkPostgres 连一个不存在端口：ECONNREFUSED 错误原文带 127.0.0.1:xxxx
    const r = await checkPostgres("postgres://nobody:nopass@127.0.0.1:1/none");
    expect(r.healthy).toBe(false);
    expect(r.error).toBe("connection");
    expect(r.detail).toMatch(/127\.0\.0\.1:1/);
    // 分类后的对外字段不含原文拓扑
    expect(r.error).not.toContain("127.0.0.1");
  });
});

describe("统一错误结构", () => {
  it("未知路由返回 404 + not_found + request_id", async () => {
    app = await buildApp({ checkers: {} });
    const res = await app.inject({
      method: "GET",
      url: "/definitely-not-a-route",
    });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe("not_found");
    expect(typeof body.error.request_id).toBe("string");
    expect(body.error.message).toContain("/definitely-not-a-route");
  });
});

describe("GET /openapi.json", () => {
  it("暴露 OpenAPI 文档且包含健康路由", async () => {
    app = await buildApp({ checkers: {} });
    const res = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBeTruthy();
    expect(spec.paths["/healthz"]).toBeTruthy();
    expect(spec.paths["/readyz"]).toBeTruthy();
  });
});
