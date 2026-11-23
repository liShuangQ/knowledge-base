/**
 * Step 7 复核反馈回归（真实 Keycloak + PG + OS）：
 * - 文档列表保留原始文件名（latest_filename）且支持 q 搜索（文件名/doc_id 子串）
 * - GET /documents/:id/preview：PDP deny 404、非可见版本 404、正常返回 DocumentIR 块
 * - POST /query 可选 domain：只在该业务域文档内检索作答
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
const os = () => new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
let aliceToken: string;
let adminToken: string;
let bobToken: string;

const TENANT = "tenant:a";
const DOC_A = "doc:preview-fin-7";
const DOC_B = "doc:preview-hr-7";
const FILE_A = "财务报销预览测试.md";
const FILE_B = "人事入职预览测试.md";
const CODE_A = "KB-2026-PV7A";
const CODE_B = "KB-2026-PV7B";
const SECRET_A = "财务报销单必须在 8 个自然日内提交";
const SECRET_B = "入职材料必须在 5 个工作日内归档";

let cleanup: () => Promise<void>;

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  aliceToken = await fetchToken("alice");
  adminToken = await fetchToken("admin");
  bobToken = await fetchToken("bob");

  const deps = makeIndexDeps(pool, os());
  await cleanupDocs(deps, TENANT, [DOC_A, DOC_B]);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_A,
    versionId: "ver:preview-fin-7-1",
    filename: FILE_A,
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:pv-a1",
        type: "paragraph",
        text: `${CODE_A} ${SECRET_A}。`,
        section_path: ["报销制度", "时限"],
        page: 1,
        bbox: [0, 0, 100, 50],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_B,
    versionId: "ver:preview-hr-7-1",
    filename: FILE_B,
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:pv-b1",
        type: "paragraph",
        text: `${CODE_B} ${SECRET_B}。`,
        section_path: ["入职流程", "时限"],
        page: 2,
        bbox: [0, 0, 100, 50],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  // B 文档业务域改为 hr（种子默认 finance）
  await pool.query(
    `UPDATE source_document SET domain = 'hr' WHERE tenant_id = $1 AND doc_id = $2`,
    [TENANT, DOC_B],
  );
  // B 的上下文前缀已在发布时固化，不影响 domain 过滤（按 PG 事实筛）
  const cntA = await os().count("kb-chunks-*", {
    bool: { filter: [{ term: { doc_id: DOC_A } }] },
  });
  const cntB = await os().count("kb-chunks-*", {
    bool: { filter: [{ term: { doc_id: DOC_B } }] },
  });
  if (cntA === 0 || cntB === 0) throw new Error("种子发布失败：OS 中缺 chunk");

  cleanup = async () => {
    await cleanupDocs(deps, TENANT, [DOC_A, DOC_B]);
  };
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanup();
  await app.close();
  await pool.end();
});

d("make test-documents-preview：文件名/搜索/预览/业务域", () => {
  it("列表返回 latest_filename，q 搜索按文件名与 doc_id 命中", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/documents?limit=200",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(res.statusCode).toBe(200);
    const items = (
      res.json() as {
        items: { doc_id: string; latest_filename: string | null }[];
      }
    ).items;
    const a = items.find((i) => i.doc_id === DOC_A);
    expect(a?.latest_filename).toBe(FILE_A);

    const byName = await app.inject({
      method: "GET",
      url: `/documents?q=${encodeURIComponent("报销预览测试")}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const ids = (byName.json() as { items: { doc_id: string }[] }).items.map(
      (i) => i.doc_id,
    );
    expect(ids).toContain(DOC_A);
    expect(ids).not.toContain(DOC_B);

    const byDocId = await app.inject({
      method: "GET",
      url: `/documents?q=${encodeURIComponent(DOC_B)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(
      (byDocId.json() as { items: { doc_id: string }[] }).items.some(
        (i) => i.doc_id === DOC_B,
      ),
    ).toBe(true);
  });

  it("preview：alice 可见 current 版本块文本；bob 404；伪造版本 404", async () => {
    const ok = await app.inject({
      method: "GET",
      url: `/documents/${encodeURIComponent(DOC_A)}/preview`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as {
      version_id: string;
      is_current: boolean;
      blocks: { text: string; page: number | null; section_path: string[] }[];
    };
    expect(body.is_current).toBe(true);
    expect(body.blocks.some((b) => b.text.includes(CODE_A))).toBe(true);
    expect(body.blocks[0]!.page).toBe(1);

    const denied = await app.inject({
      method: "GET",
      url: `/documents/${encodeURIComponent(DOC_A)}/preview`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(denied.statusCode).toBe(404);

    const notVisibleVersion = await app.inject({
      method: "GET",
      url: `/documents/${encodeURIComponent(DOC_A)}/preview?version_id=ver:not-published-x`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(notVisibleVersion.statusCode).toBe(404);
  });

  it("admin 可显式预览任意版本（治理复核用途）", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/documents/${encodeURIComponent(DOC_A)}/preview?version_id=ver:preview-fin-7-1`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("问答按业务域过滤：domain=finance 只出 A；domain=hr 只出 B；不传域两均可", async () => {
    async function ask(domain?: string) {
      const res = await app.inject({
        method: "POST",
        url: "/query",
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: {
          question: `预览测试 报销与入职时限 ${CODE_A} ${CODE_B}`,
          ...(domain ? { domain } : {}),
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        mode: string;
        evidence: { doc_id: string }[];
      };
      return body;
    }

    const fin = await ask("finance");
    expect(fin.mode).not.toBe("refusal");
    expect(fin.evidence.some((e) => e.doc_id === DOC_A)).toBe(true);
    expect(fin.evidence.every((e) => e.doc_id !== DOC_B)).toBe(true);

    const hr = await ask("hr");
    expect(hr.mode).not.toBe("refusal");
    expect(hr.evidence.some((e) => e.doc_id === DOC_B)).toBe(true);
    expect(hr.evidence.every((e) => e.doc_id !== DOC_A)).toBe(true);

    const all = await ask();
    expect(all.evidence.some((e) => e.doc_id === DOC_A)).toBe(true);

    const none = await ask("legal-not-exists");
    expect(none.mode).toBe("refusal");
    expect(none.evidence.length).toBe(0);
  });

  it("删除（tombstone）后：普通用户列表不再显示，admin 治理视图仍可见", async () => {
    // admin 删除 B 文档（有 ACL allow 的文档也必须从普通用户列表消失）
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${encodeURIComponent(DOC_B)}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "列表可见性测试" },
    });
    expect(del.statusCode).toBe(200);

    const aliceList = await app.inject({
      method: "GET",
      url: "/documents?limit=200",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const aliceIds = (
      aliceList.json() as { items: { doc_id: string }[] }
    ).items.map((i) => i.doc_id);
    expect(aliceIds).not.toContain(DOC_B);
    expect(aliceIds).toContain(DOC_A);

    const adminList = await app.inject({
      method: "GET",
      url: `/documents?q=${encodeURIComponent(DOC_B)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(
      (adminList.json() as { items: { doc_id: string }[] }).items.some(
        (i) => i.doc_id === DOC_B,
      ),
    ).toBe(true);
  });

  // ---- H2：普通用户列表 200 硬上限修正（候选循环取全量） ----

  it("H2：候选超过 200 时普通用户列表不再截断（循环取全量后过滤分页）", async () => {
    // 直插 205 个文档（manifest 未 blocked + 组 allow ACL）：不走上传管线，
    // 只验证列表路径的分页语义（此前固定取 200 候选，第 201 篇起永久不可见）
    const runTag = `h2list${Date.now() % 100000}`;
    const docIds = Array.from({ length: 205 }, (_, i) => `doc:${runTag}-${i}`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const docId of docIds) {
        await client.query(
          `INSERT INTO source_document (tenant_id, doc_id, source_type, owner)
           VALUES ($1, $2, 'upload', 'user:user-alice')
           ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
          [TENANT, docId],
        );
        await client.query(
          `INSERT INTO query_visibility_manifest (tenant_id, doc_id)
           VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [TENANT, docId],
        );
        await client.query(
          `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
           VALUES ($1, $2, 'group', 'group:finance', 'allow', 'test-seed')
           ON CONFLICT DO NOTHING`,
          [TENANT, docId],
        );
      }
      await client.query("COMMIT");
    } catch {
      await client.query("ROLLBACK");
      throw new Error("H2 列表测试种子插入失败");
    } finally {
      client.release();
    }

    try {
      // alice（finance 组）应能看到全部 205 个（此前 200 截断丢 5 个）
      const page1 = await app.inject({
        method: "GET",
        url: `/documents?q=${encodeURIComponent(runTag)}&limit=100&offset=0`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(page1.statusCode).toBe(200);
      const body1 = page1.json() as {
        items: { doc_id: string }[];
        total: number;
      };
      expect(body1.total).toBe(205);
      expect(body1.items).toHaveLength(100);
      // 翻页到尾部：第 3 页（offset=200）应剩 5 个——修复前该页为空
      const page3 = await app.inject({
        method: "GET",
        url: `/documents?q=${encodeURIComponent(runTag)}&limit=100&offset=200`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      const body3 = page3.json() as { items: { doc_id: string }[] };
      expect(body3.items).toHaveLength(5);
    } finally {
      // 清理：直插文档不进索引，直接删行（表间 ON DELETE 级联或手动）
      await pool.query(
        `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = ANY($2)`,
        [TENANT, docIds],
      );
      await pool.query(
        `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = ANY($2)`,
        [TENANT, docIds],
      );
      await pool.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = ANY($2)`,
        [TENANT, docIds],
      );
    }
  });
});
