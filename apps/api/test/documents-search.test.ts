/**
 * 文档全文检索（产品化 P0-3）。真实 PostgreSQL + OpenSearch，mock 嵌入代际（make test-documents-search）。
 *
 * 验证的是「与问答链路同一套安全结构」：
 * - 检索前置过滤：无权文档的 chunk 在打分之前就被排除，结果与响应里都不出现它；
 * - PDP 复核：token 里有这个主体、但被空间级拒绝挡住的文档不进结果（只靠 token 会漏）；
 * - 撤权并重算 token 之后搜不到；按相关度排序、筛选、放宽（AND → OR）、过短关键词 400。
 */
import { Client, Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenSearchClient } from "@kb/retrieval";
import { auth, buildTestApp, fetchToken } from "./helpers.js";
import { cleanupDocs, makeIndexDeps, seedAndPublish } from "./querySeed.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

const TENANT = "tenant:a";
const tag = Date.now().toString(36);
const FIN = {
  principal_type: "group",
  principal_id: "group:finance",
  effect: "allow",
};
const MARK_A = `检索标记甲${tag}`;
const MARK_B = `检索标记乙${tag}`;

d("文档全文检索（集成，make test-documents-search）", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let db: Client;
  let alice = "";
  let bob = "";
  let docA = "";
  let docB = "";
  let spaceId = "";

  async function search(
    token: string,
    query: Record<string, string | number>,
  ): Promise<{
    status: number;
    items: { doc_id: string }[];
    total: number;
    relaxed: boolean;
    body: string;
  }> {
    const qs = new URLSearchParams(
      Object.entries(query).map(([k, v]) => [k, String(v)] as [string, string]),
    );
    const res = await app.inject({
      method: "GET",
      url: `/documents/search?${qs.toString()}`,
      headers: auth(token),
    });
    const body = res.json() as {
      items?: { doc_id: string }[];
      total?: number;
      relaxed?: boolean;
    };
    return {
      status: res.statusCode,
      items: body.items ?? [],
      total: body.total ?? 0,
      relaxed: body.relaxed ?? false,
      body: res.body,
    };
  }

  beforeAll(async () => {
    if (!hasDeps) return;
    const { migrateWithLock } = await import("./helpers.js");
    await migrateWithLock();
    app = await buildTestApp();
    pool = new Pool({ connectionString: dsn });
    db = new Client({ connectionString: dsn });
    await db.connect();
    [alice, bob] = await Promise.all([fetchToken("alice"), fetchToken("bob")]);
    docA = `doc:srch-a-${tag}`;
    docB = `doc:srch-b-${tag}`;
    const aliceId = (
      await app.inject({ method: "GET", url: "/me", headers: auth(alice) })
    ).json().principal_id as string;
    const space = (
      await app.inject({
        method: "POST",
        url: "/spaces",
        headers: auth(alice), // alice 不是管理员：应当 403，换 admin 再建
        payload: { name: "x" },
      })
    ).statusCode;
    expect(space).toBe(403);
    const adminToken = await fetchToken("admin");
    spaceId = (
      (
        await app.inject({
          method: "POST",
          url: "/spaces",
          headers: auth(adminToken),
          payload: { name: `检索用例-${tag}` },
        })
      ).json() as { space: { space_id: string } }
    ).space.space_id;
    // 空间对 finance 允许、对 alice 拒绝：B 的 token 里有 alice，但 PDP 会拒
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/spaces/${encodeURIComponent(spaceId)}/acl`,
          headers: auth(adminToken),
          payload: {
            entries: [
              FIN,
              { principal_type: "user", principal_id: aliceId, effect: "deny" },
            ],
          },
        })
      ).statusCode,
    ).toBe(200);

    const deps = makeIndexDeps(
      pool,
      new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
    );
    await cleanupDocs(deps, TENANT, [docA, docB]);
    await seedAndPublish(deps, {
      tenantId: TENANT,
      docId: docA,
      versionId: `ver:srch-a-${tag}`,
      filename: "检索用例甲.md",
      acl: [FIN],
      blocks: [
        {
          block_id: `blk-srch-a-${tag}`,
          type: "paragraph",
          text: `差旅住宿报销上限 检索用例甲 ${MARK_A}：一线城市每晚 550 元。`,
          section_path: ["差旅"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    await seedAndPublish(deps, {
      tenantId: TENANT,
      docId: docB,
      versionId: `ver:srch-b-${tag}`,
      filename: "检索用例乙.md",
      acl: [{ principal_type: "user", principal_id: aliceId, effect: "allow" }],
      blocks: [
        {
          block_id: `blk-srch-b-${tag}`,
          type: "paragraph",
          text: `供应商准入评审周期 检索用例乙 ${MARK_B}：每年复核一次。`,
          section_path: ["采购"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/documents/${encodeURIComponent(docB)}/space`,
          headers: auth(adminToken),
          payload: { space_id: spaceId },
        })
      ).statusCode,
    ).toBe(200);
  }, 120_000);

  afterAll(async () => {
    if (!hasDeps) return;
    if (spaceId) {
      // 把文档移回默认空间后空间才是空的
      await db.query(
        `UPDATE source_document SET space_id = 'default' WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, docB],
      );
    }
    const deps = makeIndexDeps(
      pool,
      new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
    );
    await cleanupDocs(deps, TENANT, [docA, docB]).catch(() => undefined);
    if (spaceId) {
      const adminToken = await fetchToken("admin");
      await app.inject({
        method: "DELETE",
        url: `/spaces/${encodeURIComponent(spaceId)}`,
        headers: auth(adminToken),
      });
    }
    await db.end();
    await pool.end();
    await app.close();
  });

  /** 只保留本文件创建的两篇文档（共享租户里还有别的文档，它们是否出现不在本用例的断言范围内） */
  const mine = (items: { doc_id: string }[]) =>
    items.map((i) => i.doc_id).filter((id) => id === docA || id === docB);

  it("有权的文档搜得到；无权的搜不到，响应里也不出现它的内容", async () => {
    const a = await search(alice, { q: `检索用例甲 ${tag}` });
    expect(a.status).toBe(200);
    expect(mine(a.items)).toEqual([docA]);
    expect(a.relaxed).toBe(false);

    const b = await search(bob, { q: `检索用例甲 ${tag}` });
    expect(b.status).toBe(200);
    expect(mine(b.items)).toEqual([]);
    expect(b.body).not.toContain(MARK_A);
    expect(b.body).not.toContain(docA);
  });

  it("PDP 复核：token 里有调用方、但被空间级拒绝挡住的文档不进结果", async () => {
    const r = await search(alice, { q: `检索用例乙 ${tag}` });
    expect(mine(r.items)).toEqual([]);
    expect(r.body).not.toContain(MARK_B);
  });

  it("放宽：全部关键词没有命中时按任一关键词再查，并如实标记", async () => {
    const r = await search(alice, {
      q: `检索用例甲 ${tag} 供应商准入评审周期`,
    });
    expect(r.relaxed).toBe(true);
    // 共享租户里还有别的文档，放宽后的 OR 查询可能带出 alice 本来就可见的其它文档：只看本文件的两篇
    expect(mine(r.items)).toEqual([docA]);
    // 没有任何词命中：仍然是「没有结果」，不标记放宽
    // 「无命中」的关键词必须是别的文档不可能含有的单个记号：放宽查询按任一词匹配，
    // 含常用词（如「相关」）时，共享索引里其它文档命中任一词就会把 relaxed 置真
    const none = await search(alice, { q: "qzxwvutsrqponmlkjihg" });
    expect(mine(none.items)).toEqual([]);
    expect(none.relaxed).toBe(false);
  });

  it("套用列表筛选；分页在相关度序上进行", async () => {
    expect(
      (await search(alice, { q: `检索用例甲 ${tag}`, space_id: "default" }))
        .total,
    ).toBe(1);
    expect(
      (await search(alice, { q: `检索用例甲 ${tag}`, space_id: spaceId }))
        .total,
    ).toBe(0);
    expect(
      (await search(alice, { q: `检索用例甲 ${tag}`, family: "pdf" })).total,
    ).toBe(0);
    const page = await search(alice, {
      q: `检索用例甲 ${tag}`,
      limit: 1,
      offset: 1,
    });
    expect(mine(page.items)).toEqual([]);
    expect(page.total).toBe(1);
  });

  it("撤权并重算 token 之后搜不到", async () => {
    const { reindexDocAcl } = await import("@kb/retrieval");
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/documents/${encodeURIComponent(docA)}/acl`,
          headers: auth(alice),
          payload: { entries: [] },
        })
      ).statusCode,
    ).toBe(403); // alice 不是管理员，改不了
    // PDP 复核这一道不依赖 token：规则一撤，token 还没重算时就已经搜不到
    await db.query(
      `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, docA],
    );
    const before = await search(alice, { q: `检索用例甲 ${tag}` });
    expect(mine(before.items)).toEqual([]);
    expect(before.body).not.toContain(MARK_A);
    await reindexDocAcl(
      makeIndexDeps(
        pool,
        new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
      ),
      { tenantId: TENANT, docId: docA },
    );
    const after = await search(alice, { q: `检索用例甲 ${tag}` });
    expect(mine(after.items)).toEqual([]);
  });

  it("关键词过短 400；未认证 401", async () => {
    expect((await search(alice, { q: "a" })).status).toBe(400);
    const res = await app.inject({
      method: "GET",
      url: "/documents/search?q=abc",
    });
    expect(res.statusCode).toBe(401);
  });
});
