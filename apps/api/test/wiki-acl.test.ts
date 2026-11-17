/**
 * Step 9 Wiki 权限矩阵测试（make test-wiki-acl）：真实 Keycloak + PG + OS。
 * 验收点（计划 Step 9 + 设计 §6.3）：
 * - 混合 ACL 页面（同实体页内 finance/hr 来源 claim 并存）：
 *   bob（hr）命中可见 claim 不会带出页面其他不可见内容（finance claim 整条不出现）；
 * - 页面标题/摘要为**交集投影**：部分可见时 title=null（敏感实体名不借元数据泄露）；
 * - carol（finance+hr）全可见 → 标题可见；
 * - /query：bob 的 wiki_context 与响应全文不含 finance 专属标记（越权零泄露）；
 * - OS 侧 claim 索引以 claim 为单元（无页面全文文档）。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";
import { runJobBatch } from "../src/services/runner.js";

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
const ENTITY = "混合权限政策";
const DOC_FIN = `doc:wiki-acl-fin-${RUN}`;
const DOC_HR = `doc:wiki-acl-hr-${RUN}`;
const MARKER_FIN = `FINWIKI${RUN}`;
const MARKER_HR = `HRWIKI${RUN}`;
const ALL_DOCS = [DOC_FIN, DOC_HR];

async function runJobs(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await runJobBatch(app.jobDeps, `wiki-acl-${RUN}`);
  }
}

interface WikiCtx {
  claim_id: string;
  page_id: string;
  entity_name: string;
  page_title: string | null;
  text: string;
}

async function ask(token: string, question: string) {
  const res = await app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as {
    query_id: string;
    mode: string;
    answer: string | null;
    evidence: { doc_id: string }[];
    wiki: WikiCtx[];
    gaps: string[];
    claims: { text: string }[];
  };
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, bobToken, carolToken, adminToken] = await Promise.all([
    fetchToken("alice"),
    fetchToken("bob"),
    fetchToken("carol"),
    fetchToken("admin"),
  ]);
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await pool.query(`DELETE FROM wiki_claim_source_ref WHERE tenant_id=$1`, [
    TENANT,
  ]);
  // 测试库无常驻 runner：清理历史套件残留的未处理 wiki 触发事件与任务
  await pool.query(
    `DELETE FROM outbox WHERE processed_at IS NULL AND event_type IN
       ('version.published','document.tombstoned','version.retired','acl.replaced')`,
  );
  await pool.query(
    `DELETE FROM job WHERE job_type LIKE 'wiki_%' AND status <> 'succeeded'`,
  );
  // OS wiki 索引同步清理（PG 已清；OS 残留会让 claim 计数/检索断言跨轮漂移）
  const { recreateWikiIndex } = await import("@kb/retrieval");
  await recreateWikiIndex(
    new (await import("@kb/retrieval")).OpenSearchClient(
      process.env["OPENSEARCH_NODE"]!,
    ),
  );
  await pool.query(`DELETE FROM wiki_dependency_edge WHERE tenant_id=$1`, [
    TENANT,
  ]);
  await pool.query(`DELETE FROM wiki_review_decision WHERE tenant_id=$1`, [
    TENANT,
  ]);
  await pool.query(`DELETE FROM wiki_claim WHERE tenant_id=$1`, [TENANT]);
  await pool.query(`DELETE FROM wiki_page WHERE tenant_id=$1`, [TENANT]);
  await pool.query(
    `DELETE FROM outbox WHERE tenant_id=$1 AND event_type LIKE 'wiki.%'`,
    [TENANT],
  );
  await pool.query(
    `DELETE FROM job WHERE tenant_id=$1 AND job_type LIKE 'wiki_%'`,
    [TENANT],
  );
  await cleanupDocs(deps, TENANT, ALL_DOCS);

  // 同实体两文档、不同组 ACL → 同一页面内混合权限 claim
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_FIN,
    versionId: `wiki-acl-fin-v1-${RUN}`,
    filename: "wiki-acl-fin.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-wiki-acl-fin-${RUN}`,
        type: "paragraph",
        text: `${ENTITY} ${MARKER_FIN}：高管差旅专项额度为每年 120000 元，仅财务组复核。`,
        section_path: [ENTITY],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_HR,
    versionId: `wiki-acl-hr-v1-${RUN}`,
    filename: "wiki-acl-hr.md",
    acl: [
      { principal_type: "group", principal_id: "group:hr", effect: "allow" },
    ],
    blocks: [
      {
        block_id: `blk-wiki-acl-hr-${RUN}`,
        type: "paragraph",
        text: `${ENTITY} ${MARKER_HR}：全员年度体检套餐标准为每人 800 元，由人事组安排。`,
        section_path: [ENTITY],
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
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    ALL_DOCS,
  ).catch(() => undefined);
  await pool.query(`DELETE FROM wiki_claim WHERE tenant_id=$1`, [TENANT]);
  await pool.query(`DELETE FROM wiki_claim_source_ref WHERE tenant_id=$1`, [
    TENANT,
  ]);
  await pool.query(`DELETE FROM wiki_dependency_edge WHERE tenant_id=$1`, [
    TENANT,
  ]);
  await pool.query(`DELETE FROM wiki_review_decision WHERE tenant_id=$1`, [
    TENANT,
  ]);
  await pool.query(`DELETE FROM wiki_page WHERE tenant_id=$1`, [TENANT]);
  await pool.query(
    `DELETE FROM outbox WHERE tenant_id=$1 AND event_type LIKE 'wiki.%'`,
    [TENANT],
  );
  await pool.query(
    `DELETE FROM job WHERE tenant_id=$1 AND job_type LIKE 'wiki_%'`,
    [TENANT],
  );
  await pool.end();
  await app.close();
});

d("Step 9：Wiki claim 级权限与页面投影", () => {
  it("混合 ACL 页面编译为单页两条 claim（各自必需来源）", async () => {
    const pages = await app.inject({
      method: "GET",
      url: `/wiki/admin/pages?q=${encodeURIComponent(ENTITY)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(pages.statusCode).toBe(200);
    const list = pages.json().pages as {
      page_id: string;
      claim_counts: { active: number };
    }[];
    expect(list.length).toBe(1);
    expect(list[0]!.claim_counts.active).toBe(2);
  });

  it("bob（hr）：命中可见 claim 不带出不可见内容；标题/实体名交集投影为 null", async () => {
    // 管理端先取 page_id（admin 全量视图）
    const adminPages = await app.inject({
      method: "GET",
      url: `/wiki/admin/pages?q=${encodeURIComponent(ENTITY)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const adminList = adminPages.json().pages as { page_id: string }[];
    expect(adminList.length).toBe(1);
    const pageId = adminList[0]!.page_id;

    const pages = await app.inject({
      method: "GET",
      url: `/wiki/pages`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(pages.statusCode).toBe(200);
    const list = pages.json().pages as {
      page_id: string;
      entity_name: string | null;
      title: string | null;
      visible_claims: number;
      total_active_claims: number;
    }[];
    const page = list.find((p) => p.page_id === pageId);
    expect(page).toBeDefined();
    expect(page!.visible_claims).toBe(1);
    expect(page!.total_active_claims).toBe(2);
    // 部分可见 → 标题与实体名字段都不得泄露（claim 文本自带实体名属正常；
    // 投影防的是 claim 之外的元数据通道）
    expect(page!.title).toBeNull();
    expect(page!.entity_name).toBeNull();

    const detail = await app.inject({
      method: "GET",
      url: `/wiki/pages/${encodeURIComponent(pageId)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(detail.statusCode).toBe(200);
    const body = JSON.stringify(detail.json());
    // 可见 claim 在场；finance claim 整条不出现（不是打码，是整条缺席）
    expect(body).toContain(MARKER_HR);
    expect(body).not.toContain(MARKER_FIN);
    const proj = detail.json() as {
      title: string | null;
      summary: string | null;
      entity_name: string | null;
    };
    expect(proj.title).toBeNull();
    expect(proj.summary).toBeNull();
    expect(proj.entity_name).toBeNull();
  });

  it("alice（finance）：只见 finance claim；carol（双组）：全可见含标题", async () => {
    const adminPages = await app.inject({
      method: "GET",
      url: `/wiki/admin/pages?q=${encodeURIComponent(ENTITY)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const pageId = (adminPages.json().pages as { page_id: string }[])[0]!
      .page_id;

    const alicePages = await app.inject({
      method: "GET",
      url: "/wiki/pages",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const aPage = (
      alicePages.json().pages as {
        page_id: string;
        title: string | null;
        entity_name: string | null;
      }[]
    ).find((p) => p.page_id === pageId);
    expect(aPage).toBeDefined();
    expect(aPage!.title).toBeNull(); // alice 看不到 hr claim → 同样部分可见
    expect(aPage!.entity_name).toBeNull();

    const carolPages = await app.inject({
      method: "GET",
      url: "/wiki/pages",
      headers: { authorization: `Bearer ${carolToken}` },
    });
    const cPage = (
      carolPages.json().pages as {
        page_id: string;
        title: string | null;
        visible_claims: number;
      }[]
    ).find((p) => p.page_id === pageId);
    expect(cPage).toBeDefined();
    expect(cPage!.visible_claims).toBe(2);
    expect(cPage!.title).toBe(ENTITY); // 全可见 → 标题可见
  });

  it("/query：bob 的 wiki_context 只含 hr claim，响应全文零 finance 泄露", async () => {
    const resp = await ask(bobToken, `${ENTITY} 体检套餐标准每人多少元`);
    const ctx = resp.wiki.filter((w) => w.entity_name === ENTITY);
    expect(ctx.length).toBe(1);
    expect(ctx[0]!.text).toContain(MARKER_HR);
    // 全文扫描（答案/claim/gap/证据/证据摘录都不含 finance 标记）
    expect(JSON.stringify(resp)).not.toContain(MARKER_FIN);
    // 回查 raw：bob 的证据不得来自 finance 文档（他有权查看的其他文档在场属正常——
    // 开发库存在历史套件残留文档，断言只守零越权边界）
    for (const e of resp.evidence) {
      expect(e.doc_id).not.toBe(DOC_FIN);
    }
  });

  it("/query：alice 问 finance 议题只见 finance claim（OS 预过滤+精确门）", async () => {
    const resp = await ask(aliceToken, `${ENTITY} 高管差旅专项额度每年多少元`);
    const ctx = resp.wiki.filter((w) => w.entity_name === ENTITY);
    expect(ctx.length).toBe(1);
    expect(ctx[0]!.text).toContain(MARKER_FIN);
    expect(JSON.stringify(resp)).not.toContain(MARKER_HR);
  });

  it("OS 索引单元为 claim：不存在页面全文文档（防聚合泄露）", async () => {
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const count = await os.count("kb-wiki-claims", {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { "entity_name.raw": ENTITY } },
        ],
      },
    });
    expect(count).toBe(2); // claim 文档数 = 2；页面本身不进索引
  });
});
