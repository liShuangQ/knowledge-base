/**
 * P1-8 问答生成降级兜底：
 * - 真实 provider 不可达/输出非法 → 回退确定性证据摘录（不再整体拒答）
 * - 仅在已检索到证据时降级；无证据仍 fail closed（no_evidence）
 * - 降级必须走同一条第 5 道校验（不跳过安全门）
 * - 降级响应带 degraded 标记与说明行（UI 明示，不伪装成正常 AI 回答）
 * - 降级结果不进安全缓存（服务恢复后重试真实生成）
 *
 * 注意：getPool() 是进程级单例，degradedApp.close() 会连带释放共享 pool——
 * 因此降级实例不逐用例 close（vitest 进程结束统一回收），避免污染后续用例。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { buildApp } from "../src/app.js";
import {
  GenerationError,
  type GenerationProvider,
} from "../src/services/generationService.js";
import { fetchToken, auth, migrateWithLock } from "./helpers.js";

let app: FastifyInstance; // 正常链路实例（mock generator）
let degradedApp: FastifyInstance; // 恒失败 generator 实例（全文件共用，不 close）
let pool: Pool;

const TENANT = "tenant:a";
const DOC = "doc:degraded-mode";
const VERSION = "ver:degraded-mode-1";
const QUESTION = "差旅住宿报销上限是多少";

/** 恒抛 GenerationError 的生成器：模拟真实 provider 不可达 */
function failingGenerator(): GenerationProvider {
  return {
    model: "failing-provider",
    async generate() {
      throw new GenerationError("生成服务不可达（测试注入）");
    },
  } as GenerationProvider;
}

beforeAll(async () => {
  await migrateWithLock();
  app = await buildApp();
  degradedApp = await buildApp({
    queryDeps: { generator: failingGenerator() },
  });
  pool = new Pool({ connectionString: process.env["DATABASE_URL"] });
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  const deps = makeIndexDeps(
    pool,
    new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
  );
  await cleanupDocs(deps, TENANT, [DOC]);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC,
    versionId: VERSION,
    filename: "差旅报销制度.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:degraded-p1",
        type: "paragraph",
        text: "员工出差住宿费用一线城市每晚上限为 600 元，其他城市每晚上限为 450 元。",
        section_path: ["差旅报销制度", "住宿标准"],
        page: 1,
        bbox: [10, 20, 300, 60],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
});

afterAll(async () => {
  const { cleanupDocs, makeIndexDeps } = await import("./querySeed.js");
  await cleanupDocs(
    makeIndexDeps(pool, new OpenSearchClient(process.env["OPENSEARCH_NODE"]!)),
    TENANT,
    [DOC],
  );
  await pool.end();
  await degradedApp.close();
  await app.close();
});

describe("P1-8 生成降级兜底（/query）", () => {
  it("有证据 + 生成失败 → degraded 模式 + 摘录答案 + 说明行", async () => {
    const token = await fetchToken("alice");
    const res = await degradedApp.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      payload: { question: QUESTION },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.mode).toBe("degraded");
    expect(body.degraded).toBe(true);
    // 降级必须仍产出可验证 claims（摘录自证据，过第 5 道校验）
    expect(body.claims.length).toBeGreaterThan(0);
    expect(body.answer).toContain("证据原文摘录");
    // 证据包仍在（用户可点开验证）
    expect(body.evidence.length).toBeGreaterThan(0);
  });

  it("无证据 + 生成失败 → 仍 fail closed 拒答（no_evidence）", async () => {
    const token = await fetchToken("alice");
    const res = await degradedApp.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      // 用不存在的业务域过滤构造零证据：授权门后无候选，生成不会被调到
      payload: {
        question: QUESTION,
        domain: "zzz-nonexistent",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.mode).toBe("refusal");
    expect(body.refusal_reason).toBe("no_evidence");
    expect(body.answer).toBeNull();
  });

  it("降级响应不进安全缓存（服务恢复后重试真实生成）", async () => {
    const token = await fetchToken("alice");
    const q = QUESTION;
    const r1 = await degradedApp.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      payload: { question: q },
    });
    expect(r1.json().mode).toBe("degraded");
    // 同一问题第二次：不应命中缓存（cache_hit 不出现）——降级不缓存
    const r2 = await degradedApp.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      payload: { question: q },
    });
    expect(r2.json().mode).toBe("degraded");
    expect(r2.json().meta.cache_hit).toBeUndefined();
  });
});

describe("P1-8 降级与正常链路互斥（缓存隔离）", () => {
  it("正常链路出 answer/partial；降级实例同问题仍走降级路径", async () => {
    const token = await fetchToken("alice");
    const q = QUESTION;
    const r1 = await app.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      payload: { question: q },
    });
    expect(r1.statusCode).toBe(200);
    expect(["answer", "partial"]).toContain(r1.json().mode);
    // 降级实例的同问题：仍走降级路径（各自独立缓存实例，不互相污染）
    const r2 = await degradedApp.inject({
      method: "POST",
      url: "/query",
      headers: auth(token),
      payload: { question: q },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().mode).toBe("degraded");
  });
});
