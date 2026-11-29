/**
 * 文档批量操作（产品化 P0-3）：批量移动空间、批量删除。
 * 需要 make up：Keycloak + PostgreSQL（删除闭环还要 OpenSearch 与对象存储配置）。
 *
 * 验收口径：批量操作审计留痕——每篇文档各一条审计，同一次批量操作共用一个 request_id。
 * 批量移动是全有或全无：任何一篇不存在于本租户，一篇都不移。
 * 批量删除逐篇走与单篇删除相同的闭环，一篇失败不影响其余篇，结果逐篇如实返回。
 *
 * 只动本文件创建的对象（唯一后缀，afterAll 按精确 ID 清理）。
 */
import { Client } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";

const TENANT = "tenant:a";
const tag = Date.now().toString(36);
const d = hasDatabase ? describe : describe.skip;

d("文档批量操作（集成，产品化 P0-3）", () => {
  let app: FastifyInstance;
  let db: Client;
  let admin = "";
  let alice = "";
  const docs = [1, 2, 3].map((n) => `doc:batch-${n}-${tag}`);
  const missing = `doc:batch-missing-${tag}`;
  let spaceId = "";

  async function api(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    token?: string,
    payload?: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.inject({
      method,
      url,
      headers: token ? auth(token) : {},
      ...(payload !== undefined ? { payload } : {}),
    });
    return {
      status: res.statusCode,
      body: res.json() as Record<string, unknown>,
    };
  }

  const spacesOf = async (ids: string[]) =>
    (
      await db.query<{ doc_id: string; space_id: string }>(
        `SELECT doc_id, space_id FROM source_document
          WHERE tenant_id = $1 AND doc_id = ANY($2::text[]) ORDER BY doc_id`,
        [TENANT, ids],
      )
    ).rows;

  beforeAll(async () => {
    app = await buildTestApp();
    db = new Client({ connectionString: process.env["DATABASE_URL"] });
    await db.connect();
    [admin, alice] = await Promise.all([
      fetchToken("admin"),
      fetchToken("alice"),
    ]);
    for (const id of docs) {
      expect(
        (
          await api("POST", "/admin/resources", admin, {
            tenant_id: TENANT,
            doc_id: id,
          })
        ).status,
      ).toBe(200);
    }
    const created = await api("POST", "/spaces", admin, {
      name: `批量用例-${tag}`,
    });
    expect(created.status).toBe(201);
    spaceId = (created.body.space as { space_id: string }).space_id;
  });

  afterAll(async () => {
    if (db) {
      await db.query(
        `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
        [TENANT, docs],
      );
      await db.query(
        `DELETE FROM index_tombstone WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
        [TENANT, docs],
      );
      // 删除闭环会入队 apply_tombstone / wiki_invalidate_doc：必须一起清掉。
      // 测试期间容器是停的，这些任务没人消费；留着会被同一轮里后面的用例文件认领
      // （jobs.test 按「优先级小的先认领」断言，认领到优先级 1 的墓碑任务就会失败——实测发生过）
      await db.query(
        `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2::text[])`,
        [TENANT, docs],
      );
      await db.query(
        `DELETE FROM outbox WHERE tenant_id = $1 AND aggregate_id = ANY($2::text[])`,
        [TENANT, docs],
      );
      await db.query(
        `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
        [TENANT, docs],
      );
      await db.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
        [TENANT, docs],
      );
      await db.end();
    }
    // 文档行清掉之后空间才是空的；删除空间要走被测接口，所以放在关闭应用之前
    if (spaceId) {
      await api("DELETE", `/spaces/${encodeURIComponent(spaceId)}`, admin);
    }
    await app?.close();
  });

  it("批量移动：全部移过去，每篇一条审计、一条 acl.replaced；已在目标空间的原地不动", async () => {
    const res = await api("POST", "/admin/documents/move", admin, {
      doc_ids: docs,
      space_id: spaceId,
    });
    expect(res.status).toBe(200);
    expect(res.body.moved).toEqual(docs);
    expect(res.body.unchanged).toBe(0);
    expect(await spacesOf(docs)).toEqual(
      docs.map((doc_id) => ({ doc_id, space_id: spaceId })),
    );

    const audit = await db.query<{ resource_id: string; request_id: string }>(
      `SELECT resource_id, request_id FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.moved' AND resource_id = ANY($2::text[])`,
      [TENANT, docs],
    );
    expect(audit.rows.map((r) => r.resource_id).sort()).toEqual(docs);
    // 同一次批量操作共用一个 request_id：能把这 N 条审计串成一次操作
    expect(new Set(audit.rows.map((r) => r.request_id))).toEqual(
      new Set([res.body.request_id]),
    );
    const events = await db.query(
      `SELECT aggregate_id FROM outbox
        WHERE tenant_id = $1 AND event_type = 'acl.replaced'
          AND aggregate_id = ANY($2::text[]) AND payload->>'reason' = 'document_moved'`,
      [TENANT, docs],
    );
    expect(events.rowCount).toBe(docs.length);

    // 再移一次：都在目标空间了，不改任何东西、不再发审计
    const again = await api("POST", "/admin/documents/move", admin, {
      doc_ids: docs,
      space_id: spaceId,
    });
    expect(again.body).toMatchObject({ moved: [], unchanged: docs.length });
    const auditAfter = await db.query(
      `SELECT count(*)::int AS n FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.moved' AND resource_id = ANY($2::text[])`,
      [TENANT, docs],
    );
    expect(auditAfter.rows[0]!.n).toBe(docs.length);
  });

  it("批量移动是全有或全无：有一篇不存在就一篇都不移", async () => {
    const res = await api("POST", "/admin/documents/move", admin, {
      doc_ids: [docs[0], docs[1], missing],
      space_id: "default",
    });
    expect(res.status).toBe(400);
    expect(String((res.body.error as { message: string }).message)).toContain(
      "未移动任何文档",
    );
    expect(await spacesOf(docs)).toEqual(
      docs.map((doc_id) => ({ doc_id, space_id: spaceId })),
    );
  });

  it("批量移动的边界：非管理员 403；空列表、超过 200 篇、不存在的空间 → 400 / 404", async () => {
    expect(
      (
        await api("POST", "/admin/documents/move", alice, {
          doc_ids: docs,
          space_id: "default",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("POST", "/admin/documents/move", admin, {
          doc_ids: [],
          space_id: "default",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api("POST", "/admin/documents/move", admin, {
          doc_ids: Array.from({ length: 201 }, (_, i) => `doc:x-${i}-${tag}`),
          space_id: "default",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api("POST", "/admin/documents/move", admin, {
          doc_ids: docs,
          space_id: "sp-no-such-space",
        })
      ).status,
    ).toBe(404);
    expect(await spacesOf(docs)).toEqual(
      docs.map((doc_id) => ({ doc_id, space_id: spaceId })),
    );
  });

  it("批量删除：逐篇走删除闭环，一篇失败不影响其余篇，逐篇审计", async () => {
    const res = await api("POST", "/admin/documents/delete", admin, {
      doc_ids: [docs[0], docs[1], missing],
      reason: "批量删除用例",
    });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual([docs[0], docs[1]]);
    expect(res.body.failed).toEqual([
      {
        doc_id: missing,
        message: expect.stringContaining("文档不存在") as string,
      },
    ]);
    // 被删的文档：可见性栅栏已阻断。这两篇是从未发布的测试资源（没有 manifest 行），
    // 删除闭环在这种情况下落的是整文档墓碑——以墓碑为准
    const tombstones = await db.query<{ doc_id: string }>(
      `SELECT DISTINCT doc_id FROM index_tombstone
        WHERE tenant_id = $1 AND doc_id = ANY($2::text[]) AND scope = 'document'`,
      [TENANT, docs],
    );
    expect(tombstones.rows.map((r) => r.doc_id).sort()).toEqual(
      [docs[0]!, docs[1]!].sort(),
    );
    // 没被选中的第三篇不受影响，而且留了下来（下面的清理靠它确认空间非空时的约束仍然成立）
    expect(await spacesOf([docs[2]!])).toEqual([
      { doc_id: docs[2], space_id: spaceId },
    ]);

    const audit = await db.query<{ resource_id: string; request_id: string }>(
      `SELECT resource_id, request_id FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.deleted' AND resource_id = ANY($2::text[])`,
      [TENANT, docs],
    );
    expect(audit.rows.map((r) => r.resource_id).sort()).toEqual(
      [...docs.slice(0, 2)].sort(),
    );
    expect(new Set(audit.rows.map((r) => r.request_id))).toEqual(
      new Set([res.body.request_id]),
    );

    expect(
      (
        await api("POST", "/admin/documents/delete", alice, {
          doc_ids: [docs[2]],
        })
      ).status,
    ).toBe(403);
    expect(
      (await api("POST", "/admin/documents/delete", admin, { doc_ids: [] }))
        .status,
    ).toBe(400);
  });

  it("重复删除已删除的文档是空操作：不再新增墓碑与任务", async () => {
    const count = async () =>
      (
        await db.query<{ t: number; j: number }>(
          `SELECT
             (SELECT count(*)::int FROM index_tombstone
               WHERE tenant_id = $1 AND doc_id = ANY($2::text[]) AND scope = 'document') AS t,
             (SELECT count(*)::int FROM job
               WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2::text[])
                 AND job_type IN ('apply_tombstone', 'wiki_invalidate_doc')) AS j`,
          [TENANT, docs.slice(0, 2)],
        )
      ).rows[0]!;
    const before = await count();
    expect(before.t).toBe(2); // 前两条用例各留下一块整文档墓碑
    const again = await api("POST", "/admin/documents/delete", admin, {
      doc_ids: [docs[0]!, docs[1]!],
    });
    expect(again.status).toBe(200);
    expect(again.body.deleted).toEqual([docs[0], docs[1]]);
    expect(again.body.failed).toEqual([]);
    expect(await count()).toEqual(before);
  });
});
