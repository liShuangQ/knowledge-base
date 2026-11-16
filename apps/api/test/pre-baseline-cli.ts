/**
 * pre-baseline CLI：种子评测语料 → 跑检索链路 → 回写 docs/eval/pre-baseline.md。
 * 用法：pnpm --filter @kb/api run pre-baseline（需先 make up + make migrate）
 */
import { writeFileSync } from "node:fs";
import { Pool } from "pg";
import {
  DeterministicReranker,
  MOCK_EMBEDDING_DIM,
  MOCK_EMBEDDING_MODEL,
  OpenSearchClient,
  RETRIEVAL_PIPELINE_VERSION,
  RERANK_PIPELINE_VERSION,
} from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";
import { runMigrations } from "../src/scripts/migrate-lib.js";
import {
  DOC_PATH,
  loadQueries,
  renderDoc,
  runPreBaseline,
  seedEvalCorpus,
  teardownEvalCorpus,
} from "./pre-baseline-lib.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
if (!dsn) throw new Error("DATABASE_URL 未配置");
if (!process.env["OPENSEARCH_NODE"]) throw new Error("OPENSEARCH_NODE 未配置");

const pool = new Pool({ connectionString: dsn });
const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);

try {
  await runMigrations(dsn);
  const queries = loadQueries();
  await seedEvalCorpus(pool, os);
  const result = await runPreBaseline(pool, os, queries);
  const doc = renderDoc(result, {
    date: new Date().toISOString().slice(0, 10),
    retrievalVersion: RETRIEVAL_PIPELINE_VERSION,
    rerankVersion: RERANK_PIPELINE_VERSION,
    rerankProvider: new DeterministicReranker().provider,
    embeddingModel: MOCK_EMBEDDING_MODEL,
    embeddingDim: MOCK_EMBEDDING_DIM,
  });
  writeFileSync(DOC_PATH, doc, "utf8");
  console.log(
    `pre-baseline 完成：Recall@5=${result.recallAt5.toFixed(3)} Recall@10=${result.recallAt10.toFixed(3)} MRR@10=${result.mrrAt10.toFixed(3)} 过期泄漏=${result.expiredLeaked}`,
  );
  console.log(`报告已写入 ${DOC_PATH}`);
} finally {
  await teardownEvalCorpus(pool, os);
  await pool.end();
}
