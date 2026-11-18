/**
 * 索引代际切换脚本（Step 10 真实嵌入接入后的测试/生产共存工具）。
 * 背景：开发与测试共享同一 PG/OS。生产 active 代际为真实嵌入指纹
 * （EMBEDDING_PROVIDER=openai），而集成测试按仓库纪律强制 mock
 * （helpers.ts 钉死）——单文档 indexVersion 在指纹不匹配时 fail closed，
 * 套件会整批失败。本脚本在两种指纹间显式蓝绿切换：
 *   tsx src/scripts/reindex.ts            # 按 .env 当前配置（生产语义）
 *   tsx src/scripts/reindex.ts --mock     # 强制 mock 嵌入（测试前置）
 * 指纹已一致时 no-op（rebuildGeneration 自身幂等判断），全量切换约 30-60s。
 */
import { Pool } from "pg";
import {
  OpenSearchClient,
  buildEmbedder,
  getActiveGeneration,
  pipelineFingerprint,
  resolvePipeline,
  rebuildGeneration,
} from "@kb/retrieval";
import { loadEnvFile } from "../lib/env.js";

loadEnvFile();
const force = process.argv.includes("--force");
if (process.argv.includes("--mock")) {
  process.env["EMBEDDING_PROVIDER"] = "mock";
  delete process.env["EMBEDDING_MODEL"];
  delete process.env["EMBEDDING_DIM"];
}

const pipeline = resolvePipeline();
const wantFp = pipelineFingerprint(pipeline);
console.log(
  `reindex: embedding=${pipeline.embedding.provider} model=${pipeline.embedding.model} dim=${pipeline.embedding.dimension} fp=${wantFp}`,
);
const pool = new Pool({ connectionString: process.env["DATABASE_URL"]! });
try {
  const active = await getActiveGeneration(pool);
  if (active && active.fingerprint === wantFp && !force) {
    console.log(`reindex: no-op（active=${active.generation_id} 指纹已一致）`);
  } else {
    const t0 = Date.now();
    const result = await rebuildGeneration(
      {
        pool,
        os: new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
        embedder: buildEmbedder(pipeline.embedding),
      },
      { force },
    );
    console.log(
      `reindex: generation=${result.generationId} docs=${result.docs} chunks=${result.chunks} skipped=${result.skipped.length} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
  }
} finally {
  await pool.end();
}
