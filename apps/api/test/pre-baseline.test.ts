/**
 * pre-baseline 防退化测试（并入 make test-retrieval，计划 Step 6.9）。
 * - 重新计算 Recall@k / MRR 并断言不低于门禁（THRESHOLDS）
 * - 校验 docs/eval/pre-baseline.md 与数据文件同步（sha256 一致）
 * - 校验标注不由检索结果生成（annotated_from=corpus 固定值 + 文件在 git 内人工维护）
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

let pool: Pool;
let os: OpenSearchClient;

beforeAll(async () => {
  if (!hasDeps) return;
  pool = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
});

afterAll(async () => {
  if (!hasDeps) return;
  await pool.end();
});

d("pre-baseline：链路回归与防退化门禁", () => {
  it("标注文件：全部查询 annotated_from=corpus（人工固定，非检索反推）", async () => {
    const { loadQueries } = await import("./pre-baseline-lib.js");
    const queries = loadQueries();
    expect(queries.length).toBeGreaterThanOrEqual(10);
    for (const q of queries) {
      expect(q.annotated_from).toBe("corpus");
      expect(q.gold_blocks.length).toBeGreaterThan(0);
      expect(q.question.length).toBeGreaterThan(3);
    }
  });

  it("种子语料实测 Recall@5/Recall@10/MRR@10 不低于门禁，且无过期文档泄漏", async () => {
    const lib = await import("./pre-baseline-lib.js");
    const queries = lib.loadQueries();
    await lib.seedEvalCorpus(pool, os);
    try {
      const result = await lib.runPreBaseline(pool, os, queries);
      if (result.expiredLeaked) {
        console.error(
          "过期文档泄漏 top-k：",
          result.outcomes
            .filter((o) =>
              o.ranked.some((r) => r.docId === "doc:eval-old-expired"),
            )
            .map((o) => o.id),
        );
      }
      expect(result.expiredLeaked).toBe(false);
      expect(result.recallAt5).toBeGreaterThanOrEqual(lib.THRESHOLDS.recallAt5);
      expect(result.recallAt10).toBeGreaterThanOrEqual(
        lib.THRESHOLDS.recallAt10,
      );
      expect(result.mrrAt10).toBeGreaterThanOrEqual(lib.THRESHOLDS.mrrAt10);
    } finally {
      await lib.teardownEvalCorpus(pool, os);
    }
  });

  it("docs/eval/pre-baseline.md 与数据文件同步（sha256 一致）且包含防退化声明", async () => {
    const lib = await import("./pre-baseline-lib.js");
    const doc = readFileSync(lib.DOC_PATH, "utf8");
    const sha = lib.queriesSha256();
    expect(doc).toContain(sha);
    expect(doc).toContain("不代表真实语义质量");
    expect(doc).toContain("annotated_from");
    expect(doc).toContain("禁止从检索结果反推");
    // 指标表存在且含门禁行
    expect(doc).toMatch(/Recall@5\s*\|/);
    expect(doc).toMatch(/MRR@10\s*\|/);
  });
});
