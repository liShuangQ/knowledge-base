/**
 * pre-baseline 评测运行器（计划 Step 6.9；本 lib 同时供 CLI 与 vitest 使用）。
 * 链路 = hybridSearch → manifest 版本终审 → 确定性重排 → 取 top-k chunk 的
 * block_ids 计算 Recall@k / MRR@k。度量对象是「检索链路」：embedding 为确定性
 * mock，因此指标只验证链路与防退化，不代表真实语义质量（声明写入
 * docs/eval/pre-baseline.md；真实质量基线在 Step 11）。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import {
  DeterministicMockEmbedder,
  hybridSearch,
  rerankCandidates,
  type OpenSearchClient,
} from "@kb/retrieval";
import { gateByManifest } from "../src/services/queryService.js";
import {
  EVAL_CORPUS,
  EVAL_TENANT,
  EXPIRED_DOC,
  type EvalQuery,
} from "./eval-corpus.js";
import { cleanupDocs, makeIndexDeps, seedAndPublish } from "./querySeed.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const QUERIES_PATH = path.resolve(
  here,
  "..",
  "..",
  "..",
  "tests",
  "eval",
  "pre-baseline.queries.jsonl",
);
export const DOC_PATH = path.resolve(
  here,
  "..",
  "..",
  "..",
  "docs",
  "eval",
  "pre-baseline.md",
);

export const TOP_K = 10;

/**
 * 防退化门禁。2026-11-17 首次实测 Recall@5=1.000 / Recall@10=1.000 /
 * MRR@10≈0.96（确定性 mock 下 12/12 gold 首中），门禁取保守下探。
 * 语料/管线语义变更时重跑 pre-baseline CLI 并同步本值与文档。
 */
export const THRESHOLDS = {
  recallAt5: 0.92,
  recallAt10: 1.0,
  mrrAt10: 0.85,
};

export function loadQueries(): EvalQuery[] {
  const lines = readFileSync(QUERIES_PATH, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const queries = lines.map((l) => JSON.parse(l) as EvalQuery);
  for (const q of queries) {
    if (q.annotated_from !== "corpus") {
      throw new Error(
        `查询 ${q.id} 标注来源非法（必须为 corpus，禁止检索反推）`,
      );
    }
    if (!Array.isArray(q.gold_blocks) || q.gold_blocks.length === 0) {
      throw new Error(`查询 ${q.id} 缺少 gold_blocks`);
    }
  }
  return queries;
}

export function queriesSha256(): string {
  return createHash("sha256").update(readFileSync(QUERIES_PATH)).digest("hex");
}

/** 语料指纹：doc/version/block_id 规范拼接的 sha256（内容变化的防退化锚点） */
export function corpusFingerprint(): string {
  const basis = EVAL_CORPUS.map((d) =>
    [d.docId, d.versionId, ...d.blocks.map((b) => b.block_id)].join("|"),
  ).join("\n");
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

export interface QueryOutcome {
  id: string;
  goldBlocks: string[];
  /** 重排后 top-k 的 (doc_id, block_ids) */
  ranked: { docId: string; blockIds: string[] }[];
  goldRank: number | null; // 1-based；null = 未命中
}

export interface MetricsResult {
  outcomes: QueryOutcome[];
  recallAt5: number;
  recallAt10: number;
  mrrAt10: number;
  expiredLeaked: boolean;
}

export async function seedEvalCorpus(
  pool: Pool,
  os: OpenSearchClient,
): Promise<void> {
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(
    deps,
    EVAL_TENANT,
    EVAL_CORPUS.map((d) => d.docId),
  );
  for (const doc of EVAL_CORPUS) {
    await seedAndPublish(deps, doc);
  }
}

export async function teardownEvalCorpus(
  pool: Pool,
  os: OpenSearchClient,
): Promise<void> {
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(
    deps,
    EVAL_TENANT,
    EVAL_CORPUS.map((d) => d.docId),
  );
}

/** 对全部查询执行检索链路并计算指标（embedding 固定确定性 mock） */
export async function runPreBaseline(
  pool: Pool,
  os: OpenSearchClient,
  queries: EvalQuery[],
): Promise<MetricsResult> {
  const embedder = new DeterministicMockEmbedder();
  const searchDeps = { pool, os, embedder };
  const principal = {
    principal_id: "user:eval-baseline",
    group_ids: [],
    tenant_id: EVAL_TENANT,
  };
  const outcomes: QueryOutcome[] = [];
  for (const q of queries) {
    const search = await hybridSearch(searchDeps, {
      question: q.question,
      principal,
    });
    const gated = await gateByManifest(pool, EVAL_TENANT, search.candidates);
    const rerank = await rerankCandidates({
      question: search.normalized.normalized,
      terms: search.normalized.terms,
      codes: search.normalized.codes,
      candidates: gated,
    });
    const ranked = rerank.ranked.slice(0, TOP_K).map((r) => ({
      docId: r.candidate.docId,
      blockIds: ((r.candidate.source["block_ids"] as string[]) ?? []).map(
        String,
      ),
    }));
    let goldRank: number | null = null;
    ranked.forEach((r, i) => {
      if (goldRank === null && oIncludes(r, q.gold_blocks)) {
        goldRank = i + 1;
      }
    });
    outcomes.push({ id: q.id, goldBlocks: q.gold_blocks, ranked, goldRank });
  }
  const n = outcomes.length;
  const recallAt = (k: number) =>
    outcomes.filter((o) =>
      o.ranked.slice(0, k).some((r) => oIncludes(r, o.goldBlocks)),
    ).length / n;
  const mrrAt10 =
    outcomes.reduce((s, o) => s + (o.goldRank ? 1 / o.goldRank : 0), 0) / n;
  const expiredLeaked = outcomes.some((o) =>
    o.ranked.some((r) => r.docId === EXPIRED_DOC),
  );
  return {
    outcomes,
    recallAt5: recallAt(5),
    recallAt10: recallAt(TOP_K),
    mrrAt10,
    expiredLeaked,
  };
}

function oIncludes(r: { blockIds: string[] }, gold: string[]): boolean {
  return gold.some((g) => r.blockIds.includes(g));
}

export interface DocContext {
  date: string;
  retrievalVersion: string;
  rerankVersion: string;
  rerankProvider: string;
  embeddingModel: string;
  embeddingDim: number;
}

export function renderDoc(result: MetricsResult, ctx: DocContext): string {
  const rows = result.outcomes
    .map(
      (o) =>
        `| ${o.id} | ${o.goldRank !== null ? o.goldRank : "未命中"} | ${
          o.ranked[0]?.docId ?? "-"
        } |`,
    )
    .join("\n");
  return `# Pre-baseline 检索回归（Step 6）

> **声明**：本基线使用确定性 mock embedding（${ctx.embeddingModel}/${ctx.embeddingDim}）与确定性重排，
> **仅验证检索链路与防退化，不代表真实语义质量**。真实质量基线（真实模型 + 真实 embedding）
> 在 Step 11 建立（\`make eval-baseline\`），不得用本文件数字替代。

- 日期：${ctx.date}
- 数据：\`tests/eval/pre-baseline.queries.jsonl\`（sha256 \`${queriesSha256()}\`，${result.outcomes.length} 条）
- 语料指纹：\`${corpusFingerprint()}\`（${EVAL_CORPUS.length} 篇文档；gold 标注 annotated_from=corpus，人工从语料内容固定，禁止从检索结果反推）
- 检索管线：retrieval \`${ctx.retrievalVersion}\`；重排 \`${ctx.rerankProvider}\`（rerank pipeline \`${ctx.rerankVersion}\`）
- embedding：\`${ctx.embeddingModel}\`（维度 ${ctx.embeddingDim}，确定性 mock）
- 指标口径：hybridSearch（BM25+向量同构前置过滤）→ manifest 版本终审 → 确定性重排 → top-${TOP_K} chunk 的 block_ids

## 指标

| 指标 | 值 | 防退化门禁 |
|---|---|---|
| Recall@5 | ${result.recallAt5.toFixed(3)} | ≥ ${THRESHOLDS.recallAt5} |
| Recall@${TOP_K} | ${result.recallAt10.toFixed(3)} | ≥ ${THRESHOLDS.recallAt10} |
| MRR@${TOP_K} | ${result.mrrAt10.toFixed(3)} | ≥ ${THRESHOLDS.mrrAt10} |
| 过期文档泄漏（${EXPIRED_DOC}） | ${result.expiredLeaked ? "有（失败）" : "无"} | 必须无 |

## 逐查询结果（gold 首次命中排名）

| 查询 | gold 命中排名 | top1 文档 |
|---|---|---|
${rows}

## 复现

\`\`\`bash
make up
pnpm --filter @kb/api run pre-baseline   # 重新计算并回写本文件
make test-retrieval                      # 断言指标不低于门禁（含本文件 sha256 同步检查）
\`\`\`
`;
}
