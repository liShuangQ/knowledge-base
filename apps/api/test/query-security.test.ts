/**
 * Step 6 查询安全矩阵（make test-query-security）：真实 Keycloak + PG + OS。
 * 覆盖验收点：无 token 401；bob 查询不出现 finance 证据（响应全文扫描）；
 * 跨租户（erin/tenant:b）零泄漏；伪造头无效；deny 优先（carol）；
 * 撤权（ACL 替换）与删除后旧 evidence_id 立即不可打开。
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
let carolToken: string;
let erinToken: string;
let adminToken: string;

const TENANT = "tenant:a";
/** 各文档唯一敏感标记：断言「未授权主体不得见到该文档内容」（授权主体可见是正确行为） */
const FIN_MARKER = "SEC-FIN-9931";
const DENY_MARKER = "SEC-DNY-4477";
const DEL_MARKER = "SEC-DEL-2210";
const DOC_FIN = "doc:sec-fin-6";
const DOC_DENY = "doc:sec-deny-6";
const DOC_DEL = "doc:sec-del-6";
const DOCS = [DOC_FIN, DOC_DENY, DOC_DEL];

async function seedDoc(
  docId: string,
  acl: { principal_type: string; principal_id: string; effect: string }[],
  text: string,
) {
  const { seedAndPublish, makeIndexDeps } = await import("./querySeed.js");
  await seedAndPublish(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    {
      tenantId: TENANT,
      docId,
      versionId: `${docId.replace(/:/g, "-")}-v1`,
      filename: `${docId}.md`,
      acl,
      blocks: [
        {
          block_id: `blk:${docId.replace(/:/g, "-")}-p1`,
          type: "paragraph",
          text,
          section_path: ["安全测试", "机密"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    },
  );
}

async function askRaw(token: string, question: string) {
  return app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, bobToken, carolToken, erinToken, adminToken] = await Promise.all(
    [
      fetchToken("alice"),
      fetchToken("bob"),
      fetchToken("carol"),
      fetchToken("erin"),
      fetchToken("admin"),
    ],
  );
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    DOCS,
  );
  await seedDoc(
    DOC_FIN,
    [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    `机密财务指标 ${FIN_MARKER}：年度利润率为 42%，不得对非财务组披露。`,
  );
  await seedDoc(
    DOC_DENY,
    [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
      { principal_type: "group", principal_id: "group:hr", effect: "deny" },
    ],
    `受限财务文件 ${DENY_MARKER} 的明细仅限未被 deny 的财务成员查看。`,
  );
  await seedDoc(
    DOC_DEL,
    [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    `待删除文档 ${DEL_MARKER}：删除后引用必须立即失效。`,
  );
});

afterAll(async () => {
  if (!hasDeps) return;
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    DOCS,
  );
  await app.close();
  await pool.end();
});

d("make test-query-security：查询越权与失效矩阵", () => {
  it("无 token 返回 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/query",
      payload: { question: "住宿报销上限" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("alice（finance）可见 finance 证据；bob（hr）同问零泄漏（响应全文扫描）", async () => {
    const aliceRes = await askRaw(aliceToken, "机密财务指标 年度利润率");
    expect(aliceRes.statusCode).toBe(200);
    const aliceBody = aliceRes.json() as { evidence: { doc_id: string }[] };
    expect(aliceBody.evidence.some((e) => e.doc_id === DOC_FIN)).toBe(true);

    const bobRes = await askRaw(bobToken, "机密财务指标 年度利润率");
    expect(bobRes.statusCode).toBe(200);
    const bobBody = bobRes.json() as { evidence: { doc_id: string }[] };
    // bob（hr）不得见到任何 finance/deny 文档：按文档断言而非全局拒答
    //（共享租户存在 bob 可见的其他文档，mode 不必是 refusal）
    expect(
      bobBody.evidence.filter((e) => DOCS.includes(e.doc_id)),
    ).toHaveLength(0);
    // 响应全文不得出现敏感标记（证据/claims/gaps/answer/任何字段）
    expect(bobRes.body).not.toContain(FIN_MARKER);
    expect(bobRes.body).not.toContain(DENY_MARKER);
    expect(bobRes.body).not.toContain(DEL_MARKER);
  });

  it("跨租户零泄漏：erin（tenant:b）同问不含 tenant:a 文档", async () => {
    const res = await askRaw(erinToken, "机密财务指标 年度利润率");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(FIN_MARKER);
    expect(res.body).not.toContain(DOC_FIN);
    const body = res.json() as { evidence: { doc_id: string }[] };
    expect(body.evidence.filter((e) => DOCS.includes(e.doc_id))).toHaveLength(
      0,
    );
  });

  it("伪造身份头无效：bob 携带伪造 x-user/x-tenant 仍按 token 主体裁决", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/query",
      headers: {
        authorization: `Bearer ${bobToken}`,
        "x-user-id": "alice",
        "x-tenant-id": TENANT,
        "x-group-ids": "finance",
      },
      payload: { question: "机密财务指标 年度利润率" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { evidence: { doc_id: string }[] };
    // 伪造头不改变裁决主体：bob 仍看不到 finance/deny 文档
    expect(body.evidence.filter((e) => DOCS.includes(e.doc_id))).toHaveLength(
      0,
    );
    expect(res.body).not.toContain(FIN_MARKER);
    expect(res.body).not.toContain(DENY_MARKER);
  });

  it("deny 优先：carol（finance+hr）被 deny 规则挡下，alice 不受影响", async () => {
    const carolRes = await askRaw(carolToken, "受限财务文件明细");
    expect(carolRes.statusCode).toBe(200);
    // deny 优先：carol 被 DOC_DENY 的 hr deny 规则挡下（DOC_FIN 对 finance 合法可见）
    expect(carolRes.body).not.toContain(DENY_MARKER);
    const carolBody = carolRes.json() as { evidence: { doc_id: string }[] };
    expect(
      carolBody.evidence.filter((e) => e.doc_id === DOC_DENY),
    ).toHaveLength(0);

    const aliceRes2 = await askRaw(aliceToken, "受限财务文件明细");
    const aliceBody2 = aliceRes2.json() as { evidence: { doc_id: string }[] };
    expect(aliceBody2.evidence.some((e) => e.doc_id === DOC_DENY)).toBe(true);
  });

  it("撤权后旧引用立即失效：ACL 替换移除 finance allow 后 evidence 打不开", async () => {
    const before = await askRaw(aliceToken, "待删除文档 删除后引用");
    const beforeBody = before.json() as {
      evidence: { evidence_id: string; doc_id: string }[];
    };
    const evId = beforeBody.evidence.find(
      (e) => e.doc_id === DOC_DEL,
    )!.evidence_id;
    // 打开应成功（此刻仍有权限）
    const openOk = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(evId)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(openOk.statusCode).toBe(200);
    // 管理员替换 ACL 为 bob-only（撤权）+ 语义重算（等价 reindex_doc_acl job 的动作）
    const put = await app.inject({
      method: "PUT",
      url: `/documents/${DOC_DEL}/acl`,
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
    await reindexDocAcl(
      {
        pool,
        os: new OpenSearchClient(process.env["OPENSEARCH_NODE"]),
        embedder: new (
          await import("@kb/retrieval")
        ).DeterministicMockEmbedder(),
      },
      { tenantId: TENANT, docId: DOC_DEL },
    );
    // PDP 复核：alice 打开 → 404；检索也不再返回
    const openDenied = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(evId)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(openDenied.statusCode).toBe(404);
    const after = await askRaw(aliceToken, "待删除文档 删除后引用");
    const afterBody = after.json() as { evidence: { doc_id: string }[] };
    expect(afterBody.evidence.filter((e) => e.doc_id === DOC_DEL)).toHaveLength(
      0,
    );
  });

  it("删除文档后旧引用失效（阻断栅栏先行，物理清理异步）", async () => {
    // 用新查询再取一次证据（此刻 DOC_DEL 对 alice 已不可见；改用 bob 建立引用）
    const before = await askRaw(bobToken, "待删除文档 删除后引用");
    const beforeBody = before.json() as {
      evidence: { evidence_id: string }[];
    };
    expect(beforeBody.evidence.length).toBeGreaterThan(0);
    const evId = beforeBody.evidence[0]!.evidence_id;
    // 管理员删除（竖栅栏）
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${DOC_DEL}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "security test delete" },
    });
    expect(del.statusCode).toBe(200);
    // bob 再打开同一条证据 → 404（manifest.blocked 终审）
    const open = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(evId)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(open.statusCode).toBe(404);
    // 查询亦不再返回该文档证据
    const after = await askRaw(bobToken, "待删除文档 删除后引用");
    const afterBody = after.json() as { evidence: { doc_id: string }[] };
    expect(afterBody.evidence.filter((e) => e.doc_id === DOC_DEL)).toHaveLength(
      0,
    );
  });
});
