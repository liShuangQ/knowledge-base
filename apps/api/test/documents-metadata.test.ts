/**
 * 文档标签与自定义元数据（产品化 P0-3 的最小集）。需要 make up：Keycloak + PostgreSQL。
 *
 * 验证：整体替换标签（规范化：去空白、去重）、按标签筛选、元数据补丁（合并 / null 删除）、
 * 各种上限与非法输入 → 400 且什么都不改、非管理员 403、不存在的文档 404、审计只记条数。
 * 只动本文件创建的对象（唯一后缀，afterAll 按精确 ID 清理）。
 */
import { Client } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_META, MAX_TAGS } from "../src/services/documentMetadata.js";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";

const TENANT = "tenant:a";
const tag = Date.now().toString(36);
const DOC = `doc:meta-${tag}`;
const d = hasDatabase ? describe : describe.skip;
type Body = Record<string, unknown>;

d("文档标签与自定义元数据（集成，产品化 P0-3）", () => {
  let app: FastifyInstance;
  let db: Client;
  let admin = "";
  let alice = "";

  async function api(
    method: "GET" | "POST" | "PATCH",
    url: string,
    token?: string,
    payload?: Body,
  ): Promise<{ status: number; body: Body }> {
    const res = await app.inject({
      method,
      url,
      headers: token ? auth(token) : {},
      ...(payload !== undefined ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Body };
  }
  const patchMeta = (payload: Body, token = admin, docId = DOC) =>
    api(
      "PATCH",
      `/documents/${encodeURIComponent(docId)}/metadata`,
      token,
      payload,
    );
  /** 当前状态（以数据库为准） */
  const stored = async () => {
    const r = await db.query<{ tags: string[]; meta: Record<string, string> }>(
      `SELECT tags, meta FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    return r.rows[0]!;
  };

  beforeAll(async () => {
    app = await buildTestApp();
    db = new Client({ connectionString: process.env["DATABASE_URL"] });
    await db.connect();
    [admin, alice] = await Promise.all([
      fetchToken("admin"),
      fetchToken("alice"),
    ]);
    expect(
      (
        await api("POST", "/admin/resources", admin, {
          tenant_id: TENANT,
          doc_id: DOC,
        })
      ).status,
    ).toBe(200);
  });

  afterAll(async () => {
    await app?.close();
    if (db) {
      await db.query(
        `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, DOC],
      );
      await db.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, DOC],
      );
      await db.end();
    }
  });

  it("标签：整体替换并规范化；列表带出；可按标签筛选", async () => {
    const res = await patchMeta({
      tags: [`  财务-${tag}  `, `年度-${tag}`, `财务-${tag}`],
    });
    expect(res.status).toBe(200);
    expect(res.body.tags).toEqual([`财务-${tag}`, `年度-${tag}`]);

    const list = await api(
      "GET",
      `/documents?q=${encodeURIComponent(DOC)}&tag=${encodeURIComponent(`年度-${tag}`)}`,
      admin,
    );
    expect(
      (list.body.items as { doc_id: string }[]).map((i) => i.doc_id),
    ).toEqual([DOC]);
    expect(
      (
        await api(
          "GET",
          `/documents?q=${encodeURIComponent(DOC)}&tag=${encodeURIComponent("不存在的标签")}`,
          admin,
        )
      ).body.items,
    ).toEqual([]);

    // 清空：传空数组
    expect((await patchMeta({ tags: [] })).body.tags).toEqual([]);
    // 没传 tags：不动
    await patchMeta({ tags: ["保留"] });
    expect((await patchMeta({ meta: { a: "1" } })).body.tags).toEqual(["保留"]);
    // 清理：为下一条用例留一个干净的元数据
    await patchMeta({ meta: { a: null } });
  });

  it("元数据：补丁合并、null 删除；列表带出", async () => {
    expect(
      (await patchMeta({ meta: { cost_center: "CC-001", region: "华东" } }))
        .body.meta,
    ).toEqual({
      cost_center: "CC-001",
      region: "华东",
    });
    // 只改一个键：另一个保留
    expect(
      (await patchMeta({ meta: { cost_center: "CC-002" } })).body.meta,
    ).toEqual({
      cost_center: "CC-002",
      region: "华东",
    });
    // null 删除
    expect((await patchMeta({ meta: { region: null } })).body.meta).toEqual({
      cost_center: "CC-002",
    });
    const list = await api(
      "GET",
      `/documents?q=${encodeURIComponent(DOC)}`,
      admin,
    );
    expect((list.body.items as { meta: unknown }[])[0]!.meta).toEqual({
      cost_center: "CC-002",
    });
    await patchMeta({ meta: { cost_center: null } });
  });

  it("上限与非法输入 → 400，且什么都不改", async () => {
    // 先把元数据放到上限（正好 MAX_META 对，应当成功）
    const fill: Record<string, string> = {};
    for (let i = 0; i < MAX_META; i++) fill[`k${i}`] = String(i);
    expect((await patchMeta({ meta: fill })).status).toBe(200);
    await patchMeta({ tags: [`t-${tag}`] });
    const before = await stored();

    const bad: Body[] = [
      { tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => `标签${i}`) },
      { tags: ["   "] },
      { tags: ["x".repeat(33)] },
      { tags: ["a\u0000b"] },
      { meta: { ["坏 键"]: "v" } },
      { meta: { "-leading": "v" } },
      { meta: { ok: "x".repeat(257) } },
      { meta: "not-an-object" },
      { meta: { ok: "a\u0001b" } },
      // 合并后超过上限
      { meta: { overflow: "1" } },
      { meta: { ["x".repeat(65)]: "1" } },
      // 空请求体（一个字段都不带）
      {},
      // 多余字段不在这里：Fastify 默认会静默剥掉未声明的字段（全仓库一致），请求照样被接受
    ];
    for (const payload of bad) {
      const res = await patchMeta(payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
    }
    expect(await stored()).toEqual(before);

    // Fastify 的默认校验配置会做类型归一（全仓库一致）：裸字符串归一成单元素数组、数字归一成字符串。
    // 所以「类型不对」的请求不会被拒，而是按归一后的值处理——这里如实记下这个行为
    const coerced = await patchMeta({
      tags: "单个标签" as unknown as string[],
      meta: { k0: null, n: 42 as unknown as string },
    });
    expect(coerced.status).toBe(200);
    expect(coerced.body.tags).toEqual(["单个标签"]);
    expect(coerced.body.meta).toMatchObject({ n: "42" });
  });

  it("非管理员 403；不存在的文档 404；审计只记条数", async () => {
    expect((await patchMeta({ tags: ["x"] }, alice)).status).toBe(403);
    expect(
      (await patchMeta({ tags: ["x"] }, admin, "doc:no-such-doc")).status,
    ).toBe(404);
    // 先清掉上一条用例留下的元数据
    await patchMeta({
      tags: [`机密标签-${tag}`],
      meta: { secret: `机密值-${tag}`, k1: null, n: null },
    });
    const audit = await db.query<{
      action: string;
      reason: string;
      resource_id: string;
    }>(
      `SELECT action, reason, resource_id FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.metadata.updated' AND resource_id = $2
        ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(audit.rows[0]!.resource_id).toBe(DOC);
    // 元数据的条数取决于前面用例留下的内容：以数据库里的当前状态为准；标签是新设的 1 个
    expect(audit.rows[0]!.reason).toBe(
      `tags=1;meta=${Object.keys((await stored()).meta).length}`,
    );
    const dumped = JSON.stringify(audit.rows);
    expect(dumped).not.toContain("机密标签");
    expect(dumped).not.toContain("机密值");
  });
});
