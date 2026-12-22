/**
 * Step 9 Wiki 核心管线测试（make test-wiki）：真实 Keycloak + PG + OS。
 * 验收点（计划 Step 9）：
 * - DocumentPublished 后异步编译：低风险 claim 自动发布（active + OS 可检索），
 *   页面/claim/来源血缘/依赖边齐全；确定性 claim_id 使重放幂等；
 * - 高风险 claim（authority=policy）→ draft + 待审核；未审核页面不参与事实回答；
 * - 审核 approve → active 进检索；reject → deprecated 退出；
 * - Wiki 命中回查 raw：/query 响应 wiki_context 携带来源定位，
 *   证据仍全部来自原文 chunk（Wiki 不单独支撑事实引用）；
 * - 冲突检测：同编号不同数值 → 双方 conflict，退出事实回答并进失效视图。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";
import { runJobBatch } from "../src/services/runner.js";
import { cleanTestWiki } from "./wikiCleanup.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
let aliceToken: string;
let adminToken: string;
let bobToken: string;

const TENANT = "tenant:a";
const DOC_LOW = `doc:wiki-low-${randomUUID().slice(0, 6)}`;
const DOC_HIGH = `doc:wiki-high-${randomUUID().slice(0, 6)}`;
const DOC_CONF_A = `doc:wiki-ca-${randomUUID().slice(0, 6)}`;
const DOC_CONF_B = `doc:wiki-cb-${randomUUID().slice(0, 6)}`;
const ALL_DOCS = [DOC_LOW, DOC_HIGH, DOC_CONF_A, DOC_CONF_B];
const RUN = randomUUID().slice(0, 6);
// 实体名加纯中文后缀：与真实（provider 编译）页面隔离，避免同实体合并污染计数
const E_LOW = "差旅报销制度测试甲";
const E_HIGH = "保密管理制度测试甲";
const E_CONF = "费用标准测试甲";

const WORKER = `wiki-test-${RUN}`;

async function runJobs(): Promise<void> {
  // outbox 分发（version.published → wiki_compile_doc）与任务执行不在同一批：
  // 连跑三轮覆盖 分发→入队→编译 全链路
  for (let i = 0; i < 12; i++) {
    await runJobBatch(app.jobDeps, WORKER);
  }
}

interface QueryBody {
  query_id: string;
  mode: string;
  answer: string | null;
  evidence: { evidence_id: string; doc_id: string; version_id: string }[];
  wiki: {
    claim_id: string;
    page_id: string;
    entity_name: string;
    page_title: string | null;
    text: string;
    sources: { doc_id: string; version_id: string }[];
  }[];
  meta: { wiki_recalls: number };
}

async function ask(token: string, question: string) {
  const res = await app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as QueryBody;
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, adminToken, bobToken] = await Promise.all([
    fetchToken("alice"),
    fetchToken("admin"),
    fetchToken("bob"),
  ]);
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  // 只清本套件测试产物（mock 页面/本套件文档的 claim·任务·事件）——
  // 真实文档的 provider Wiki 保留（整租户清空曾误删真实数据，见 wikiCleanup.ts）
  await cleanTestWiki(pool, os, TENANT, ALL_DOCS);
  await cleanupDocs(deps, TENANT, ALL_DOCS);

  // 低风险文档：normal 权威 → claim 自动发布
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_LOW,
    versionId: `wiki-low-v1-${RUN}`,
    filename: "wiki-low.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-wiki-low-1-${RUN}`,
        type: "paragraph",
        text: `差旅报销制度 WIKI-LOW-${RUN}：一线城市住宿报销上限为每晚 550 元，超支部分自理。`,
        section_path: [E_LOW],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });

  // 高风险文档：authority=policy → claim 进人工审核（draft，不参与回答）
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_HIGH,
    versionId: `wiki-high-v1-${RUN}`,
    filename: "wiki-high.md",
    authority: "policy",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-wiki-high-1-${RUN}`,
        type: "paragraph",
        text: `保密管理制度 WIKI-HIGH-${RUN}：涉密文件的销毁必须双人复核并留存记录 10 年。`,
        section_path: [E_HIGH],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });

  // 冲突对照组：同实体同编号不同数值
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_CONF_A,
    versionId: `wiki-ca-v1-${RUN}`,
    filename: "wiki-ca.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-wiki-ca-1-${RUN}`,
        type: "paragraph",
        text: `费用标准 WIKI-CONF-${RUN}：市内交通报销上限为每次 300 元。`,
        section_path: [E_CONF],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });

  await runJobs();
});

afterAll(async () => {
  if (!hasDeps) return;
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  await cleanupDocs(makeIndexDeps(pool, os), TENANT, ALL_DOCS).catch(
    () => undefined,
  );
  await cleanTestWiki(pool, os, TENANT, ALL_DOCS).catch(() => undefined);
  await pool.end();
  await app.close();
});

d("Step 9：LLM Wiki 编译与审核管线", () => {
  it("低风险 claim 自动发布：页面/claim/血缘/依赖边齐全", async () => {
    const pages = await app.inject({
      method: "GET",
      url: `/wiki/admin/pages?q=${encodeURIComponent(E_LOW)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(pages.statusCode).toBe(200);
    const list = pages.json().pages as {
      page_id: string;
      entity_name: string;
      status: string;
      review_status: string;
      claim_counts: { active: number };
    }[];
    const page = list.find((p) => p.entity_name === E_LOW);
    expect(page).toBeDefined();
    expect(page!.status).toBe("published");
    expect(page!.review_status).toBe("auto_published");
    expect(page!.claim_counts.active).toBeGreaterThan(0);

    // 血缘：claim → 来源版本/block/chunk + 依赖边
    const lineage = await app.inject({
      method: "GET",
      url: `/wiki/pages/${encodeURIComponent(page!.page_id)}/lineage`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(lineage.statusCode).toBe(200);
    const lin = lineage.json() as {
      claims: {
        claim_id: string;
        state: string;
        review_status: string;
        sources: {
          doc_id: string;
          version_id: string;
          role: string;
          block_ids: string[];
          chunk_ids: string[];
        }[];
      }[];
      edges: { source_doc_id: string; target_type: string }[];
    };
    const claim = lin.claims.find((c) => c.state === "active");
    expect(claim).toBeDefined();
    expect(claim!.review_status).toBe("auto_published");
    expect(claim!.sources.length).toBeGreaterThan(0);
    expect(claim!.sources[0]!.doc_id).toBe(DOC_LOW);
    expect(claim!.sources[0]!.role).toBe("required");
    expect(claim!.sources[0]!.chunk_ids.length).toBeGreaterThan(0);
    expect(
      lin.edges.some(
        (e) => e.source_doc_id === DOC_LOW && e.target_type === "page",
      ),
    ).toBe(true);
  });

  it("确定性 claim_id：重复编译不产生重复 claim（幂等）", async () => {
    const before = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM wiki_claim
       WHERE tenant_id = $1 AND page_id IN (
         SELECT page_id FROM wiki_page WHERE tenant_id = $1 AND entity_name = $2)`,
      [TENANT, E_LOW],
    );
    // 手动再编译同一版本（重放路径）
    const trigger = await app.inject({
      method: "POST",
      url: "/wiki/recompile",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { doc_id: DOC_LOW },
    });
    expect(trigger.statusCode).toBe(200);
    await runJobs();
    const after = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM wiki_claim
       WHERE tenant_id = $1 AND page_id IN (
         SELECT page_id FROM wiki_page WHERE tenant_id = $1 AND entity_name = $2)`,
      [TENANT, E_LOW],
    );
    expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n));
  });

  it("高风险 claim（authority=policy）：draft + 待审核，不参与事实回答", async () => {
    const review = await app.inject({
      method: "GET",
      url: "/wiki/review",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(review.statusCode).toBe(200);
    const queue = review.json().queue as {
      claim_id: string;
      page_id: string;
      entity_name: string;
      risk: string;
      state: string;
      sources: { doc_id: string }[];
    }[];
    const high = queue.find((q) => q.entity_name === E_HIGH);
    expect(high).toBeDefined();
    expect(high!.risk).toBe("high");
    expect(high!.state).toBe("draft");
    expect(high!.sources[0]!.doc_id).toBe(DOC_HIGH);

    // draft claim 不进 /query 的 wiki 上下文（bob 无权限 finance，用 alice）
    const resp = await ask(
      aliceToken,
      `保密管理制度 WIKI-HIGH 涉密文件销毁双人复核要求`,
    );
    expect(resp.wiki.some((w) => w.entity_name === E_HIGH)).toBe(false);
  });

  it("审核 approve → active 进检索；wiki 命中回查 raw（证据来自原文）", async () => {
    const review = await app.inject({
      method: "GET",
      url: "/wiki/review",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const queue = review.json().queue as {
      claim_id: string;
      entity_name: string;
    }[];
    const high = queue.find((q) => q.entity_name === E_HIGH)!;

    const approve = await app.inject({
      method: "POST",
      url: `/wiki/review/${encodeURIComponent(high.claim_id)}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { decision: "approve", note: "制度核对无误" },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().state).toBe("active");

    // 现在该 claim 参与事实回答：wiki_context 出现且来源指向原文版本；
    // 证据仍来自 raw chunk（Wiki 不单独支撑事实引用）
    const resp = await ask(
      aliceToken,
      `保密管理制度 涉密文件销毁双人复核留存几年`,
    );
    const ctx = resp.wiki.find((w) => w.entity_name === E_HIGH);
    expect(ctx).toBeDefined();
    expect(ctx!.sources.length).toBeGreaterThan(0);
    expect(ctx!.sources[0]!.doc_id).toBe(DOC_HIGH);
    expect(resp.evidence.some((e) => e.doc_id === DOC_HIGH)).toBe(true);
    expect(resp.meta.wiki_recalls).toBeGreaterThan(0);

    // 审核记录落审计（kb-admin 动作可追溯）
    const audit = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM security_audit_log
       WHERE tenant_id = $1 AND action = 'wiki.review.decided' AND resource_id = $2`,
      [TENANT, high.claim_id],
    );
    expect(Number(audit.rows[0]!.n)).toBe(1);
  });

  it("冲突检测：同编号不同数值 → 双方 conflict 退出事实回答", async () => {
    // 先编 A（应为 active），再编 B（数值不同 → 双方 conflict）
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const { makeIndexDeps, seedAndPublish } = await import("./querySeed.js");
    const deps = makeIndexDeps(pool, os);
    await seedAndPublish(deps, {
      tenantId: TENANT,
      docId: DOC_CONF_B,
      versionId: `wiki-cb-v1-${RUN}`,
      filename: "wiki-cb.md",
      acl: [
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ],
      blocks: [
        {
          block_id: `blk-wiki-cb-1-${RUN}`,
          type: "paragraph",
          text: `费用标准 WIKI-CONF-${RUN}：市内交通报销上限为每次 500 元。`,
          section_path: [E_CONF],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    await runJobs();

    // 双方均 conflict：A（旧 active 被迁移）+ B（新 claim 直接 conflict）
    const states = await pool.query<{ claim_id: string; state: string }>(
      `SELECT c.claim_id, c.state FROM wiki_claim c
       JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
       WHERE c.tenant_id = $1 AND p.entity_name = $2`,
      [TENANT, E_CONF],
    );
    expect(states.rows.length).toBe(2);
    for (const row of states.rows) {
      expect(row.state).toBe("conflict");
    }

    // 冲突期间不参与事实回答（wiki 上下文无该实体）
    const resp = await ask(aliceToken, `费用标准 市内交通报销上限多少元`);
    expect(resp.wiki.some((w) => w.entity_name === E_CONF)).toBe(false);

    // 失效视图可见冲突项与原因码
    const invalidated = await app.inject({
      method: "GET",
      url: "/wiki/invalidated?state=conflict",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(invalidated.statusCode).toBe(200);
    const items = invalidated.json().claims as {
      entity_name: string;
      state: string;
      invalid_reason: string | null;
    }[];
    expect(items.filter((i) => i.entity_name === E_CONF).length).toBe(2);
    expect(items[0]!.invalid_reason).toBe("conflicting_sources");
  });

  it("普通用户页面投影：可见 claim 组装正文 + 标题（全可见页面）", async () => {
    const pages = await app.inject({
      method: "GET",
      url: "/wiki/pages",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(pages.statusCode).toBe(200);
    const list = pages.json().pages as {
      page_id: string;
      entity_name: string;
      title: string | null;
      visible_claims: number;
    }[];
    const page = list.find((p) => p.entity_name === E_LOW);
    expect(page).toBeDefined();
    expect(page!.visible_claims).toBeGreaterThan(0);
    // 单一来源（finance）页面对 alice 全可见 → 标题可见
    expect(page!.title).toBe(E_LOW);

    const detail = await app.inject({
      method: "GET",
      url: `/wiki/pages/${encodeURIComponent(page!.page_id)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(detail.statusCode).toBe(200);
    const proj = detail.json() as {
      claims: { text: string; sources: { doc_id: string }[] }[];
      title: string | null;
    };
    expect(proj.claims.length).toBeGreaterThan(0);
    expect(proj.claims[0]!.sources[0]!.doc_id).toBe(DOC_LOW);
    expect(proj.title).toBe(E_LOW);

    // bob（hr）对该页面零可见 claim → 页面 404
    const bobDetail = await app.inject({
      method: "GET",
      url: `/wiki/pages/${encodeURIComponent(page!.page_id)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobDetail.statusCode).toBe(404);
  });

  it("普通用户不能访问管理端 Wiki 接口（403）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/review",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(res.statusCode).toBe(403);
    const res2 = await app.inject({
      method: "GET",
      url: "/wiki/invalidated",
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(res2.statusCode).toBe(403);
  });

  it("深度查询可按需启用 Wiki：search_wiki 回查原文并进入证据账本", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        question: `差旅报销制度 ${E_LOW} 住宿报销上限`,
        strategy: "keyword",
        include_wiki: true,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      evidence: { doc_id: string; evidence_id: string }[];
      wiki: { entity_name: string }[];
      meta: {
        strategy: string;
        wiki_enabled: boolean;
        agent: { tools: string[] };
      };
    };
    expect(body.meta.strategy).toBe("keyword");
    expect(body.meta.wiki_enabled).toBe(true);
    expect(body.meta.agent.tools).toContain("search_wiki");
    expect(body.wiki.some((item) => item.entity_name === E_LOW)).toBe(true);
    expect(body.evidence.some((item) => item.doc_id === DOC_LOW)).toBe(true);
  });

  it("深度查询关闭 Wiki 辅助后不注册 search_wiki", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        question: `差旅报销制度 ${E_LOW} 住宿报销上限`,
        strategy: "auto",
        include_wiki: false,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      wiki: unknown[];
      meta: { wiki_enabled: boolean; agent: { tools: string[] } };
    };
    expect(body.meta.wiki_enabled).toBe(false);
    expect(body.meta.agent.tools).not.toContain("search_wiki");
    expect(body.wiki).toHaveLength(0);
  });

  it("普通查询关闭 Wiki 辅助后跳过 claim 召回与回查", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        question: `差旅报销制度 ${E_LOW} 住宿报销上限`,
        include_wiki: false,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      wiki: unknown[];
      meta: { wiki_enabled: boolean; wiki_recalls: number };
    };
    expect(body.meta.wiki_enabled).toBe(false);
    expect(body.meta.wiki_recalls).toBe(0);
    expect(body.wiki).toHaveLength(0);
  });
});
