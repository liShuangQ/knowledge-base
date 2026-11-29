/**
 * 文档列表（产品化 P0-3）：筛选 / 排序 / 分页，以及普通用户列表的授权等价性。
 * 需要 make up：Keycloak + PostgreSQL。
 *
 * 核心断言是等价性：普通用户列表（SQL 按有效规则缩小范围 + 当前页逐行 PDP）必须恰好等于
 * 「对本租户每篇文档逐篇跑 PDP，且文档没有被可见性栅栏阻断」的集合。用例特意造出
 * 文档级允许、文档级拒绝盖过空间允许、空间拒绝盖过文档级允许、租户级允许、被阻断的文档
 * 这几种情形，保证 SQL 里那份「适用规则」的判定与 PDP 没有走样。
 * 另外用 2050 篇轻量文档验证去掉 2000 封顶之后末页可达、翻页不重不漏。
 *
 * 只动本文件创建的对象（唯一前缀，afterAll 按精确 ID 清理），不改共享租户的既有规则。
 */
import { Client, Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide, PgPolicyStore, type PrincipalContext } from "@kb/policy";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const hasDeps = hasDatabase;
const TENANT = "tenant:a";
const TENANT_B = "tenant:b";
const tag = Date.now().toString(36);
const P = `doc:list-a-${tag}`; // 本文件文档前缀（tenant:a）
const PB = `doc:list-b-${tag}`; // 封顶用例的文档前缀（tenant:b）

interface Item {
  doc_id: string;
  latest_filename: string | null;
  latest_family: string | null;
  space_id: string;
  updated_at: string;
}

describe.skipIf(!hasDeps)("文档列表（集成，产品化 P0-3）", () => {
  let app: FastifyInstance;
  let db: Client;
  let store: PgPolicyStore;
  const tokens: Record<string, string> = {};

  async function list(
    token: string,
    query: Record<string, string | number> = {},
  ): Promise<{ status: number; items: Item[]; total: number }> {
    const qs = new URLSearchParams(
      Object.entries(query).map(([k, v]) => [k, String(v)] as [string, string]),
    );
    const res = await app.inject({
      method: "GET",
      url: `/documents?${qs.toString()}`,
      headers: auth(token),
    });
    const body = res.json() as {
      items?: Item[];
      total?: number;
      error?: { message: string };
    };
    return {
      status: res.statusCode,
      items: body.items ?? [],
      total: body.total ?? 0,
    };
  }

  /** 翻完所有页 */
  async function listAll(
    token: string,
    query: Record<string, string | number> = {},
  ) {
    const out: Item[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = await list(token, { ...query, limit: 200, offset });
      expect(page.status).toBe(200);
      out.push(...page.items);
      if (page.items.length < 200) break;
    }
    return out;
  }

  async function me(token: string): Promise<PrincipalContext> {
    const res = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(token),
    });
    const m = res.json() as Record<string, unknown>;
    return {
      tenant_id: m["tenant_id"] as string,
      principal_id: m["principal_id"] as string,
      group_ids: m["group_ids"] as string[],
      roles: [],
      classification_clearance: m["classification_clearance"] as string,
      authz_generation: Number(m["authz_generation"]),
    };
  }

  /** 直接落一篇带版本的文档并挂规则（不经上传管线） */
  async function seed(
    docId: string,
    opts: {
      tenantId?: string;
      filename?: string;
      family?: string | null;
      acl?: { principal_type: string; principal_id: string; effect: string }[];
      blocked?: boolean;
    },
  ): Promise<void> {
    const tenantId = opts.tenantId ?? TENANT;
    const versionId = `ver:${docId}`;
    await db.query(
      `INSERT INTO source_document (tenant_id, doc_id, source_type, owner, domain)
       VALUES ($1, $2, 'test_resource', 'seed', 'list-test')
       ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
      [tenantId, docId],
    );
    await db.query(
      `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
          storage_key, status, original_filename, size_bytes, parser_name,
          parser_version, ir_hash, detected_family)
       VALUES ($1,$2,$3,$4,$5,'quality_checked',$6,10,'test','1.0.0','sha256:x',$7)
       ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
      [
        tenantId,
        docId,
        versionId,
        `sha256:${versionId}`,
        `test/${versionId}`,
        opts.filename ?? `${docId}.md`,
        opts.family ?? "text",
      ],
    );
    if (opts.blocked) {
      await db.query(
        `INSERT INTO query_visibility_manifest (tenant_id, doc_id, blocked, block_reason)
         VALUES ($1, $2, true, 'list-test')`,
        [tenantId, docId],
      );
    }
    for (const r of opts.acl ?? []) {
      await db.query(
        `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
         VALUES ($1, $2, $3, $4, $5, 'local-admin-api')`,
        [tenantId, docId, r.principal_type, r.principal_id, r.effect],
      );
    }
  }

  async function purge(prefix: string, tenantId: string): Promise<void> {
    await db.query(
      `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [tenantId, `${prefix}%`],
    );
    await db.query(
      `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [tenantId, `${prefix}%`],
    );
    await db.query(
      `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [tenantId, `${prefix}%`],
    );
    await db.query(
      `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [tenantId, `${prefix}%`],
    );
  }

  beforeAll(async () => {
    app = await buildTestApp();
    const dsn = process.env["DATABASE_URL"]!;
    db = new Client({ connectionString: dsn });
    await db.connect();
    const pool = new Pool({ connectionString: dsn });
    store = new PgPolicyStore(pool);
    for (const u of ["alice", "bob", "carol", "erin", "admin"] as const) {
      tokens[u] = await fetchToken(u);
    }
    await purge(P, TENANT);
    await purge(PB, TENANT_B);
  });

  afterAll(async () => {
    await app?.close();
    if (db) {
      await purge(P, TENANT);
      await purge(PB, TENANT_B);
      await db.end();
    }
  });

  const aliceId = async () => (await me(tokens["alice"]!)).principal_id;
  const groupOf = async (user: string) => (await me(tokens[user]!)).group_ids;

  it("普通用户列表恰好等于「逐篇 PDP 放行且未被阻断」的文档集合", async () => {
    // alice：finance 组。bob：hr 组（对照）
    const finance = (await groupOf("alice"))[0]!;
    expect(finance.startsWith("group:")).toBe(true);
    const aid = await aliceId();
    const mk = (n: number) => `${P}-${n}`;
    await seed(mk(1), {
      acl: [{ principal_type: "user", principal_id: aid, effect: "allow" }],
    });
    await seed(mk(2), {
      acl: [
        { principal_type: "group", principal_id: finance, effect: "allow" },
      ],
    });
    // 文档级拒绝盖过同组的允许
    await seed(mk(3), {
      acl: [
        { principal_type: "group", principal_id: finance, effect: "allow" },
        { principal_type: "user", principal_id: aid, effect: "deny" },
      ],
    });
    // 租户级允许 + 文档级拒绝
    await seed(mk(4), {
      acl: [
        { principal_type: "tenant", principal_id: TENANT, effect: "allow" },
        { principal_type: "user", principal_id: aid, effect: "deny" },
      ],
    });
    // 有允许但被可见性栅栏阻断：不进普通用户列表
    await seed(mk(5), {
      blocked: true,
      acl: [{ principal_type: "user", principal_id: aid, effect: "allow" }],
    });
    // 没有任何规则
    await seed(mk(6), {});

    // 空间级：空间对 finance 允许、对 alice 拒绝 → 空间内文档 alice 一律看不见（文档级允许也救不回来）
    const space = (
      await app.inject({
        method: "POST",
        url: "/spaces",
        headers: auth(tokens["admin"]!),
        payload: { name: `列表用例-${tag}` },
      })
    ).json() as { space: { space_id: string } };
    const sid = space.space.space_id;
    await seed(mk(7), {
      acl: [{ principal_type: "user", principal_id: aid, effect: "allow" }],
    });
    await seed(mk(8), {});
    for (const n of [7, 8]) {
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/documents/${encodeURIComponent(mk(n))}/space`,
            headers: auth(tokens["admin"]!),
            payload: { space_id: sid },
          })
        ).statusCode,
      ).toBe(200);
    }
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/spaces/${encodeURIComponent(sid)}/acl`,
          headers: auth(tokens["admin"]!),
          payload: {
            entries: [
              {
                principal_type: "group",
                principal_id: finance,
                effect: "allow",
              },
              { principal_type: "user", principal_id: aid, effect: "deny" },
            ],
          },
        })
      ).statusCode,
    ).toBe(200);

    try {
      for (const user of ["alice", "bob", "carol", "erin"] as const) {
        const token = tokens[user]!;
        const principal = await me(token);
        // 参照：管理员看到本租户全部文档，逐篇跑 PDP 并排除被阻断的
        const all = await listAll(tokens["admin"]!, {});
        const blocked = new Set(
          (
            await db.query<{ doc_id: string }>(
              `SELECT doc_id FROM query_visibility_manifest
                WHERE tenant_id = $1 AND blocked AND doc_id = ANY($2::text[])`,
              [principal.tenant_id, all.map((i) => i.doc_id)],
            )
          ).rows.map((r) => r.doc_id),
        );
        const expected: string[] = [];
        for (const item of all) {
          if (blocked.has(item.doc_id)) continue;
          const facts = await store.resourceFacts(
            principal.tenant_id,
            item.doc_id,
          );
          const d = decide(
            principal,
            { tenant_id: principal.tenant_id, doc_id: item.doc_id },
            facts,
          );
          if (d.decision === "allow") expected.push(item.doc_id);
        }
        const got = (await listAll(token, {})).map((i) => i.doc_id);
        expect([...got].sort(), `${user} 的可见文档集合`).toEqual(
          [...expected].sort(),
        );
        // total 与翻完的页数一致
        expect((await list(token, {})).total).toBe(got.length);
      }

      // 针对性断言：上面造的几种情形
      const aliceDocs = (await listAll(tokens["alice"]!, { q: P })).map(
        (i) => i.doc_id,
      );
      // 列表按更新时间倒序，这里只比集合
      expect([...aliceDocs].sort()).toEqual([mk(1), mk(2)].sort());
      // 空间对 finance 允许、对 alice 拒绝：alice（finance 组）看不见，同为 finance 的 carol 两篇都看得见，
      // // bob（hr 组）只看得见租户级允许的那一篇（拒绝只针对 alice）
      expect(
        (await listAll(tokens["bob"]!, { q: P })).map((i) => i.doc_id),
      ).toEqual([mk(4)]); // 管理员：全量治理视图，被阻断的文档也在
      const adminDocs = (await listAll(tokens["admin"]!, { q: P })).map(
        (i) => i.doc_id,
      );
      expect(adminDocs).toHaveLength(8);
    } finally {
      await app.inject({
        method: "DELETE",
        url: `/spaces/${encodeURIComponent(sid)}`,
        headers: auth(tokens["admin"]!),
      });
    }
  });

  it("筛选与排序：文件家族、更新日期、按文件名排序；非法日期 400", async () => {
    const aid = await aliceId();
    const finance = (await groupOf("alice"))[0]!;
    const rules = [
      { principal_type: "group", principal_id: finance, effect: "allow" },
    ];
    await seed(`${P}-f-b`, {
      filename: `${P}-b.pdf`,
      family: "pdf",
      acl: rules,
    });
    await seed(`${P}-f-a`, {
      filename: `${P}-a.md`,
      family: "text",
      acl: rules,
    });
    await seed(`${P}-f-c`, {
      filename: `${P}-c.docx`,
      family: "ole",
      acl: rules,
    });
    void aid;

    const q = { q: `${P}-f-` };
    expect(
      (await list(tokens["alice"]!, { ...q, family: "pdf" })).items.map(
        (i) => i.doc_id,
      ),
    ).toEqual([`${P}-f-b`]);
    expect(
      (await list(tokens["alice"]!, { ...q, family: "ole" })).items,
    ).toHaveLength(1);
    expect(
      (
        await list(tokens["alice"]!, { ...q, sort: "filename", order: "asc" })
      ).items.map((i) => i.latest_filename),
    ).toEqual([`${P}-a.md`, `${P}-b.pdf`, `${P}-c.docx`]);
    expect(
      (
        await list(tokens["admin"]!, { ...q, sort: "filename", order: "desc" })
      ).items.map((i) => i.latest_filename),
    ).toEqual([`${P}-c.docx`, `${P}-b.pdf`, `${P}-a.md`]);
    // 更新日期：三篇都是今天写的
    const today = new Date().toISOString().slice(0, 10);
    expect(
      (
        await list(tokens["alice"]!, {
          ...q,
          updated_from: today,
          updated_to: today,
        })
      ).total,
    ).toBe(3);
    expect(
      (
        await list(tokens["alice"]!, {
          ...q,
          updated_from: "2000-01-01",
          updated_to: "2000-01-02",
        })
      ).total,
    ).toBe(0);
    expect(
      (await list(tokens["alice"]!, { ...q, updated_from: "not-a-date" }))
        .status,
    ).toBe(400);
    expect((await list(tokens["alice"]!, { ...q, sort: "nope" })).status).toBe(
      400,
    );
    expect(
      (await list(tokens["alice"]!, q)).items[0]!.latest_family,
    ).toBeTruthy();
  });

  // 共享环境里翻页请求会随索引代际积累与 I/O 抖动变慢（实测套件内每页 ~1.5s），
  // 30 秒的默认超时不够——给这一条单独放宽到 90 秒，断言本身不变
  it(
    "超过 2000 篇也可见：末页可达，翻页不重不漏",
    { timeout: 90_000 },
    async () => {
      const n = 2050;
      await db.query(
        `INSERT INTO source_document (tenant_id, doc_id, source_type, owner, domain, space_id)
       SELECT $1, $2 || '-' || lpad(g::text, 5, '0'), 'test_resource', 'seed', 'list-test', 'default'
       FROM generate_series(1, $3) AS g`,
        [TENANT_B, PB, n],
      );
      await db.query(
        `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash, storage_key,
          status, original_filename, size_bytes, parser_name, parser_version, ir_hash)
       SELECT tenant_id, doc_id, 'ver:' || doc_id, 'sha256:' || doc_id, 'test/' || doc_id,
              'quality_checked', doc_id || '.md', 10, 'test', '1.0.0', 'sha256:x'
       FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
        [TENANT_B, `${PB}%`],
      );
      await db.query(
        `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
       SELECT tenant_id, doc_id, 'tenant', $1, 'allow', 'local-admin-api'
       FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
        [TENANT_B, `${PB}%`],
      );
      const erin = tokens["erin"]!;
      const total = (await list(erin, { q: PB })).total;
      expect(total).toBe(n);
      // 第 2001 篇起（旧实现的封顶之外）
      const tail = await list(erin, { q: PB, limit: 50, offset: 2000 });
      expect(tail.items).toHaveLength(50);
      // 翻完所有页：不重不漏
      const seen = new Set<string>();
      let pages = 0;
      for (let offset = 0; offset < n; offset += 64) {
        const page = await list(erin, { q: PB, limit: 64, offset });
        expect(page.status).toBe(200);
        for (const i of page.items) {
          expect(seen.has(i.doc_id)).toBe(false);
          seen.add(i.doc_id);
        }
        pages += 1;
      }
      expect(seen.size).toBe(n);
      expect(pages).toBe(Math.ceil(n / 64));
    },
  );
});
