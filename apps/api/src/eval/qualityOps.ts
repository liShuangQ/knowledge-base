/**
 * 质量运营集执行入口：把业务语料 + 150+ 用例交给统一 runner。
 * mock = 链路/安全回归；real = 真实 provider 回答质量（才启用质量阈值门禁）。
 */
import type { EvalDeps, EvalSuiteResult } from "./runner.js";
import { runEvalSuite } from "./runner.js";
import {
  QUALITY_OPS_CASES,
  qualityOpsCorpusContext,
} from "./qualityOpsCorpus.js";

export interface QualityOpsRunOptions {
  provider: "mock" | "real";
  /** query = 普通问答链路；agent = 有界 Agentic RAG（只跑 agent 切片） */
  mode?: "query" | "agent";
  limit?: number;
  /** 只跑指定切片（调试/定向回归用） */
  onlyTags?: string[];
}

export async function runQualityOpsSuite(
  deps: EvalDeps,
  opts: QualityOpsRunOptions,
): Promise<EvalSuiteResult> {
  const isAgent = opts.mode === "agent";
  const cases = isAgent
    ? QUALITY_OPS_CASES
    : QUALITY_OPS_CASES.filter((c) => !c.tags.includes("agent"));
  return runEvalSuite(deps, {
    mode: "quality",
    config: isAgent ? "agent" : "rerank",
    useRerank: true,
    gradeQuality: opts.provider === "real",
    cases,
    corpus: qualityOpsCorpusContext(),
    ...(opts.onlyTags && opts.onlyTags.length > 0
      ? { onlyTags: opts.onlyTags }
      : {}),
    ...(opts.limit && opts.limit > 0 ? { limit: opts.limit } : {}),
  });
}
