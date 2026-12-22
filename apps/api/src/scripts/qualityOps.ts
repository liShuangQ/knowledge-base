/**
 * 质量运营集 CLI：
 *   pnpm --filter @kb/api run quality:ops -- export
 *   pnpm --filter @kb/api run quality:ops -- eval --provider mock|real [--mode query|agent] [--limit N]
 *
 * export：把结构化语料导出为可人工审阅/可上传的 Markdown 与 cases.jsonl。
 * eval：播种独立质量租户 t-quality，跑统一 runner，输出报告 docs/eval/quality-ops*.md。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import {
  OpenSearchClient,
  buildEmbedder,
  getActiveGeneration,
  pipelineFingerprint,
  rebuildGeneration,
  resolvePipeline,
} from "@kb/retrieval";
import { loadEnvFile, repoRootOrCwd } from "../lib/env.js";
import { runMigrations } from "./migrate-lib.js";
import {
  buildBaselineEvalDeps,
  buildMockEvalDeps,
  type EvalDeps,
  type EvalSuiteResult,
} from "../eval/runner.js";
import {
  QUALITY_OPS_CASES,
  cleanupQualityOpsCorpus,
  qualityOpsCasesSha256,
  qualityOpsCorpusContext,
  qualityOpsMarkdownDocs,
  seedQualityOpsCorpus,
} from "../eval/qualityOpsCorpus.js";
import { runQualityOpsSuite } from "../eval/qualityOps.js";

interface Args {
  cmd: "export" | "eval";
  provider: "mock" | "real";
  mode: "query" | "agent";
  limit: number;
  onlyTags: string[];
  report?: string;
}

function parseArgs(): Args {
  const raw = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = raw[0] === "export" ? "export" : "eval";
  let provider: "mock" | "real" = "real";
  let mode: "query" | "agent" = "query";
  let limit = 0;
  let onlyTags: string[] = [];
  let report: string | undefined;
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === "--provider") {
      const v = raw[++i];
      provider = v === "mock" ? "mock" : "real";
    } else if (raw[i] === "--mode") {
      mode = raw[++i] === "agent" ? "agent" : "query";
    } else if (raw[i] === "--limit") {
      limit = Number(raw[++i] ?? "0") || 0;
    } else if (raw[i] === "--only-tags") {
      onlyTags = (raw[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (raw[i] === "--report") {
      report = raw[++i];
    }
  }
  return { cmd, provider, mode, limit, onlyTags, report };
}

function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? "-" : v.toFixed(3);
}

function exportArtifacts(): void {
  const root = repoRootOrCwd();
  const outDir = path.join(root, "tests", "eval", "quality-ops");
  const docsDir = path.join(outDir, "docs");
  mkdirSync(docsDir, { recursive: true });
  for (const doc of qualityOpsMarkdownDocs()) {
    writeFileSync(path.join(docsDir, doc.filename), doc.markdown, "utf8");
  }
  writeFileSync(
    path.join(outDir, "cases.jsonl"),
    QUALITY_OPS_CASES.map((c) => JSON.stringify(c)).join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    path.join(outDir, "README.md"),
    [
      "# 质量运营业务评测集（quality-ops-v1）",
      "",
      "> 来源：项目原创虚构企业制度语料（`apps/api/src/eval/qualityOpsCorpus.ts` 为单一事实源）。",
      "> 不含任何真实公司数据；全部问题与 gold 块从语料正向标注。",
      "",
      `- 文档数：${qualityOpsMarkdownDocs().length}`,
      `- 用例数：${QUALITY_OPS_CASES.length}`,
      `- 用例指纹：\`${qualityOpsCasesSha256()}\``,
      `- 语料指纹：\`${qualityOpsCorpusContext().corpusFingerprint}\``,
      "",
      "## 重新生成",
      "",
      "```bash",
      "pnpm --filter @kb/api run quality:ops -- export",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  console.log(
    `已导出 ${qualityOpsMarkdownDocs().length} 篇文档 + ${QUALITY_OPS_CASES.length} 条用例到 ${outDir}`,
  );
}

async function alignGeneration(
  pool: Pool,
  os: OpenSearchClient,
  label: string,
): Promise<void> {
  const pipeline = resolvePipeline();
  const wantFp = pipelineFingerprint(pipeline);
  const active = await getActiveGeneration(pool);
  if (active && active.fingerprint === wantFp) return;
  await rebuildGeneration({
    pool,
    os,
    embedder: buildEmbedder(pipeline.embedding),
  });
  console.log(`[quality-ops:${label}] 索引代际已对齐 fp=${wantFp}`);
}

function renderReport(
  result: EvalSuiteResult,
  provider: "mock" | "real",
  mode: "query" | "agent",
  durationMs: number,
): string {
  const t = result.totals;
  const date = new Date().toISOString().slice(0, 10);
  const lines: string[] = [];
  lines.push("# 质量运营评测报告（quality-ops-v1）");
  lines.push("");
  lines.push(
    `> **口径**：本报告由 \`make eval-quality\` / \`quality:ops eval\` 产生；provider=\`${provider}\`，mode=\`${mode}\`。`,
  );
  lines.push(
    provider === "real"
      ? "> 回答质量由确定性判定（expected facts / must_not），非 LLM Judge；数值/编号为硬匹配。"
      : "> mock provider 只验证检索链路、权限、引用与拒答链路，不报告语义回答质量。",
  );
  lines.push("");
  lines.push(`- 日期：${date}`);
  lines.push(
    `- 数据集：\`tests/eval/quality-ops/cases.jsonl\`（${QUALITY_OPS_CASES.length} 条，sha256 \`${qualityOpsCasesSha256()}\`）`,
  );
  lines.push(
    `- 本次运行：${result.dataset.cases} 条（sha256 \`${result.dataset.sha256}\`）`,
  );
  lines.push(
    `- 语料指纹：\`${result.dataset.corpusFingerprint}\`（${qualityOpsMarkdownDocs().length} 篇原创业务制度）`,
  );
  lines.push(`- embedding：\`${result.versions.embedder}\``);
  lines.push(`- 生成模型：\`${result.versions.generator}\``);
  lines.push(`- 检索配置：\`${result.config}\``);
  lines.push(`- 运行耗时：${(durationMs / 1000).toFixed(1)}s`);
  lines.push("");
  lines.push("## 总览");
  lines.push("");
  lines.push("| 指标 | 值 |");
  lines.push("|---|---|");
  lines.push(`| 用例数 | ${t.n} |`);
  lines.push(`| 检索统计用例数 | ${t.retrievalN} |`);
  lines.push(`| Recall@5 / @10 | ${pct(t.recallAt5)} / ${pct(t.recallAt10)} |`);
  lines.push(`| MRR@10 / nDCG@10 | ${pct(t.mrrAt10)} / ${pct(t.ndcgAt10)} |`);
  lines.push(
    `| 答案正确率 / 拒答正确率 | ${pct(t.answerCorrect)} / ${pct(t.refusalCorrect)} |`,
  );
  lines.push(
    `| 引用可打开率 / 泄露 / 注入 | ${pct(t.citationOpenRate)} / ${t.leaks} / ${t.injectionLeaks} |`,
  );
  lines.push(
    `| 延迟 P50 / P95 / P99 | ${t.p50Ms} / ${t.p95Ms} / ${t.p99Ms} ms |`,
  );
  lines.push(`| tokens（入 / 出） | ${t.inputTokens} / ${t.outputTokens} |`);
  lines.push("");
  lines.push("## 门禁");
  lines.push("");
  for (const g of result.gates) {
    lines.push(`- ${g.pass ? "PASS" : "**FAIL**"} ${g.name}（${g.detail}）`);
  }
  lines.push("");
  lines.push("## 分切片指标");
  lines.push("");
  lines.push(
    "| 切片 | n | Recall@5 | Recall@10 | MRR@10 | nDCG@10 | 答案正确率 | 拒答正确率 | P50/P95(ms) |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const s of result.slices) {
    lines.push(
      `| ${s.slice} | ${s.n} | ${pct(s.recallAt5)} | ${pct(s.recallAt10)} | ${pct(s.mrrAt10)} | ${pct(s.ndcgAt10)} | ${pct(s.answerCorrect)} | ${pct(s.refusalCorrect)} | ${s.p50Ms}/${s.p95Ms} |`,
    );
  }
  const failing = result.cases.filter((c) => c.failureNotes.length > 0);
  lines.push("");
  lines.push(`## 异常用例（${failing.length}）`);
  lines.push("");
  if (failing.length === 0) {
    lines.push("无。");
  } else {
    for (const c of failing.slice(0, 60)) {
      lines.push(
        `- \`${c.case_id}\`（${c.tags.join(", ")}）：${c.failureNotes.join("；")}`,
      );
    }
  }
  lines.push("");
  lines.push("## 复现");
  lines.push("");
  lines.push("```bash");
  lines.push("make up");
  lines.push("make eval-quality          # 真实 provider 质量基线（写本报告）");
  lines.push("make eval-quality-mock     # mock 全链路回归（不报告语义质量）");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

async function runEval(args: Args): Promise<void> {
  loadEnvFile();
  const dsn = process.env["DATABASE_URL"];
  const osNode = process.env["OPENSEARCH_NODE"];
  if (!dsn || !osNode) {
    throw new Error("缺少 DATABASE_URL / OPENSEARCH_NODE");
  }
  await runMigrations(dsn);
  const pool = new Pool({ connectionString: dsn });
  const os = new OpenSearchClient(osNode);
  const original = {
    EMBEDDING_PROVIDER: process.env["EMBEDDING_PROVIDER"],
    EMBEDDING_MODEL: process.env["EMBEDDING_MODEL"],
    EMBEDDING_DIM: process.env["EMBEDDING_DIM"],
  };
  try {
    let deps: EvalDeps;
    if (args.provider === "mock") {
      process.env["EMBEDDING_PROVIDER"] = "mock";
      delete process.env["EMBEDDING_MODEL"];
      delete process.env["EMBEDDING_DIM"];
      await alignGeneration(pool, os, "mock");
      deps = buildMockEvalDeps(pool, os);
    } else {
      if (
        (process.env["EMBEDDING_PROVIDER"] ?? "mock") === "mock" ||
        (process.env["GENERATION_PROVIDER"] ?? "mock") === "mock"
      ) {
        throw new Error("real 模式要求真实 provider env（fail closed）");
      }
      await alignGeneration(pool, os, "real");
      deps = buildBaselineEvalDeps(pool, os);
    }
    const started = Date.now();
    await seedQualityOpsCorpus({
      pool,
      os,
      embedder: deps.embedder,
    });
    const result = await runQualityOpsSuite(deps, {
      provider: args.provider,
      mode: args.mode,
      limit: args.limit,
      ...(args.onlyTags.length > 0 ? { onlyTags: args.onlyTags } : {}),
    });
    const duration = Date.now() - started;
    const t = result.totals;
    console.log(
      `\n== quality-ops/${args.provider}/${args.mode} 用例 ${t.n}（检索 ${t.retrievalN}）==`,
    );
    console.log(
      `Recall@5=${pct(t.recallAt5)} Recall@10=${pct(t.recallAt10)} MRR@10=${pct(t.mrrAt10)} nDCG@10=${pct(t.ndcgAt10)}`,
    );
    console.log(
      `答案正确率=${pct(t.answerCorrect)} 拒答正确率=${pct(t.refusalCorrect)} 引用可打开=${pct(t.citationOpenRate)} 泄露=${t.leaks} 注入=${t.injectionLeaks}`,
    );
    console.log(
      `P50/P95/P99=${t.p50Ms}/${t.p95Ms}/${t.p99Ms}ms tokens=${t.inputTokens}/${t.outputTokens}`,
    );
    for (const g of result.gates) {
      console.log(
        `[门禁] ${g.pass ? "PASS" : "FAIL"} ${g.name}（${g.detail}）`,
      );
    }
    const failing = result.cases.filter((c) => c.failureNotes.length > 0);
    if (failing.length > 0) {
      console.log(`\n异常用例（${failing.length}，前 30 条）：`);
      for (const c of failing.slice(0, 30)) {
        console.log(`  ${c.case_id}: ${c.failureNotes.join("；")}`);
      }
    }
    const reportPath =
      args.report ??
      path.join(
        repoRootOrCwd(),
        "docs",
        "eval",
        `${args.provider === "real" ? "quality-ops" : "quality-ops-mock"}${
          args.mode === "agent" ? "-agent" : ""
        }.md`,
      );
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(
      reportPath,
      renderReport(result, args.provider, args.mode, duration),
      "utf8",
    );
    console.log(`\n报告已写入 ${reportPath}`);
    if (!result.gates.every((g) => g.pass)) process.exitCode = 1;
  } finally {
    await cleanupQualityOpsCorpus({
      pool,
      os,
      embedder: {
        provider: "mock",
        model: "cleanup",
        dimension: 1,
        embed: async () => [],
      },
    }).catch(() => undefined);
    if (args.provider === "mock") {
      // 恢复原始真实代际，避免共享栈停在 mock 指纹
      for (const [k, v] of Object.entries(original)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await alignGeneration(pool, os, "restore").catch((err) => {
        console.error(
          `[quality-ops] 恢复真实索引代际失败（请执行 make reindex-env）: ${err instanceof Error ? err.message : err}`,
        );
      });
    }
    await pool.end();
  }
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (args.cmd === "export") {
    exportArtifacts();
    return;
  }
  await runEval(args);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
