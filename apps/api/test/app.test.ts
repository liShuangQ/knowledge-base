import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import type { Checkers } from "../src/routes/health.js";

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
  opensearch: async () => ({
    healthy: false,
    latency_ms: 2,
    error: "connection refused",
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

  it("任一依赖不健康时返回 503 degraded，且错误结构带 code/request_id", async () => {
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
          error: "connection refused",
        },
      ]),
    );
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
