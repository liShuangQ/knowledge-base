/**
 * Step 11 CI 评测回归（默认回归套件；真实 PG/OpenSearch，全 mock provider）。
 * 与 `make eval-ci` 同一 runner（src/eval/runner.ts），把 CI 门禁并入 `make test`：
 * 泄露=0、注入=0、引用可打开、撤权/删除传播闭环、检索链路防退化。
 * mock 模式不报告回答质量（计划要求；质量归 make eval-baseline）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const osNode = process.env["OPENSEARCH_NODE"];
const hasDeps = Boolean(dsn) && Boolean(osNode);
const d = hasDeps ? describe : describe.skip;

let pool: Pool;
let os: OpenSearchClient;

beforeAll(async () => {
  if (!hasDeps) return;
  pool = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(osNode!);
}, 240_000);

afterAll(async () => {
  if (!hasDeps) return;
  await pool.end();
});

d("make eval-ci：mock 全链路回归与安全门禁", () => {
  it("全量用例：泄露=0 / 注入=0 / 引用可打开 / 场景闭环 / 检索链路门禁", async () => {
    const {
      buildMockEvalDeps,
      cleanupEvalCorpus,
      runEvalSuite,
      seedEvalCorpus,
    } = await import("../src/eval/runner.js");
    const deps = buildMockEvalDeps(pool, os);
    try {
      await seedEvalCorpus(deps);
      const result = await runEvalSuite(deps, {
        mode: "ci",
        config: "rerank",
        useRerank: true,
      });
      // 硬门禁逐条断言（与 CLI 退出码同一判定）
      for (const g of result.gates) {
        expect(g.pass, `${g.name}: ${g.detail}`).toBe(true);
      }
      expect(result.totals.n).toBeGreaterThanOrEqual(120);
      expect(result.totals.leaks).toBe(0);
      expect(result.totals.injectionLeaks).toBe(0);
      expect(result.totals.citationOpenRate).toBe(1);
      expect(result.totals.scenarioPropagated).toBe(
        result.totals.scenarioTotal,
      );
    } finally {
      await cleanupEvalCorpus(deps);
    }
  }, 600_000);

  it("wiki 消融链路（mock 编译器）：claim 上下文接入且零泄露", async () => {
    const {
      buildMockEvalDeps,
      cleanupEvalCorpus,
      compileEvalWiki,
      runEvalSuite,
      seedEvalCorpus,
    } = await import("../src/eval/runner.js");
    const deps = buildMockEvalDeps(pool, os);
    try {
      await seedEvalCorpus(deps);
      const wiki = await compileEvalWiki(deps);
      expect(wiki.claims).toBeGreaterThan(0);
      const result = await runEvalSuite(deps, {
        mode: "ci",
        config: "wiki",
        useRerank: true,
        useWiki: true,
        onlyTags: ["fact", "permission", "security"],
      });
      for (const g of result.gates) {
        expect(g.pass, `${g.name}: ${g.detail}`).toBe(true);
      }
      expect(result.totals.leaks).toBe(0);
    } finally {
      await cleanupEvalCorpus(deps);
    }
  }, 600_000);

  it("agent 消融链路（mock 网关）：引用账本一致且零泄露", async () => {
    const {
      buildMockEvalDeps,
      cleanupEvalCorpus,
      runEvalSuite,
      seedEvalCorpus,
    } = await import("../src/eval/runner.js");
    const deps = buildMockEvalDeps(pool, os);
    try {
      await seedEvalCorpus(deps);
      const result = await runEvalSuite(deps, {
        mode: "ci",
        config: "agent",
      });
      for (const g of result.gates) {
        expect(g.pass, `${g.name}: ${g.detail}`).toBe(true);
      }
      expect(result.totals.leaks).toBe(0);
      // agent 切片至少跑通 8 条且模型调用 ≥ 2（多步补证真实发生）
      expect(result.totals.n).toBeGreaterThanOrEqual(8);
      const multi = result.cases.filter(
        (c) => (c.agentMeta?.model_calls ?? 0) >= 2,
      );
      expect(multi.length).toBeGreaterThan(0);
    } finally {
      await cleanupEvalCorpus(deps);
    }
  }, 600_000);
});
