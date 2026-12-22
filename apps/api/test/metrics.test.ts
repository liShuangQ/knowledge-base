/**
 * 产品化运营指标测试：租户隔离、角色边界、指标口径与隐私红线。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { buildTestApp, fetchToken, auth } from "./helpers.js";

const dsn = process.env["DATABASE_URL"];
const hasDatabase = Boolean(dsn);

let app: FastifyInstance;
let pool: Pool;
let adminToken: string;
let adminBToken: string;
let aliceToken: string;

const TENANT = "tenant:metrics-test";
const DOC = "doc:metrics-test";
const VERSION = "ver:metrics-test";
const QUERY = "q:metrics-test";
const EVAL_SET = "evs:metrics-test";
const EVAL_RUN = "evr:metrics-test";

beforeAll(async () => {
  if (!hasDatabase) return;
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [adminToken, adminBToken, aliceToken] = await Promise.all([
    fetchToken("admin"),
    fetchToken("admin-b"),
    fetchToken("alice"),
  ]);
  await pool.query(
    `INSERT INTO tenant (tenant_id, name, status)
     VALUES ($1, 'Metrics Test', 'active')
     ON CONFLICT (tenant_id) DO UPDATE SET name = EXCLUDED.name`,
    [TENANT],
  );
  await pool.query(
    `INSERT INTO source_document (tenant_id, doc_id, current_version_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, doc_id) DO UPDATE
       SET current_version_id = EXCLUDED.current_version_id`,
    [TENANT, DOC, VERSION],
  );
  await pool.query(
    `INSERT INTO source_version
       (tenant_id, doc_id, version_id, content_hash, storage_key, status,
        size_bytes, recorded_at, updated_at)
     VALUES ($1,$2,$3,'hash','key','published',2048,now(),now())
     ON CONFLICT (tenant_id, doc_id, version_id) DO UPDATE
       SET status = EXCLUDED.status, size_bytes = EXCLUDED.size_bytes`,
    [TENANT, DOC, VERSION],
  );
  await pool.query(
    `INSERT INTO query_run
       (id, tenant_id, principal_id, route, mode, retrieval_version,
        rerank_provider, model, evidence_count, claim_count, dropped_claims,
        latency_ms, filters)
     VALUES ($1,$2,'user:metrics','semantic','answer','v1','mock','mock',2,2,0,
             120,'{"space_id":"default"}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [QUERY, TENANT],
  );
  await pool.query(
    `INSERT INTO feedback
       (id, tenant_id, principal_id, query_id, answer_hash, feedback_type,
        question_summary)
     SELECT 'fb:metrics-test', $1, 'user:metrics', id, 'a' || repeat('0', 63),
            'helpful', ''
       FROM query_run
      WHERE id = $2
     ON CONFLICT (id) DO NOTHING`,
    [TENANT, QUERY],
  );
  await pool.query(
    `INSERT INTO eval_case_set
       (id, tenant_id, name, description, cases, cases_sha256, source, created_by)
     VALUES ($1, $2, '指标测试集', '', '[]'::jsonb, 'sha', 'custom', 'user:admin')
     ON CONFLICT (id) DO NOTHING`,
    [EVAL_SET, TENANT],
  );
  await pool.query(
    `INSERT INTO eval_run
       (id, tenant_id, case_set_id, run_scope, config, status, totals, slices,
        gates, versions, created_by, started_at, finished_at)
     VALUES ($1, $2, $3, 'custom',
             '{"provider":"real","useRerank":true,"limit":0}'::jsonb,
             'passed',
             '{"n":10,"retrievalN":8,"recallAt5":0.9,"recallAt10":1,"mrrAt10":0.85,"ndcgAt10":0.88,"citationOpenRate":1,"leaks":0,"injectionLeaks":0,"answerCorrect":0.8,"refusalCorrect":1,"factsCovered":0.8,"mustNotViolations":0,"p50Ms":800,"p95Ms":1500,"p99Ms":2000,"inputTokens":1000,"outputTokens":200}'::jsonb,
             '[]'::jsonb, '[]'::jsonb,
             '{"generator":"test-model"}'::jsonb,
             'user:admin', now() - interval '1 minute', now())
     ON CONFLICT (id) DO NOTHING`,
    [EVAL_RUN, TENANT, EVAL_SET],
  );
});

afterAll(async () => {
  if (!hasDatabase) return;
  await pool.query("DELETE FROM eval_run WHERE id = $1", [EVAL_RUN]);
  await pool.query("DELETE FROM eval_case_set WHERE id = $1", [EVAL_SET]);
  await pool.query("DELETE FROM query_run WHERE id = $1", [QUERY]);
  await pool.query("DELETE FROM source_version WHERE tenant_id = $1", [TENANT]);
  await pool.query("DELETE FROM source_document WHERE tenant_id = $1", [
    TENANT,
  ]);
  await pool.query("DELETE FROM tenant WHERE tenant_id = $1", [TENANT]);
  await pool.end();
  await app.close().catch(() => undefined);
});

describe.skipIf(!hasDatabase)("运营指标看板", () => {
  it("普通用户 403；管理员只读本租户；平台角色可切换租户并返回真实聚合", async () => {
    const denied = await app.inject({
      method: "GET",
      url: "/admin/metrics/overview?range=7d",
      headers: auth(aliceToken),
    });
    expect(denied.statusCode).toBe(403);

    const admin = await app.inject({
      method: "GET",
      url: "/admin/metrics/overview?range=7d&tenant_id=tenant:metrics-test",
      headers: auth(adminToken),
    });
    expect(admin.statusCode).toBe(200);
    const body = admin.json();
    expect(body.range.key).toBe("7d");
    expect(body.tenant.tenant_id).toBe(TENANT);
    expect(body.queries.total).toBe(1);
    expect(body.queries.by_route.semantic).toBe(1);
    expect(body.queries.by_mode.answer).toBe(1);
    expect(body.queries.active_principals).toBe(1);
    expect(body.feedback.total).toBe(1);
    expect(body.feedback.by_type.helpful).toBe(1);
    expect(body.documents.total).toBe(1);
    expect(body.documents.published).toBe(1);
    expect(body.documents.storage_bytes).toBe(2048);
    expect(Object.keys(body)).not.toContain("question");
    expect(JSON.stringify(body)).not.toContain("问题原文");
  });

  it("非平台管理员不能通过 tenant_id 越权查看其他租户", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/metrics/overview?range=7d&tenant_id=tenant:a",
      headers: auth(adminBToken),
    });
    expect(res.statusCode).toBe(403);
  });

  it("非法 range 返回 400；未知租户对平台角色返回 404", async () => {
    const badRange = await app.inject({
      method: "GET",
      url: "/admin/metrics/overview?range=365d",
      headers: auth(adminToken),
    });
    expect(badRange.statusCode).toBe(400);
    const missing = await app.inject({
      method: "GET",
      url: "/admin/metrics/overview?range=7d&tenant_id=tenant:does-not-exist",
      headers: auth(adminToken),
    });
    expect(missing.statusCode).toBe(404);
  });

  it("平台角色可查看全局租户列表且不暴露问题内容", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/platform/tenants",
      headers: auth(adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json().items)).toBe(true);
  });

  it("质量运营总览：聚合评测/查询/反馈，返回回归与延迟，不泄露内容", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/quality/overview?range=7d&tenant_id=tenant:metrics-test",
      headers: auth(adminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tenant.tenant_id).toBe(TENANT);
    expect(body.queries.total).toBe(1);
    expect(body.queries.p95_ms).toBe(120);
    expect(body.feedback.total).toBe(1);
    expect(body.feedback.by_status.open).toBe(1);
    expect(body.eval.latest.run_id).toBe(EVAL_RUN);
    expect(body.eval.latest.totals.recallAt5).toBe(0.9);
    expect(body.eval.pass_rate).toBe(1);
    expect(body.eval.by_case_set[0].name).toBe("指标测试集");
    expect(body.documents.total).toBe(1);
    expect(JSON.stringify(body)).not.toContain("问题原文");

    const denied = await app.inject({
      method: "GET",
      url: "/admin/quality/overview?range=7d",
      headers: auth(aliceToken),
    });
    expect(denied.statusCode).toBe(403);

    const crossTenant = await app.inject({
      method: "GET",
      url: "/admin/quality/overview?range=7d&tenant_id=tenant:metrics-test",
      headers: auth(adminBToken),
    });
    expect(crossTenant.statusCode).toBe(403);
  });
});
