/**
 * Step 12 可观测集成测试：/metrics 暴露、管理端 trace/看板权限、脱敏不变量
 * （问题文本永不进入 span 属性/指标标签）。真实 PG/OS + mock provider。
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";
import { tracer } from "../src/lib/telemetry.js";

loadEnvFile();

// H2 加固：/metrics fail closed——测试装配显式 token，验证 401/200 双路径
process.env["TELEMETRY_METRICS_TOKEN"] = "test-metrics-token-fixed";

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
let adminToken: string;
let aliceToken: string;

const TENANT = "tenant:a";
const DOC = "doc:telemetry-probe-1";
const REDACTION_MARKER = "TELEMETRY-REDACT-9527";

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [adminToken, aliceToken] = await Promise.all([
    fetchToken("admin"),
    fetchToken("alice"),
  ]);
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(deps, TENANT, [DOC]);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC,
    versionId: "ver:telemetry-probe-1",
    filename: "telemetry-probe.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:telemetry-probe-1",
        type: "paragraph",
        text: `可观测探针文档：巡检窗口 ${REDACTION_MARKER} 每季度复核一次。`,
        section_path: ["可观测探针"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
}, 120_000);

d("Step 12 可观测出口", () => {
  it("/metrics fail closed：无 token/错 token 401，正确 token 200 暴露指标族", async () => {
    // H2 加固：此前未配置 token 即完全开放（实测匿名可读路由拓扑画像）
    const anon = await app.inject({ method: "GET", url: "/metrics" });
    expect(anon.statusCode).toBe(401);
    const wrong = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrong.statusCode).toBe(401);
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer test-metrics-token-fixed" },
    });
    expect(res.statusCode).toBe(200);
    const text = res.body;
    expect(text).toContain("# TYPE kb_query_requests_total counter");
    expect(text).toContain("# TYPE kb_query_duration_seconds histogram");
    expect(text).toContain("kb_job_backlog");
    expect(text).toContain("kb_revocation_propagation_total");
    expect(text).toContain("kb_acl_denied_total");
    expect(text).toContain("kb_http_requests_total");
  });

  it("管理端 trace/看板：普通用户 403，kb-admin 200", async () => {
    const denied = await app.inject({
      method: "GET",
      url: "/admin/telemetry/traces",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(denied.statusCode).toBe(403);
    const traces = await app.inject({
      method: "GET",
      url: "/admin/telemetry/traces",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(traces.statusCode).toBe(200);
    expect(Array.isArray(JSON.parse(traces.body).traces)).toBe(true);
    const dash = await app.inject({
      method: "GET",
      url: "/admin/telemetry/dashboard",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(dash.statusCode).toBe(200);
    expect(dash.body).toContain("KB 可观测看板");
    // R6 回归：页面脚本必须带 Bearer（sessionStorage 令牌条 + fetch 凭据头），
    // 不再是「打开即 401」的无凭据轮询
    expect(dash.body).toContain("authbar");
    expect(dash.body).toContain("authorization: 'Bearer ' + t");
    expect(dash.body).toContain("sessionStorage.getItem");
  });

  it("脱敏不变量：查询问题文本不进入 span 属性与指标标签", async () => {
    const question = `可观测探针巡检窗口 ${REDACTION_MARKER} 是多久`;
    const res = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question },
    });
    expect(res.statusCode).toBe(200);
    const spansDump = JSON.stringify(tracer.recentSpans(200));
    expect(spansDump).not.toContain(REDACTION_MARKER);
    expect(spansDump).not.toContain(question);
    const metricsText = (
      await app.inject({
        method: "GET",
        url: "/metrics",
        headers: { authorization: "Bearer test-metrics-token-fixed" },
      })
    ).body;
    expect(metricsText).not.toContain(REDACTION_MARKER);
    // 查询本身在 span 树上留下阶段节点（http 根 + 服务层子 span）
    const names = tracer.recentSpans(50).map((s) => s.name);
    expect(names).toContain("http.query");
    expect(names.some((n) => n.startsWith("query."))).toBe(true);
  });
});
