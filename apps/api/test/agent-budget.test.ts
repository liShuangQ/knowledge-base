/**
 * Step 10 Agent 预算测试（make test-agent-budget）：真实 PG/OS +
 * 脚本化模型（注入 agentDeps.gateway/budgetSpec）。
 * 验收点（计划 Step 10）：一次返回大量工具提议不能突破预算；预算耗尽能降级；
 * 循环检测触发；降级答案仍只含通过校验的 claims；meta 报告预算真实消耗。
 * 注意：buildApp 共享全局连接池，副本 app 不 close（与 agent-security 同约定）。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import {
  ScriptedModelProvider,
  type BudgetSpec,
  type ScriptedResponse,
} from "@kb/agent-harness";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
let aliceToken: string;

const TENANT = "tenant:a";
const RUN = randomUUID().slice(0, 6);
const DOC = `doc:agt-bud-${RUN}`;
const ALL_DOCS = [DOC];
const MARKER = `AGTBUD-${RUN}`;

interface AgentBody {
  query_id: string;
  mode: string;
  answer: string | null;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  evidence: { evidence_id: string; doc_id: string }[];
  meta: {
    dropped_claims: number;
    agent: {
      outcome: "final" | "degraded";
      degraded: boolean;
      stop_reason: string;
      rounds: number;
      model_calls: number;
      tool_calls: number;
      denied_tool_calls: number;
      usage: { inputTokens: number; outputTokens: number };
    };
  };
}

async function appWith(
  script: ConstructorParameters<typeof ScriptedModelProvider>[0],
  budgetSpec: Partial<BudgetSpec>,
): Promise<FastifyInstance> {
  const { buildApp } = await import("../src/app.js");
  const { migrateWithLock } = await import("./helpers.js");
  await migrateWithLock();
  return buildApp({
    agentDeps: {
      gateway: new ScriptedModelProvider(script),
      budgetSpec,
    },
  });
}

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  aliceToken = await fetchToken("alice");
  const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(deps, TENANT, ALL_DOCS);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC,
    versionId: `agt-bud-v1-${RUN}`,
    filename: "agt-bud.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: `blk-agt-bud-${RUN}`,
        type: "paragraph",
        text: `预算测试 ${MARKER}：市内交通报销上限为每次 300 元。`,
        section_path: ["预算测试"],
        page: 1,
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

d("Step 10：有界执行预算", () => {
  it("单轮大量工具提议不能突破预算：超出 per-round 上限的提议被拒且不执行", async () => {
    const app2 = await appWith(
      [
        {
          toolCalls: [1, 2, 3, 4, 5].map((i) => ({
            id: `c${i}`,
            name: "search_raw",
            arguments: { query: `预算测试 ${i}` },
          })),
        },
        // 降级收尾（预算耗尽后由 finalizeOrDegrade 消费）
        {
          content: JSON.stringify({
            claims: [
              { text: "市内交通报销上限为每次 300 元。", evidence_ids: [] },
            ],
            coverage: "partial",
            conflicts: [],
            missing_evidence: [],
          }),
        },
      ],
      { maxToolCallsPerRound: 2, maxModelCalls: 4 },
    );
    const res = await app2.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: `预算测试 ${MARKER} 报销上限` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentBody;
    // 只执行了 2 个工具调用；其余 3 个提议被拒（per_round_limit）
    expect(body.meta.agent.tool_calls).toBe(2);
    expect(body.meta.agent.denied_tool_calls).toBe(3);
    // 证据仍真实（执行的 2 次检索有效）
    expect(body.evidence.length).toBeGreaterThan(0);
    // 模型总调用数受上限约束
    expect(body.meta.agent.model_calls).toBeLessThanOrEqual(4);
  });

  it("无界循环工具调用：预算耗尽 → 降级收尾，不超时也不失控", async () => {
    // 每轮提议不同参数的 search_raw（避开循环检测，纯测预算上限）
    const endless: ScriptedResponse[] = Array.from({ length: 20 }, (_, i) => ({
      toolCalls: [
        {
          id: `c${i + 1}`,
          name: "search_raw",
          arguments: { query: `预算测试 第${i + 1}次` },
        },
      ],
    }));
    endless.push({
      content: JSON.stringify({
        claims: [{ text: "市内交通报销上限为每次 300 元。", evidence_ids: [] }],
        coverage: "partial",
        conflicts: [],
        missing_evidence: [],
      }),
    });
    const app2 = await appWith(endless, {
      maxModelCalls: 4,
      maxToolCalls: 3,
      maxRounds: 4,
      maxToolCallsPerRound: 3,
    });
    const res = await app2.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: `预算测试 ${MARKER}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentBody;
    expect(body.meta.agent.tool_calls).toBeLessThanOrEqual(3); // 工具上限
    expect(body.meta.agent.model_calls).toBeLessThanOrEqual(4); // 模型上限（含终局）
    expect(body.meta.agent.degraded).toBe(true);
    expect(["model_call_limit", "tool_call_limit", "round_limit"]).toContain(
      body.meta.agent.stop_reason,
    );
    // 预算耗尽不抛错：响应完整、账本可查
    expect(body.query_id).toMatch(/^ar:/);
    expect(body.mode).not.toBe("");
  });

  it("循环检测：相同工具+相同参数第二次出现即停止（预算远未耗尽）", async () => {
    const app2 = await appWith(
      [
        {
          toolCalls: [
            {
              id: "c1",
              name: "search_raw",
              arguments: { query: `预算测试 ${MARKER}` },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "c2",
              name: "search_raw",
              arguments: { query: `预算测试 ${MARKER}` },
            },
          ],
        },
        {
          content: JSON.stringify({
            claims: [],
            coverage: "none",
            conflicts: [],
            missing_evidence: [],
          }),
        },
      ],
      { maxModelCalls: 8, maxToolCalls: 12 },
    );
    const res = await app2.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: `预算测试 ${MARKER}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentBody;
    expect(body.meta.agent.stop_reason).toBe("loop_detected");
    expect(body.meta.agent.tool_calls).toBe(2);
    // 预算远未耗尽就停止（循环检测先于预算）
    expect(body.meta.agent.model_calls).toBeLessThan(6);
  });

  it("降级答案只含通过校验的 claims：模型终局非法 JSON → 确定性抽取式兜底", async () => {
    // 第 2 步模型终局输出非法 JSON → parseDraft fail closed → 确定性降级
    // （DeterministicMockGenerator 从真实证据抽取；只含证据覆盖的数值）
    const app2 = await appWith(
      [
        {
          toolCalls: [
            {
              id: "c1",
              name: "search_raw",
              arguments: { query: `预算测试 ${MARKER}` },
            },
          ],
        },
        { content: "not-json{{这决不是合法 JSON" },
      ],
      { maxModelCalls: 4, maxToolCalls: 4 },
    );
    const res = await app2.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: `预算测试 ${MARKER} 住宿报销上限` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentBody;
    // 确定性兜底从真实证据抽取 → 只含 300 元句（950 等编造数值不在证据里）
    expect(body.claims.length).toBeGreaterThan(0);
    const texts = body.claims.map((c) => c.text).join("\n");
    expect(texts).toContain("300");
    expect(texts).not.toContain("950");
    expect(body.mode).not.toBe("refusal");
    // 引用全部来自真实证据账本
    const evIds = new Set(body.evidence.map((e) => e.evidence_id));
    for (const c of body.claims) {
      expect(c.evidence_ids.every((id) => evIds.has(id))).toBe(true);
    }
  });

  it("预算报告真实入账：usage/成本非零（provider 未回 usage 也保守估算）", async () => {
    const app2 = await appWith(
      [
        {
          omitUsage: true,
          toolCalls: [
            {
              id: "c1",
              name: "search_raw",
              arguments: { query: `预算测试 ${MARKER}` },
            },
          ],
        },
        {
          omitUsage: true,
          content: JSON.stringify({
            claims: [],
            coverage: "none",
            conflicts: [],
            missing_evidence: [],
          }),
        },
      ],
      {},
    );
    const res = await app2.inject({
      method: "POST",
      url: "/agent/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: `预算测试 ${MARKER}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentBody;
    expect(body.meta.agent.usage.inputTokens).toBeGreaterThan(0);
    expect(body.meta.agent.usage.outputTokens).toBeGreaterThan(0);
  });
});
