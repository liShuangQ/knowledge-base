/**
 * Step 8 撤权/删除/缓存/会话/审计加固测试（make test-revocation）：
 * 真实 Keycloak + PG + OS。
 * 验收点：
 * - 撤权后旧缓存不返回内容（安全缓存键含 authz_generation + 治理路由显式失效）
 * - 撤权后旧会话（仍有效的 token）在全部出口零返回（列表/详情/预览/问答/证据）
 * - 删除任务失败（apply_tombstone 置 dead）仍先阻断查询（同步栅栏非索引删除）
 * - 撤权/删除类任务优先级高于普通摄入（高优先级事件隔离）
 * - 安全审计：拒绝与授权变更落 security_audit_log；仅 kb-admin 可读
 * - OpenAPI 调试出口 fail closed（未显式开启即 404）
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient, reindexDocAcl } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
let aliceToken: string;
let bobToken: string;
let adminToken: string;

const TENANT = "tenant:a";
const DOC_CACHE = "doc:rev-cache-8";
const DOC_DEL = "doc:rev-del-8";
const ALL_DOCS = [DOC_CACHE, DOC_DEL];
const MARKER_CACHE = "REV-SEC-8801";
const MARKER_DEL = "REV-SEC-8802";
const Q_CACHE = "撤销缓存测试 差旅住宿报销上限";
const Q_DEL = "删除栅栏测试 市内交通报销";

async function ask(token: string, question: string) {
  return app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
}

interface QueryBody {
  query_id: string;
  mode: string;
  answer: string | null;
  evidence: { evidence_id: string; doc_id: string }[];
  meta: { authz_generation: number; cache_hit?: boolean };
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, bobToken, adminToken] = await Promise.all([
    fetchToken("alice"),
    fetchToken("bob"),
    fetchToken("admin"),
  ]);
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    ALL_DOCS,
  );
  await seedAndPublish(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    {
      tenantId: TENANT,
      docId: DOC_CACHE,
      versionId: "rev-cache-8-v1",
      filename: "rev-cache.md",
      acl: [
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ],
      blocks: [
        {
          block_id: "blk:rev-cache-8-p1",
          type: "paragraph",
          text: `撤销缓存测试 ${MARKER_CACHE}：差旅住宿报销上限为每晚 650 元，仅限财务组。`,
          section_path: ["撤权测试"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    },
  );
  await seedAndPublish(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    {
      tenantId: TENANT,
      docId: DOC_DEL,
      versionId: "rev-del-8-v1",
      filename: "rev-del.md",
      acl: [
        { principal_type: "group", principal_id: "group:hr", effect: "allow" },
      ],
      blocks: [
        {
          block_id: "blk:rev-del-8-p1",
          type: "paragraph",
          text: `删除栅栏测试 ${MARKER_DEL}：市内交通实报实销上限为每次 200 元。`,
          section_path: ["删除测试"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    },
  );
}, 180_000);

afterAll(async () => {
  if (!hasDeps) return;
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    ALL_DOCS,
  );
  await app.close();
  await pool.end();
});

d("make test-revocation：撤权/删除/缓存/会话/审计加固", () => {
  let firstQueryId = "";
  let firstAuthzGeneration = 0;
  let firstEvidenceId = "";

  it("缓存命中：同权限面同问重放（cache_hit 标记、同 query_id、内容一致）", async () => {
    const r1 = await ask(aliceToken, Q_CACHE);
    expect(r1.statusCode).toBe(200);
    const b1 = r1.json() as QueryBody;
    expect(b1.evidence.some((e) => e.doc_id === DOC_CACHE)).toBe(true);
    expect(b1.answer ?? "").toContain("650");
    expect(b1.meta.cache_hit).toBeUndefined();
    firstQueryId = b1.query_id;
    firstAuthzGeneration = b1.meta.authz_generation;
    firstEvidenceId = b1.evidence.find(
      (e) => e.doc_id === DOC_CACHE,
    )!.evidence_id;

    const r2 = await ask(aliceToken, Q_CACHE);
    const b2 = r2.json() as QueryBody;
    expect(b2.meta.cache_hit).toBe(true);
    expect(b2.query_id).toBe(firstQueryId);
    expect(b2.answer ?? "").toContain("650");
  });

  it("缓存主体隔离：bob 同问不命中 alice 缓存，也看不到 alice 独有文档", async () => {
    const res = await ask(bobToken, Q_CACHE);
    expect(res.statusCode).toBe(200);
    const body = res.json() as QueryBody;
    expect(body.meta.cache_hit).toBeUndefined();
    expect(body.evidence.filter((e) => e.doc_id === DOC_CACHE)).toHaveLength(0);
    expect(res.body).not.toContain(MARKER_CACHE);
  });

  it("撤权后旧缓存立即失效：ACL 替换 + 代际提升后同问零泄漏", async () => {
    // 管理员把 DOC_CACHE 从 finance 改为 hr-only（撤 alice 的权）
    const put = await app.inject({
      method: "PUT",
      url: `/documents/${DOC_CACHE}/acl`,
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
    // 索引 token 异步重算（等价 reindex_doc_acl job 的动作；查询期还有 PDP 终审兜底）
    await reindexDocAcl(
      {
        pool,
        os: new OpenSearchClient(process.env["OPENSEARCH_NODE"]),
        embedder: new (
          await import("@kb/retrieval")
        ).DeterministicMockEmbedder(),
      },
      { tenantId: TENANT, docId: DOC_CACHE },
    );
    const res = await ask(aliceToken, Q_CACHE);
    expect(res.statusCode).toBe(200);
    const body = res.json() as QueryBody;
    // 旧缓存不可命中：cache_hit 缺失 + 该文档证据为 0 + 标记零出现
    expect(body.meta.cache_hit).toBeUndefined();
    expect(body.evidence.filter((e) => e.doc_id === DOC_CACHE)).toHaveLength(0);
    expect(res.body).not.toContain(MARKER_CACHE);
    // 代际已提升（缓存键成分变化是机制性失效来源）
    expect(body.meta.authz_generation).toBeGreaterThan(firstAuthzGeneration);
  });

  it("撤权后旧会话（token 仍有效）全部出口零返回", async () => {
    const headers = { authorization: `Bearer ${aliceToken}` };
    // 详情 404
    const detail = await app.inject({
      method: "GET",
      url: `/documents/${DOC_CACHE}`,
      headers,
    });
    expect(detail.statusCode).toBe(404);
    // 预览 404
    const preview = await app.inject({
      method: "GET",
      url: `/documents/${DOC_CACHE}/preview`,
      headers,
    });
    expect(preview.statusCode).toBe(404);
    // 旧 evidence_id 打不开（PDP 复核）
    const ev = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(firstEvidenceId)}`,
      headers,
    });
    expect(ev.statusCode).toBe(404);
    // 列表不含该文档
    const list = await app.inject({
      method: "GET",
      url: "/documents?limit=200",
      headers,
    });
    const listBody = list.json() as { items: { doc_id: string }[] };
    expect(listBody.items.some((i) => i.doc_id === DOC_CACHE)).toBe(false);
  });

  it("撤权后 SSE 旧会话零返回（流式出口同门控）", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/query/stream",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: Q_CACHE },
    });
    expect(res.statusCode).toBe(200);
    const frames = (res.body as string)
      .split("\n\n")
      .filter((f) => f.startsWith("event: result"));
    expect(frames.length).toBeGreaterThan(0);
    const result = JSON.parse(/data: (.+)/s.exec(frames[0]!)![1]!) as QueryBody;
    expect(result.evidence.filter((e) => e.doc_id === DOC_CACHE)).toHaveLength(
      0,
    );
    expect(res.body).not.toContain(MARKER_CACHE);
  });

  it("删除同步栅栏：tombstone 任务失败（dead）仍先阻断查询（索引未清也零泄漏）", async () => {
    // bob（hr）先建立引用
    const before = await ask(bobToken, Q_DEL);
    const beforeBody = before.json() as QueryBody;
    expect(beforeBody.evidence.some((e) => e.doc_id === DOC_DEL)).toBe(true);
    const evId = beforeBody.evidence.find(
      (e) => e.doc_id === DOC_DEL,
    )!.evidence_id;

    // 管理员删除：同事务竖栅栏（manifest.blocked），物理清理走异步任务
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${DOC_DEL}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "revocation test delete" },
    });
    expect(del.statusCode).toBe(200);

    // 模拟异步清理失败：apply_tombstone 任务置 dead（重试耗尽）
    const { rowCount } = await pool.query(
      `UPDATE job SET status = 'dead', last_error = 'simulated tombstone failure'
        WHERE job_type = 'apply_tombstone' AND payload->>'doc_id' = $1
          AND tenant_id = $2 AND status IN ('pending','running')`,
      [DOC_DEL, TENANT],
    );
    expect(rowCount).toBeGreaterThan(0);

    // 物理索引仍在（栅栏≠索引删除——证明阻断来自 manifest 同步栅栏）
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const chunks = await os.count("kb-chunks-*", {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { doc_id: DOC_DEL } },
        ],
      },
    });
    expect(chunks).toBeGreaterThan(0);

    // 但查询零返回（检索前置 token + manifest 终审 + PDP 三重兜底）
    const after = await ask(bobToken, Q_DEL);
    const afterBody = after.json() as QueryBody;
    expect(afterBody.evidence.filter((e) => e.doc_id === DOC_DEL)).toHaveLength(
      0,
    );
    expect(after.body).not.toContain(MARKER_DEL);
    // 旧引用 404；列表隐藏
    const ev = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(evId)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(ev.statusCode).toBe(404);
    const list = await app.inject({
      method: "GET",
      url: "/documents?limit=200",
      headers: { authorization: `Bearer ${bobToken}` },
    });
    const listBody = list.json() as { items: { doc_id: string }[] };
    expect(listBody.items.some((i) => i.doc_id === DOC_DEL)).toBe(false);
  });

  it("高优先级隔离：撤权/删除任务优先级高于普通摄入任务", async () => {
    const { rows } = await pool.query<{ priority: number }>(
      `SELECT priority FROM job
        WHERE job_type = 'apply_tombstone' AND payload->>'doc_id' = $1`,
      [DOC_DEL],
    );
    expect(rows.length).toBeGreaterThan(0);
    // 认领序 ORDER BY priority：tombstone=1 先于 index_version=3 / scan_version=4
    expect(Number(rows[0]!.priority)).toBe(1);
  });

  it("安全审计：拒绝与授权变更落审计表；仅 kb-admin 可读", async () => {
    // 触发一次 access.denied（alice 对已删除文档的读取检查）
    await app.inject({
      method: "GET",
      url: `/resources/${DOC_DEL}/access`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    // 普通用户 403
    const forbidden = await app.inject({
      method: "GET",
      url: "/admin/security-audit",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
    // admin 可查：撤权/删除/拒绝事件齐备且只含 id/原因码
    const res = await app.inject({
      method: "GET",
      url: "/admin/security-audit?limit=100",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      items: {
        action: string;
        resource_id: string | null;
        decision: string;
        reason: string | null;
      }[];
    };
    const actions = new Set(body.items.map((i) => i.action));
    expect(actions.has("acl.replaced")).toBe(true);
    expect(actions.has("document.deleted")).toBe(true);
    expect(actions.has("access.denied")).toBe(true);
    const delEntry = body.items.find(
      (i) => i.action === "document.deleted" && i.resource_id === DOC_DEL,
    );
    expect(delEntry).toBeDefined();
    expect(delEntry!.reason).not.toContain(MARKER_DEL);
    // 审计不含内容标记（脱敏：只有 id/动作/原因码）
    expect(JSON.stringify(body)).not.toContain(MARKER_CACHE);
    expect(JSON.stringify(body)).not.toContain(MARKER_DEL);
  });

  it("OpenAPI 调试出口 fail closed：未显式开启即 404", async () => {
    const prev = process.env["ENABLE_OPENAPI"];
    process.env["ENABLE_OPENAPI"] = "0";
    const off = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(off.statusCode).toBe(404);
    process.env["ENABLE_OPENAPI"] = "1";
    const on = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(on.statusCode).toBe(200);
    if (prev !== undefined) process.env["ENABLE_OPENAPI"] = prev;
  });
});
