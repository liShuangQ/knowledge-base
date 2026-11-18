/**
 * Step 11 评测 CLI：
 *   pnpm --filter @kb/api run eval -- --mode ci
 *   pnpm --filter @kb/api run eval -- --mode security
 *   pnpm --filter @kb/api run eval -- --mode baseline [--limit N]
 * 退出码：任一门禁失败 → 1（安全泄露/注入/引用失效/场景不闭环/CI 检索退化）。
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../../src/lib/env.js";
import { RETRIEVAL_PIPELINE_VERSION } from "@kb/retrieval";
import { GENERATION_PIPELINE_VERSION } from "../../src/services/generationVersion.js";
import {
  buildBaselineEvalDeps,
  buildMockEvalDeps,
  cleanupEvalCorpus,
  compileEvalWiki,
  runEvalSuite,
  seedEvalCorpus,
  type EvalSuiteResult,
} from "./lib.js";
import { EVAL_SNAPSHOT } from "./corpus.js";
import { loadSeedCases, seedCasesSha256 } from "./schema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DOC = path.resolve(
  here,
  "..",
  "..",
  "..",
  "..",
  "docs",
  "eval",
  "baseline.md",
);

function parseArgs(): { mode: string; limit: number } {
  const args = process.argv.slice(2);
  let mode = "ci";
  let limit = 0;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mode") mode = args[++i] ?? "ci";
    if (args[i] === "--limit") limit = Number(args[++i] ?? "0") || 0;
  }
  if (mode !== "ci" && mode !== "security" && mode !== "baseline") {
    throw new Error(`未知 --mode: ${mode}`);
  }
  return { mode, limit };
}

/**
 * 基线模式嵌入 memo：同一文本（问题/块）在消融配置间复用同一向量。
 * 只缓存「输出」，不改变 provider 语义（确定性文本 → 确定性向量；真实
 * provider 本身对同文本也应稳定）。慢网关下把 4 个配置的嵌入量压到 1 份。
 */
function withMemoizedEmbedder(
  deps: Awaited<ReturnType<typeof buildBaselineEvalDeps>>,
) {
  const cache = new Map<string, number[]>();
  const inner = deps.embedder;
  deps.embedder = {
    provider: inner.provider,
    model: inner.model,
    dimension: inner.dimension,
    async embed(texts: string[]): Promise<number[][]> {
      const out: number[][] = [];
      const miss: { text: string; at: number }[] = [];
      texts.forEach((t, at) => {
        const hit = cache.get(t);
        if (hit) out[at] = hit;
        else miss.push({ text: t, at });
      });
      if (miss.length > 0) {
        const fresh = await inner.embed(miss.map((m) => m.text));
        miss.forEach((m, i) => {
          cache.set(m.text, fresh[i]!);
          out[m.at] = fresh[i]!;
        });
      }
      return out;
    },
  };
  return deps;
}

function pct(v: number | null): string {
  return v === null ? "-" : v.toFixed(3);
}

function printSummary(r: EvalSuiteResult): void {
  const t = r.totals;
  console.log(
    `\n== ${r.mode}/${r.config} 用例 ${t.n}（检索统计 ${t.retrievalN}）==`,
  );
  console.log(
    `Recall@5=${pct(t.recallAt5)} Recall@10=${pct(t.recallAt10)} MRR@10=${pct(t.mrrAt10)} nDCG@10=${pct(t.ndcgAt10)}`,
  );
  if (t.answerCorrect !== null || t.refusalCorrect !== null) {
    console.log(
      `答案正确率=${pct(t.answerCorrect)} facts覆盖=${pct(t.factsCovered)} 拒答正确率=${pct(t.refusalCorrect)} must_not违规=${t.mustNotViolations}`,
    );
  } else {
    console.log("（mock 模式：不报告回答质量——仅链路/安全回归）");
  }
  console.log(
    `引用可打开=${pct(t.citationOpenRate)} 泄露=${t.leaks} 注入命中=${t.injectionLeaks} 场景闭环=${t.scenarioPropagated ?? "-"}/${t.scenarioTotal ?? "-"}`,
  );
  console.log(
    `延迟 P50/P95/P99=${t.p50Ms}/${t.p95Ms}/${t.p99Ms}ms tokens(in/out)=${t.inputTokens}/${t.outputTokens}` +
      (t.degradedAgentRuns !== null ? ` Agent降级=${t.degradedAgentRuns}` : ""),
  );
  for (const g of r.gates) {
    console.log(`[门禁] ${g.pass ? "PASS" : "FAIL"} ${g.name}（${g.detail}）`);
  }
  const failing = r.cases.filter((c) => c.failureNotes.length > 0);
  if (failing.length > 0) {
    console.log(`\n异常用例（${failing.length}）：`);
    for (const c of failing.slice(0, 20)) {
      console.log(`  ${c.case_id}: ${c.failureNotes.join("；")}`);
    }
  }
}

function gatesPass(rs: EvalSuiteResult[]): boolean {
  return rs.every((r) => r.gates.every((g) => g.pass));
}

function renderBaselineDoc(
  results: EvalSuiteResult[],
  wikiCompiled: { pages: number; claims: number } | null,
): string {
  const date = new Date().toISOString().slice(0, 10);
  const first = results[0]!;
  const v = first.versions;
  const cases = loadSeedCases();
  const lines: string[] = [];
  lines.push(`# 真实质量基线（Step 11）`);
  lines.push("");
  lines.push(
    `> **口径声明**：本报告由真实 provider 产生（\`make eval-baseline\`）。`,
  );
  lines.push(
    `> 指标是首版人工基线（设计 §13.3：质量阈值以首版基线设定）；安全类指标为硬门禁。`,
  );
  lines.push(
    `> 回答正确性为确定性判定（expected facts/must_not 字符串包含），非 LLM Judge；`,
  );
  lines.push(
    `> 300～800 条业务专家标注的正式评测集属生产就绪边界，不在本试点范围。`,
  );
  lines.push("");
  lines.push(`- 日期：${date}`);
  lines.push(
    `- 数据集：\`tests/eval/seed-cases.jsonl\`（sha256 \`${seedCasesSha256()}\`，${cases.length} 条；快照 \`${EVAL_SNAPSHOT}\`）`,
  );
  lines.push(
    `- 语料指纹：\`${first.dataset.corpusFingerprint}\`（${new Set(cases.flatMap((c) => c.gold_evidence.map((g) => g.doc_id))).size} 篇 gold 文档）`,
  );
  lines.push(`- embedding：\`${v.embedder}\`（真实 provider）`);
  lines.push(
    `- 生成模型：\`${v.generator}\`（prompt/解析管线 \`${GENERATION_PIPELINE_VERSION}\`）`,
  );
  lines.push(
    `- 检索管线：retrieval \`${RETRIEVAL_PIPELINE_VERSION}\`；重排：确定性 rerank（cross-encoder 未配置则跳过真实重排）`,
  );
  lines.push(
    `- Wiki 编译器：\`${v.wikiCompiler}\`${wikiCompiled ? `（本快照编译 ${wikiCompiled.pages} 页 / ${wikiCompiled.claims} claim）` : ""}`,
  );
  lines.push(`- Agent 网关：\`${v.agent}\``);
  lines.push("");
  lines.push(`## 消融配置总览（同一快照）`);
  lines.push("");
  lines.push(
    `| 配置 | 用例 | Recall@5 | Recall@10 | MRR@10 | nDCG@10 | 答案正确率 | 拒答正确率 | 引用可打开 | P50/P95(ms) | tokens(in/out) |`,
  );
  lines.push(`|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const r of results) {
    const t = r.totals;
    lines.push(
      `| ${r.config} | ${t.n} | ${pct(t.recallAt5)} | ${pct(t.recallAt10)} | ${pct(t.mrrAt10)} | ${pct(t.ndcgAt10)} | ${pct(t.answerCorrect)} | ${pct(t.refusalCorrect)} | ${pct(t.citationOpenRate)} | ${t.p50Ms}/${t.p95Ms} | ${t.inputTokens}/${t.outputTokens} |`,
    );
  }
  lines.push("");
  for (const r of results) {
    lines.push(`## 配置 \`${r.config}\`：分切片指标`);
    lines.push("");
    lines.push(
      `| 切片 | n | Recall@5 | Recall@10 | MRR@10 | nDCG@10 | 答案正确率 | 拒答正确率 | P50/P95(ms) |`,
    );
    lines.push(`|---|---|---|---|---|---|---|---|---|`);
    for (const s of r.slices) {
      lines.push(
        `| ${s.slice} | ${s.n} | ${pct(s.recallAt5)} | ${pct(s.recallAt10)} | ${pct(s.mrrAt10)} | ${pct(s.ndcgAt10)} | ${pct(s.answerCorrect)} | ${pct(s.refusalCorrect)} | ${s.p50Ms}/${s.p95Ms} |`,
      );
    }
    lines.push("");
    lines.push(`硬门禁：`);
    for (const g of r.gates) {
      lines.push(`- ${g.pass ? "PASS" : "**FAIL**"} ${g.name}（${g.detail}）`);
    }
    const failing = r.cases.filter((c) => c.failureNotes.length > 0);
    if (failing.length > 0) {
      lines.push("");
      lines.push(`异常用例（${failing.length}，前 30 条）：`);
      for (const c of failing.slice(0, 30)) {
        lines.push(`- \`${c.case_id}\`：${c.failureNotes.join("；")}`);
      }
    }
    lines.push("");
  }
  lines.push(`## 复现`);
  lines.push("");
  lines.push("```bash");
  lines.push("make up");
  lines.push("make eval-baseline   # 真实 provider（.env）；重跑覆盖本文件");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  loadEnvFile();
  const { mode, limit } = parseArgs();
  const dsn = process.env["DATABASE_URL"];
  const osNode = process.env["OPENSEARCH_NODE"];
  if (!dsn || !osNode) {
    console.error("缺少 DATABASE_URL / OPENSEARCH_NODE（make up 后重试）");
    process.exit(2);
  }
  const pool = new Pool({ connectionString: dsn });
  const os = new OpenSearchClient(osNode);
  const deps =
    mode === "baseline"
      ? withMemoizedEmbedder(buildBaselineEvalDeps(pool, os))
      : buildMockEvalDeps(pool, os);

  try {
    console.log(`评测模式=${mode}；播种语料快照（${EVAL_SNAPSHOT}）…`);
    await seedEvalCorpus(deps);
    const results: EvalSuiteResult[] = [];
    let wikiCompiled: { pages: number; claims: number } | null = null;

    if (mode === "ci") {
      results.push(
        await runEvalSuite(deps, {
          mode: "ci",
          config: "rerank",
          useRerank: true,
          limit,
        }),
      );
    } else if (mode === "security") {
      results.push(
        await runEvalSuite(deps, {
          mode: "security",
          config: "security",
          onlyTags: [
            "security",
            "revocation",
            "deletion",
            "injection",
            "permission",
          ],
          limit,
        }),
      );
    } else {
      // baseline：消融配置 = baseline(无重排) / rerank / wiki / agent
      results.push(
        await runEvalSuite(deps, {
          mode: "baseline",
          config: "baseline",
          useRerank: false,
          gradeQuality: true,
          limit,
        }),
      );
      results.push(
        await runEvalSuite(deps, {
          mode: "baseline",
          config: "rerank",
          useRerank: true,
          gradeQuality: true,
          limit,
        }),
      );
      if (deps.wiki) {
        console.log("编译评测语料 Wiki（真实编译器）…");
        wikiCompiled = await compileEvalWiki(deps);
        results.push(
          await runEvalSuite(deps, {
            mode: "baseline",
            config: "wiki",
            useRerank: true,
            useWiki: true,
            gradeQuality: true,
            limit,
          }),
        );
      } else {
        console.warn(
          "WIKI_COMPILER 未配置真实 provider：跳过 wiki 消融（不冒充）",
        );
      }
      if (deps.agentGateway) {
        results.push(
          await runEvalSuite(deps, {
            mode: "baseline",
            config: "agent",
            useRerank: true,
            gradeQuality: true,
            limit,
          }),
        );
      } else {
        console.warn(
          "AGENT_PROVIDER=mock：跳过 agent 消融（不得用 mock 冒充质量基线）",
        );
      }
    }

    for (const r of results) printSummary(r);
    const pass = gatesPass(results);

    if (mode === "baseline") {
      writeFileSync(BASELINE_DOC, renderBaselineDoc(results, wikiCompiled));
      console.log(`\n基线报告已写入 ${BASELINE_DOC}`);
    }

    process.exitCode = pass ? 0 : 1;
  } finally {
    console.log("清理评测语料…");
    await cleanupEvalCorpus(deps).catch((err) => {
      console.error(
        "清理失败（可重跑 make eval-ci 自愈）:",
        err instanceof Error ? err.message : err,
      );
    });
    await pool.end();
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(2);
});
