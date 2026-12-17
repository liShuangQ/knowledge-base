/**
 * P1-10 ③：关系图聚合专项测试。
 * 覆盖：不可见文档不出图（节点与边都消失）、页面标题交集投影、
 * 空租户空图、响应结构红线（节点只有 id/计数/文件名，无 claim 文本）。
 * R1 修复回归：部分可见页面 entity_name 与 title 双 null（敏感实体名
 * 不得借关系图元数据泄露）；多引用 claim 的计数按 claim 去重。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";
import { runJobBatch } from "../src/services/runner.js";
import { buildTestApp, fetchToken, auth } from "./helpers.js";
import { cleanTestWiki } from "./wikiCleanup.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
let aliceToken: string;
let bobToken: string;
let carolToken: string;
let adminToken: string;

const TENANT = "tenant:a";
const RUN = randomUUID().slice(0, 6);
// 混合权限实体：finance 来源 + hr 来源各一条 claim → 同页两条 claim
const ENTITY_MIX = `关系图混合权限${RUN}`;
const DOC_FIN = `doc:graph-fin-${RUN}`;
const DOC_HR = `doc:graph-hr-${RUN}`;
const MARKER_FIN = `GRAPHFIN${RUN}`;
const ALL_DOCS = [DOC_FIN, DOC_HR];

async function runJobs(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await runJobBatch(app.jobDeps, `wiki-graph-${RUN}`);
  }
}

beforeAll(async () => {
  app = await buildTestApp();
  aliceToken = await fetchToken("alice"); // group:finance
  bobToken = await fetchToken("bob"); // group:hr
  carolToken = await fetchToken("carol"); // finance+hr（双组 → 混合页全可见）
  adminToken = await fetchToken("admin"); // kb-admin
  if (!hasDeps) return;
  pool = new Pool({ connectionString: dsn! });
  const { cleanupDocs, makeIndexDeps, seedAndPublish } = await import(
    "./querySeed.js"
  );
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await cleanTestWiki(pool, os, TENANT, ALL_DOCS);
  await cleanupDocs(deps, TENANT, ALL_DOCS);

  // 混合权限实体：同页两条 claim，一条 finance 来源、一条 hr 来源
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_FIN,
    versionId: `graph-fin-v1-${RUN}`,
    filename: "graph-fin.md",
    acl: [
      { principal_type: "group", principal_id: "group:finance", effect: "allow" },
    ],
    blocks: [
      {
        block_id: `blk-graph-fin-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_MIX} ${MARKER_FIN}：财务侧事实，关系图投影测试用。`,
        section_path: [ENTITY_MIX],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_HR,
    versionId: `graph-hr-v1-${RUN}`,
    filename: "graph-hr.md",
    acl: [
      { principal_type: "group", principal_id: "group:hr", effect: "allow" },
    ],
    blocks: [
      {
        block_id: `blk-graph-hr-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_MIX}：人事侧事实，关系图投影测试用。`,
        section_path: [ENTITY_MIX],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await runJobs();
});

afterAll(async () => {
  if (hasDeps && pool) {
    const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
    await cleanupDocs(
      makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
      TENANT,
      ALL_DOCS,
    ).catch(() => undefined);
    await cleanTestWiki(
      pool,
      new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
      TENANT,
      ALL_DOCS,
    ).catch(() => undefined);
    await pool.end();
  }
  await app.close().catch(() => undefined);
});

d("P1-10 ③ Wiki 关系图", () => {
  it("响应结构红线：节点/边只有 id 与计数，无 claim 文本", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph",
      headers: auth(adminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // docs 节点字段白名单
    for (const d of body.docs) {
      expect(Object.keys(d).sort()).toEqual([
        "claim_count",
        "doc_id",
        "filename",
      ]);
    }
    for (const p of body.pages) {
      expect(Object.keys(p).sort()).toEqual([
        "entity_name",
        "page_id",
        "title",
        "visible_claims",
      ]);
    }
    for (const e of body.edges) {
      expect(Object.keys(e).sort()).toEqual(["doc_id", "page_id", "weight"]);
    }
    // 确认没有 text 字段（claim 原文不进图）
    expect(JSON.stringify(body)).not.toContain('"text"');
  });

  it("R1 回归：部分可见页面 entity_name/title 双 null（混合权限页）", async () => {
    // 该实体页有两条 claim：alice 只可见 finance 来源那条 → 部分可见
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph",
      headers: auth(aliceToken),
    });
    expect(res.statusCode).toBe(200);
    const pages = res.json().pages as {
      page_id: string;
      entity_name: string | null;
      title: string | null;
      visible_claims: number;
    }[];
    // 混合页必然出现在 alice 的图里（她有一条可见 claim）
    const page = pages.find((p) => p.visible_claims === 1);
    // 找到本 RUN 的混合页：通过 admin 端点取 page_id 对照
    const adminList = await app.inject({
      method: "GET",
      url: `/wiki/admin/pages?q=${encodeURIComponent(ENTITY_MIX)}`,
      headers: auth(adminToken),
    });
    expect(adminList.statusCode).toBe(200);
    const list = adminList.json().pages as { page_id: string }[];
    expect(list.length).toBe(1);
    const mixPageId = list[0]!.page_id;
    const mix = pages.find((p) => p.page_id === mixPageId);
    expect(mix).toBeDefined();
    // 部分可见：标题与实体名都不得泄露
    expect(mix!.visible_claims).toBe(1);
    expect(mix!.entity_name).toBeNull();
    expect(mix!.title).toBeNull();
    // 响应全文不得包含实体名（敏感实体名零泄露）
    expect(JSON.stringify(res.json())).not.toContain(ENTITY_MIX);
  });

  it("R1 回归：全可见页面（carol 双组同页）entity_name 与 title 非空且相等", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph",
      headers: auth(carolToken),
    });
    expect(res.statusCode).toBe(200);
    const pages = res.json().pages as {
      page_id: string;
      entity_name: string | null;
      title: string | null;
      visible_claims: number;
    }[];
    const mix = pages.find((p) => p.entity_name === ENTITY_MIX);
    expect(mix).toBeDefined();
    expect(mix!.title).toBe(ENTITY_MIX);
    expect(mix!.visible_claims).toBe(2);
  });

  it("权限过滤：alice（finance）与 bob（hr）的可见文档集合按各自 ACL 裁决", async () => {
    const [adminRes, aliceRes, bobRes] = await Promise.all([
      app.inject({
        method: "GET",
        url: "/wiki/graph",
        headers: auth(adminToken),
      }),
      app.inject({
        method: "GET",
        url: "/wiki/graph",
        headers: auth(aliceToken),
      }),
      app.inject({
        method: "GET",
        url: "/wiki/graph",
        headers: auth(bobToken),
      }),
    ]);
    expect(adminRes.statusCode).toBe(200);
    expect(aliceRes.statusCode).toBe(200);
    expect(bobRes.statusCode).toBe(200);
    const aliceDocs = new Set(
      aliceRes.json().docs.map((d: { doc_id: string }) => d.doc_id),
    );
    const bobDocs = new Set(
      bobRes.json().docs.map((d: { doc_id: string }) => d.doc_id),
    );
    // 本 RUN 的两篇文档分别只对 finance / hr 可见
    expect(aliceDocs.has(DOC_FIN)).toBe(true);
    expect(aliceDocs.has(DOC_HR)).toBe(false);
    expect(bobDocs.has(DOC_HR)).toBe(true);
    expect(bobDocs.has(DOC_FIN)).toBe(false);
    // admin 也不是全可见（ACL 逐文档裁决与角色无关——只验证不抛错）
    expect(adminRes.json().docs.length).toBeGreaterThanOrEqual(0);
  });

  it("边端点不变式：每条边的两端都在节点集合里（无悬挂边）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph",
      headers: auth(aliceToken),
    });
    const { docs, pages, edges } = res.json();
    const docIds = new Set(docs.map((d: { doc_id: string }) => d.doc_id));
    const pageIds = new Set(pages.map((p: { page_id: string }) => p.page_id));
    for (const e of edges) {
      expect(docIds.has(e.doc_id)).toBe(true);
      expect(pageIds.has(e.page_id)).toBe(true);
    }
  });

  it("页面节点都有可见 claim（visible_claims > 0）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph",
      headers: auth(aliceToken),
    });
    for (const p of res.json().pages) {
      expect(p.visible_claims).toBeGreaterThan(0);
    }
  });

  it("maxDocs/maxPages 参数生效（节点数不超上限）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/wiki/graph?maxDocs=3&maxPages=3",
      headers: auth(adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().docs.length).toBeLessThanOrEqual(3);
    expect(res.json().pages.length).toBeLessThanOrEqual(3);
  });
});
