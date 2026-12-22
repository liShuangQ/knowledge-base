/**
 * Step 10 Agent 端到端测试（make test-agent-e2e）：真实 PG/OS/Keycloak +
 * 缺省确定性 mock 网关（DeterministicAgentProvider，与 Step 6/9 同基线）。
 * 验收点（计划 Step 10）：
 * - 多步补证真实发生：检索 → （Wiki 有面时补检）→ 终局，模型调用数 ≥ 2；
 * - 终局 claims 的 evidence_ids 全部来自本次证据账本，且引用可经
 *   GET /query/evidence/:id 打开（版本 current；bob 打开他人证据 404）；
 * - transcript 可被下一次请求正确使用：同问题两次运行结果一致（确定性）；
 * - query_run 落账 route='agent'；answer_hash=sha256(answer)；
 * - SSE 流 progress 只有阶段枚举，result 与 POST 同构。
 */
import { createHash, randomUUID } from "node:crypto";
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
let aliceToken: string;
let bobToken: string;

const TENANT = "tenant:a";
const RUN = randomUUID().slice(0, 6);
const DOC_A = `doc:agt-e2e-a-${RUN}`;
const DOC_B = `doc:agt-e2e-b-${RUN}`;
const ALL_DOCS = [DOC_A, DOC_B];
const MARKER = `AGTE2E-${RUN}`;

interface AgentBody {
  query_id: string;
  mode: string;
  answer: string | null;
  answer_hash: string;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  evidence: {
    evidence_id: string;
    doc_id: string;
    version_id: string;
    page: number | null;
  }[];
  meta: {
    route: string;
    strategy: string;
    wiki_enabled: boolean;
    recalls: { bm25: number; vector: number };
    dropped_claims: number;
    agent: {
      outcome: "final" | "degraded";
      degraded: boolean;
      stop_reason: string;
      rounds: number;
      model_calls: number;
      tool_calls: number;
      denied_tool_calls: number;
      tools: string[];
    };
  };
}

async function ask(token: string, question: string) {
  const res = await app.inject({
    method: "POST",
    url: "/agent/query",
    headers: { authorization: `Bearer ${token}` },
    payload: { question },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as AgentBody;
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  [aliceToken, bobToken] = await Promise.all([
    fetchToken("alice"),
    fetchToken("bob"),
  ]);
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(deps, TENANT, ALL_DOCS);

  // 两个文档构成「需要多步补证」的问题：一个讲适用范围，一个讲上限数值
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_A,
    versionId: `agt-e2e-a-v1-${RUN}`,
    filename: "agt-e2e-a.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-agt-e2e-a-${RUN}`,
        type: "paragraph",
        text: `差旅制度 ${MARKER} 适用范围：本条例适用于全部正式员工，出差审批需提前 3 个工作日提交。`,
        section_path: ["差旅制度"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC_B,
    versionId: `agt-e2e-b-v1-${RUN}`,
    filename: "agt-e2e-b.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-agt-e2e-b-${RUN}`,
        type: "paragraph",
        text: `差旅制度 ${MARKER} 住宿标准：一线城市住宿报销上限为每晚 550 元，超支部分自理。`,
        section_path: ["差旅制度"],
        page: 2,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
});

afterAll(async () => {
  if (!hasDeps) return;
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  await cleanupDocs(makeIndexDeps(pool, os), TENANT, ALL_DOCS).catch(
    () => undefined,
  );
  await pool.end();
  await app.close();
});

d("Step 10：Agent 端到端（缺省确定性 mock 网关）", () => {
  it("多步补证 → 终局答案可验证、引用可打开", async () => {
    const body = await ask(aliceToken, `差旅制度 ${MARKER} 住宿报销上限是多少`);
    expect(body.meta.route).toBe("agent");
    expect(body.meta.strategy).toBe("auto");
    expect(body.meta.wiki_enabled).toBe(true);
    expect(body.meta.recalls).toBeDefined();
    expect(body.meta.agent.stop_reason).toBe("completed");
    expect(body.meta.agent.degraded).toBe(false);
    // 多步证据：至少一次检索工具 + 终局模型调用
    expect(body.meta.agent.tool_calls).toBeGreaterThanOrEqual(1);
    expect(body.meta.agent.model_calls).toBeGreaterThanOrEqual(2);
    expect(body.meta.agent.tools).toContain("search_raw");
    // 答案由通过校验的 claims 构成；引用全部在账本
    expect(body.claims.length).toBeGreaterThan(0);
    const evIds = new Set(body.evidence.map((e) => e.evidence_id));
    for (const c of body.claims) {
      expect(c.evidence_ids.length).toBeGreaterThan(0);
      expect(c.evidence_ids.every((id) => evIds.has(id))).toBe(true);
    }
    expect(body.answer).toContain("550");
    // answer_hash = sha256(answer)
    expect(body.answer_hash).toBe(
      createHash("sha256")
        .update(body.answer ?? "")
        .digest("hex"),
    );

    // 引用可打开（与 /query 共用证据账本），版本 current
    const ev = body.evidence[0]!;
    const opened = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(ev.evidence_id)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(opened.statusCode).toBe(200);
    const openedBody = opened.json() as {
      query_id: string;
      version_current: boolean;
    };
    expect(openedBody.query_id).toBe(body.query_id);
    expect(openedBody.version_current).toBe(true);

    // bob（hr）打开 alice 的 Agent 证据 → 404（主体隔离）
    const bobOpened = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(ev.evidence_id)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobOpened.statusCode).toBe(404);

    // query_run 落账 route='agent'（迁移 017 放开的枚举）
    const { rows } = await pool.query(
      `SELECT route, mode, model, retrieval_strategy, include_wiki
         FROM query_run WHERE id = $1`,
      [body.query_id],
    );
    expect(rows[0]?.route).toBe("agent");
    expect(rows[0]?.mode).toBe(body.mode);
    expect(rows[0]?.retrieval_strategy).toBe("auto");
    expect(rows[0]?.include_wiki).toBe(true);
  });

  it("确定性重放：同问题两次运行结果一致（transcript 驱动）", async () => {
    const q = `差旅制度 ${MARKER} 适用范围`;
    const r1 = await ask(aliceToken, q);
    const r2 = await ask(aliceToken, q);
    // claim 文本/引用数一致；evidence_id 按 run 分配（ev:uuid，与 /query 同设计）
    expect(r1.claims.map((c) => c.text)).toEqual(r2.claims.map((c) => c.text));
    expect(r1.claims.map((c) => c.evidence_ids.length)).toEqual(
      r2.claims.map((c) => c.evidence_ids.length),
    );
    expect(r1.answer).toBe(r2.answer);
    expect(r1.meta.agent.stop_reason).toBe(r2.meta.agent.stop_reason);
    expect(r1.query_id).not.toBe(r2.query_id);
  });

  it("SSE 流：progress 只有阶段枚举，result 与 POST 同构", async () => {
    const question = `差旅制度 ${MARKER} 住宿报销上限是多少`;
    const posted = await ask(aliceToken, question);
    const res = await app.inject({
      method: "POST",
      url: "/agent/query/stream",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question },
    });
    expect(res.statusCode).toBe(200);
    const raw = res.body;
    const blocks = raw.split("\n\n").filter((b) => b.startsWith("event:"));
    const stages: string[] = [];
    let resultBody: AgentBody | undefined;
    for (const block of blocks) {
      const event = block.match(/event: (.*)/)?.[1];
      const data = block.match(/data: (.*)/)?.[1];
      if (event === "progress") {
        stages.push((JSON.parse(data!) as { stage: string }).stage);
      } else if (event === "result") {
        resultBody = JSON.parse(data!) as AgentBody;
      }
    }
    expect(stages.length).toBeGreaterThan(0);
    expect(stages).toContain("planning");
    expect(stages).toContain("executing");
    expect(stages).toContain("verifying");
    expect(resultBody).toBeDefined();
    // 同一实现同输入 → 同 claims 文本/answer（与 POST 一致；evidence_id 按 run 分配）
    expect(resultBody!.claims.map((c) => c.text)).toEqual(
      posted.claims.map((c) => c.text),
    );
    expect(resultBody!.answer).toBe(posted.answer);
    expect(resultBody!.meta.route).toBe("agent");
  });

  it("无证据问题：拒答（fail closed，不拼凑答案）", async () => {
    const body = await ask(
      aliceToken,
      // 仅保留唯一无意义词，避免共享租户里的其他文档因常见词产生词法重叠
      `量子纠缠退相干 ${MARKER}XYZ`,
    );
    expect(body.mode).toBe("refusal");
    expect(body.answer).toBeNull();
    expect(body.claims).toHaveLength(0);
  });
});
