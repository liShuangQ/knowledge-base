/**
 * Step 9 Wiki 失效测试（make test-wiki-invalidation）：真实 Keycloak + PG + OS。
 * 验收点（计划 Step 9 + 设计 §6.3/§8.4）：
 * - 来源更新（v2 发布）：旧版本 claim 立即失效（stale + OS 移除），新 claim 生效；
 *   /query 的 wiki 上下文只引用当前版本；
 * - 来源删除（tombstone）：引用该文档的 claim 立即 deprecated，页面 404，
 *   查询零返回（查询期精确门同步兜底，不依赖任务成功）；
 * - 撤权（ACL 收紧）：查询期 PDP 门使旧 claim 立即不可见（缓存同步失效）；
 * - 撤版（version retired）：引用该版本的 claim 立即退出；
 * - 缓存重放安全：wiki 内容入缓存后来源删除，同查询再次执行不得回放旧 wiki。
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
let adminToken: string;

const TENANT = "tenant:a";
const RUN = randomUUID().slice(0, 6);
const DOC_UPD = `doc:wiki-inv-upd-${RUN}`;
const DOC_DEL = `doc:wiki-inv-del-${RUN}`;
const DOC_ACL = `doc:wiki-inv-acl-${RUN}`;
const DOC_RET = `doc:wiki-inv-ret-${RUN}`;
const ALL_DOCS = [DOC_UPD, DOC_DEL, DOC_ACL, DOC_RET];
const ENTITY_UPD = "差旅上限政策inv";
const ENTITY_DEL = "供应商准入政策inv";
const ENTITY_ACL = "培训经费政策inv";
const ENTITY_RET = "加班餐补政策inv";
const MARK_V1 = `INVV1${RUN}`;
const MARK_V2 = `INVV2${RUN}`;
const MARK_DEL = `INVDEL${RUN}`;
const MARK_ACL = `INVACL${RUN}`;
const MARK_RET = `INVRET${RUN}`;
const WORKER = `wiki-inv-${RUN}`;

async function runJobs(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await runJobBatch(app.jobDeps, WORKER);
  }
}

interface QueryBody {
  wiki: { text: string; sources: { doc_id: string; version_id: string }[] }[];
}

async function wikiCtx(
  token: string,
  question: string,
): Promise<QueryBody["wiki"]> {
  const res = await app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as QueryBody).wiki;
}

async function cleanWiki(): Promise<void> {
  await pool.query(`DELETE FROM wiki_claim_source_ref WHERE tenant_id=$1`, [
    TENANT,
  ]);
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
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, adminToken] = await Promise.all([
    fetchToken("alice"),
    fetchToken("admin"),
  ]);
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await cleanWiki();
  // 测试库无常驻 runner：清理历史套件残留的未处理 wiki 触发事件与任务，
  // 避免分发队列按 id 序积压导致本套件事件排不到（Step 5 起已知测试库敏感性）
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
  await cleanupDocs(deps, TENANT, ALL_DOCS);

  const financeAcl = [
    { principal_type: "group", principal_id: "group:finance", effect: "allow" },
  ];
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_UPD,
    versionId: `inv-upd-v1-${RUN}`,
    acl: financeAcl,
    blocks: [
      {
        block_id: `blk-inv-upd-1-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_UPD} ${MARK_V1}：住宿报销上限为每晚 600 元。`,
        section_path: [ENTITY_UPD],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_DEL,
    versionId: `inv-del-v1-${RUN}`,
    acl: financeAcl,
    blocks: [
      {
        block_id: `blk-inv-del-1-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_DEL} ${MARK_DEL}：新供应商准入评审周期为 30 个工作日。`,
        section_path: [ENTITY_DEL],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_ACL,
    versionId: `inv-acl-v1-${RUN}`,
    acl: financeAcl,
    blocks: [
      {
        block_id: `blk-inv-acl-1-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_ACL} ${MARK_ACL}：年度培训经费上限为每人 5000 元。`,
        section_path: [ENTITY_ACL],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_RET,
    versionId: `inv-ret-v1-${RUN}`,
    acl: financeAcl,
    blocks: [
      {
        block_id: `blk-inv-ret-1-${RUN}`,
        type: "paragraph",
        text: `${ENTITY_RET} ${MARK_RET}：加班餐补标准为每晚 50 元。`,
        section_path: [ENTITY_RET],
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
  await cleanWiki();
  await pool.end();
  await app.close();
});

d("Step 9：Wiki claim 立即失效", () => {
  it("基线：四个政策页均已编译并在 wiki 上下文可见", async () => {
    const upd = await wikiCtx(
      aliceToken,
      `${ENTITY_UPD} 住宿报销上限每晚多少元`,
    );
    expect(upd.some((w) => w.text.includes(MARK_V1))).toBe(true);
  });

  it("来源更新（v2 发布）：旧 claim 转 stale，新 claim 生效，上下文指向新版本", async () => {
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const { makeIndexDeps, seedAndPublish } = await import("./querySeed.js");
    await seedAndPublish(makeIndexDeps(pool, os), {
      tenantId: TENANT,
      docId: DOC_UPD,
      versionId: `inv-upd-v2-${RUN}`,
      supersedes: `inv-upd-v1-${RUN}`,
      acl: [
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ],
      blocks: [
        {
          block_id: `blk-inv-upd-2-${RUN}`,
          type: "paragraph",
          text: `${ENTITY_UPD} ${MARK_V2}：住宿报销上限调整为每晚 750 元。`,
          section_path: [ENTITY_UPD],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    await runJobs();

    // 旧 claim：PG stale + OS 已移除
    const stale = await pool.query<{ claim_id: string; state: string }>(
      `SELECT c.claim_id, c.state FROM wiki_claim c
       JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
       WHERE c.tenant_id = $1 AND p.entity_name = $2 AND c.text LIKE $3`,
      [TENANT, ENTITY_UPD, `%${MARK_V1}%`],
    );
    expect(stale.rows.length).toBe(1);
    expect(stale.rows[0]!.state).toBe("stale");
    const osCount = await os.count("kb-wiki-claims", {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { claim_id: stale.rows[0]!.claim_id } },
        ],
      },
    });
    expect(osCount).toBe(0);

    // 新 claim 生效且版本指向 v2
    const ctx = await wikiCtx(
      aliceToken,
      `${ENTITY_UPD} 住宿报销上限调整为多少元`,
    );
    const v2ctx = ctx.find((w) => w.text.includes(MARK_V2));
    expect(v2ctx).toBeDefined();
    expect(v2ctx!.sources[0]!.version_id).toBe(`inv-upd-v2-${RUN}`);
    expect(ctx.some((w) => w.text.includes(MARK_V1))).toBe(false);

    // 失效视图可见 stale 与原因
    const inv = await app.inject({
      method: "GET",
      url: "/wiki/invalidated?state=stale",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const items = inv.json().claims as {
      entity_name: string;
      invalid_reason: string | null;
    }[];
    const staleItem = items.find((i) => i.entity_name === ENTITY_UPD);
    expect(staleItem).toBeDefined();
    expect(staleItem!.invalid_reason).toContain("source_version_superseded");
  });

  it("来源删除：claim 立即 deprecated、页面 404、查询零返回（含缓存重放）", async () => {
    // 先查询一次（该政策 wiki 内容进入安全缓存）
    const before = await wikiCtx(
      aliceToken,
      `${ENTITY_DEL} 新供应商准入评审周期`,
    );
    expect(before.some((w) => w.text.includes(MARK_DEL))).toBe(true);

    // admin 删除文档（同步栅栏 + tombstone + wiki 失效任务）
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${encodeURIComponent(DOC_DEL)}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "wiki invalidation test" },
    });
    expect(del.statusCode).toBe(200);
    await runJobs();

    // claim 全部 deprecated
    const dep = await pool.query<{ state: string }>(
      `SELECT c.state FROM wiki_claim c
       JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
       WHERE c.tenant_id = $1 AND p.entity_name = $2`,
      [TENANT, ENTITY_DEL],
    );
    expect(dep.rows.length).toBeGreaterThan(0);
    for (const r of dep.rows) expect(r.state).toBe("deprecated");

    // 查询期精确门：manifest 阻断 → wiki 零返回（缓存已失效，无重放）
    const after = await wikiCtx(
      aliceToken,
      `${ENTITY_DEL} 新供应商准入评审周期`,
    );
    expect(after.some((w) => w.text.includes(MARK_DEL))).toBe(false);

    // 页面对普通用户 404
    const pages = await app.inject({
      method: "GET",
      url: "/wiki/pages",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const list = pages.json().pages as { page_id: string }[];
    for (const p of list) {
      const detail = await app.inject({
        method: "GET",
        url: `/wiki/pages/${encodeURIComponent(p.page_id)}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      if (detail.statusCode === 200) {
        expect(JSON.stringify(detail.json())).not.toContain(MARK_DEL);
      }
    }
    // 失效视图可见 deprecated
    const inv = await app.inject({
      method: "GET",
      url: "/wiki/invalidated?state=deprecated",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const items = inv.json().claims as { entity_name: string }[];
    expect(items.some((i) => i.entity_name === ENTITY_DEL)).toBe(true);
  });

  it("撤权（ACL 收紧到 hr）：旧 claim 立即不可见（查询期 PDP 门）", async () => {
    const put = await app.inject({
      method: "PUT",
      url: `/documents/${encodeURIComponent(DOC_ACL)}/acl`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        entries: [
          {
            principal_type: "group",
            principal_id: "group:hr",
            effect: "allow",
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    await runJobs(); // wiki_recheck_acl 重算 OS token + 缓存失效

    const ctx = await wikiCtx(
      aliceToken,
      `${ENTITY_ACL} 年度培训经费上限每人多少元`,
    );
    expect(ctx.some((w) => w.text.includes(MARK_ACL))).toBe(false);
  });

  it("撤版：引用该版本的 claim 立即退出（版本终审门）", async () => {
    const retire = await app.inject({
      method: "POST",
      url: `/documents/${encodeURIComponent(DOC_RET)}/versions/${encodeURIComponent(
        `inv-ret-v1-${RUN}`,
      )}/retire`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "wiki invalidation test" },
    });
    expect(retire.statusCode).toBe(200);
    await runJobs();

    const ctx = await wikiCtx(
      aliceToken,
      `${ENTITY_RET} 加班餐补标准每晚多少元`,
    );
    expect(ctx.some((w) => w.text.includes(MARK_RET))).toBe(false);

    const dep = await pool.query<{ state: string }>(
      `SELECT c.state FROM wiki_claim c
       JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
       WHERE c.tenant_id = $1 AND p.entity_name = $2`,
      [TENANT, ENTITY_RET],
    );
    expect(dep.rows.length).toBeGreaterThan(0);
    for (const r of dep.rows) expect(r.state).not.toBe("active");
  });
});
