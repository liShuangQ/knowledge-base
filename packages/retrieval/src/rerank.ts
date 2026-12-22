/**
 * 重排适配器（设计 §7.2/§7.3 + 计划 Step 6.3，ADR-0004）。
 * - DeterministicReranker：内置确定性回退——编号精确命中 > 词法重叠 > RRF 排名，
 *   同输入必得同输出（CI/缺省路径；不依赖网络与外部模型）
 * - CrossEncoderReranker：HTTP cross-encoder 适配器（/rerank，OpenAI 兼容
 *   {query, documents} → scores），真实 provider 经 RERANK_URL/API_KEY/MODEL 配置；
 *   调用失败回退确定性重排并在结果上标记 degraded（fail-safe 而非 fail-open：
 *   候选集合不变，授权状态不受重排影响）
 * - 重排只改变已授权候选的顺序，绝不引入新候选（§7.3：重排前不能混入未授权内容）
 */
import { assertEgressAllowed, EgressDeniedError } from "@kb/policy";
import { RERANK_PIPELINE_VERSION } from "./pipelineVersion.js";
import type { RecallCandidate } from "./search.js";

export interface RerankInput {
  question: string;
  terms: string[];
  codes: string[];
  candidates: RecallCandidate[];
}

export interface RerankedCandidate {
  candidate: RecallCandidate;
  score: number;
}

export interface RerankResult {
  ranked: RerankedCandidate[];
  provider: string;
  /** cross-encoder 失败回退确定性时为 true（可观测性：降级不静默） */
  degraded: boolean;
}

export interface RerankProvider {
  readonly provider: string;
  rerank(input: RerankInput): Promise<number[]>;
}

export class RerankError extends Error {}

// ---------------------------------------------------------------------------
// 确定性重排（内置基线）
// ---------------------------------------------------------------------------

/** 候选可读文本（正文 + 上下文前缀 + 章节路径 + 标题） */
function candidateText(c: RecallCandidate): string {
  const s = c.source;
  return [
    String(s["doc_title"] ?? ""),
    String(s["section_path"] ?? ""),
    String(s["context_prefix"] ?? ""),
    String(s["body"] ?? ""),
  ].join("\n");
}

export class DeterministicReranker implements RerankProvider {
  readonly provider = `deterministic-v1(${RERANK_PIPELINE_VERSION})`;

  async rerank(input: RerankInput): Promise<number[]> {
    return input.candidates.map((c) => this.score(input, c));
  }

  private score(input: RerankInput, c: RecallCandidate): number {
    const text = candidateText(c).toLowerCase();
    const codes = (c.source["codes"] as string[] | undefined) ?? [];
    // 编号精确命中：路由为 exact 时占主导
    const codeHits = input.codes.filter((code) => codes.includes(code)).length;
    const codeRatio =
      input.codes.length > 0 ? codeHits / input.codes.length : 0;
    // 词法重叠率（问题 terms 在候选文本中的覆盖）
    const termHits = input.terms.filter((t) => text.includes(t)).length;
    const termRatio =
      input.terms.length > 0 ? termHits / input.terms.length : 0;
    // 双路命中奖励（BM25+向量都召回的块更可信）
    const bothRecall =
      c.bm25Score !== null && c.vectorScore !== null ? 0.15 : 0;
    // 权威级别微调：不覆盖编号/词法主信号，只在相近候选间优先正式/权威文档
    const authority = String(c.source["authority_level"] ?? "normal");
    const authorityBoost =
      authority === "authoritative"
        ? 0.25
        : authority === "official"
          ? 0.12
          : 0;
    return (
      codeRatio * 4 +
      termRatio +
      bothRecall +
      authorityBoost +
      Math.min(c.rrfScore, 0.1)
    );
  }
}

// ---------------------------------------------------------------------------
// Cross-encoder HTTP 适配器（真实 provider 经环境变量接入）
// ---------------------------------------------------------------------------

export interface CrossEncoderOptions {
  url: string; // 例如 https://rerank.example.com（不含 /rerank）
  apiKey: string;
  model: string;
  timeoutMs?: number;
  /** 单批文档上限 */
  batchSize?: number;
}

interface RerankResponse {
  results?:
    | [{ index?: number; relevance_score?: number }]
    | { index: number; relevance_score: number }[];
}

export class CrossEncoderReranker implements RerankProvider {
  readonly provider: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(private readonly opts: CrossEncoderOptions) {
    this.provider = `cross-encoder:${opts.model}`;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.batchSize = opts.batchSize ?? 64;
  }

  async rerank(input: RerankInput): Promise<number[]> {
    const scores = new Array<number>(input.candidates.length).fill(0);
    for (
      let start = 0;
      start < input.candidates.length;
      start += this.batchSize
    ) {
      const slice = input.candidates.slice(start, start + this.batchSize);
      const url = `${this.opts.url.replace(/\/$/, "")}/rerank`;
      // H2 出网白名单：候选正文全文会发给该端点（candidateText 拼标题+章节+正文）
      assertEgressAllowed(url);
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.opts.apiKey}`,
          },
          body: JSON.stringify({
            model: this.opts.model,
            query: input.question,
            documents: slice.map((c) => candidateText(c)),
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (err instanceof EgressDeniedError) throw err;
        throw new RerankError(
          `重排端点不可达: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok) {
        throw new RerankError(`重排端点返回 ${res.status}`);
      }
      const json = (await res.json()) as RerankResponse;
      const results = Array.isArray(json.results) ? json.results : [];
      if (results.length !== slice.length) {
        throw new RerankError(
          `重排返回数量不符（期望 ${slice.length} 实得 ${results.length}）`,
        );
      }
      for (const r of results) {
        const idx = r.index;
        const score = r.relevance_score;
        if (typeof idx !== "number" || idx < 0 || idx >= slice.length) {
          throw new RerankError(`重排返回非法 index: ${String(idx)}`);
        }
        if (typeof score !== "number" || !Number.isFinite(score)) {
          throw new RerankError("重排返回非法分数");
        }
        scores[start + idx] = score;
      }
    }
    return scores;
  }
}

/**
 * 按配置构造 provider 并执行重排。
 * - provider=none/未配置 → DeterministicReranker
 * - provider=cross-encoder → 配置不完整抛错（fail closed）；
 *   调用失败回退确定性并标记 degraded（顺序降级，候选与授权不变）
 */
export async function rerankCandidates(
  input: RerankInput,
  opts: { provider?: RerankProvider } = {},
): Promise<RerankResult> {
  const provider = opts.provider ?? new DeterministicReranker();
  try {
    const scores = await provider.rerank(input);
    if (scores.length !== input.candidates.length) {
      throw new RerankError("重排返回数量与候选不符");
    }
    const ranked = stableRank(input.candidates, scores);
    return { ranked, provider: provider.provider, degraded: false };
  } catch (err) {
    if (opts.provider === undefined) throw err; // 内置确定性失败属程序错误
    const fallback = new DeterministicReranker();
    const scores = await fallback.rerank(input);
    return {
      ranked: stableRank(input.candidates, scores),
      provider: `${provider.provider}→${fallback.provider}`,
      degraded: true,
      ...(err instanceof Error ? { degradationReason: err.message } : {}),
    } as RerankResult & { degradationReason?: string };
  }
}

/** 稳定排序：分数降序，同分按 RRF 分再按 chunkId（确定性） */
function stableRank(
  candidates: RecallCandidate[],
  scores: number[],
): RerankedCandidate[] {
  return candidates
    .map((candidate, i) => ({ candidate, score: scores[i]! }))
    .sort((a, b) => {
      const d = b.score - a.score;
      if (d !== 0) return d;
      const r = b.candidate.rrfScore - a.candidate.rrfScore;
      if (r !== 0) return r;
      return a.candidate.chunkId.localeCompare(b.candidate.chunkId);
    });
}
