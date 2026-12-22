/**
 * 混合检索（设计 §7.1/§7.2 直接检索链路 + 计划 Step 6.1-6.3）。
 * - 查询规范化：保留编号/时间/否定词，抽取精确编号 token
 * - BM25 与向量子查询**并行**召回，且应用完全相同的前置过滤
 *   （tenant / ACL token / state=active / 业务时效），禁止 post_filter（§6.2 第 2 道）
 * - RRF 融合作为稳健基线；重排由 RerankProvider 承担（rerank.ts）
 * - 版本终审不在本模块：候选返回后由调用方按 manifest（current/fallback/blocked）
 *   与 PDP 复核（§6.2 第 3 道）；本模块只做索引侧预过滤
 */
import { principalTokens } from "./acl.js";
import { tokenize } from "./embedding.js";
import type { EmbeddingProvider } from "./embedding.js";
import { extractCodes } from "./mapping.js";
import type { OpenSearchClient, SearchHit } from "./opensearch.js";
import { getActiveGeneration } from "./generations.js";
import type { Pool } from "pg";

/** RRF 常数（标准 k=60；排名越靠前贡献越大） */
export const RRF_K = 60;

/** 检索策略：auto=BM25+kNN 混合；keyword=仅 BM25；semantic=仅 kNN */
export const RETRIEVAL_STRATEGIES = ["auto", "keyword", "semantic"] as const;
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number];

export interface RecallCandidate {
  docId: string;
  versionId: string;
  chunkId: string;
  parentChunkId: string | null;
  /** 融合前的各路原始分（bm25 / vector；纯 BM25 命中时 vector 为 undefined） */
  bm25Score: number | null;
  vectorScore: number | null;
  /** RRF 融合分 */
  rrfScore: number;
  source: SearchHit["_source"];
}

export interface NormalizedQuery {
  original: string;
  /** 去多余空白后的查询文本（保留编号/否定词，不做同义改写） */
  normalized: string;
  /** 精确编号/型号/错误码（大写） */
  codes: string[];
  /** 语义 token（用于确定性重排的重叠度） */
  terms: string[];
}

/** 中文停用词（仅用于 terms 提取，不影响检索本身） */
const STOPWORDS = new Set([
  "的",
  "了",
  "是",
  "在",
  "和",
  "与",
  "有",
  "对",
  "从",
  "被",
  "把",
  "为",
  "什么",
  "怎么",
  "哪些",
  "多少",
  "请问",
  "一下",
  "the",
  "a",
  "an",
  "of",
  "is",
  "what",
  "how",
  "which",
]);

/** 查询规范化（§7.2：保留编号/时间/否定/权限范围；本期为确定性实现） */
export function normalizeQuery(question: string): NormalizedQuery {
  const normalized = question.replace(/\s+/g, " ").trim();
  const codes = extractCodes(normalized);
  // 语义 token 复用 embedding 的分词（拉丁词 + CJK 单字/bigram）——
  // 连续中文若按整串切分则重叠度恒为 0，重排信号失效
  const terms = [...new Set(tokenize(normalized))].filter(
    (t) => !STOPWORDS.has(t) && !STOPWORDS.has(t.toLowerCase()),
  );
  return { original: question, normalized, codes, terms };
}

/** 确定性路由：编号/型号/错误码命中 → exact（精确字段加权）；否则 semantic */
export type QueryRoute = "exact" | "semantic";

export function routeQuery(nq: NormalizedQuery): QueryRoute {
  return nq.codes.length > 0 ? "exact" : "semantic";
}

export interface HybridSearchInput {
  question: string;
  principal: {
    principal_id: string;
    group_ids: string[];
    tenant_id: string;
  };
  /** 业务有效时间（缺省 now；仅过滤 effective_from/to，不做知识回放） */
  asOf?: Date;
  /** 每路召回上限 */
  recallK?: number;
  /** BM25 字段权重（exact 路由提高编号字段权重） */
  route?: QueryRoute;
  /** 检索策略（缺省 auto：BM25 与向量双路并行 + RRF） */
  strategy?: RetrievalStrategy;
}

export interface HybridSearchDeps {
  pool: Pool;
  os: OpenSearchClient;
  embedder: EmbeddingProvider;
}

export interface HybridSearchResult {
  candidates: RecallCandidate[];
  route: QueryRoute;
  strategy: RetrievalStrategy;
  normalized: NormalizedQuery;
  generationId: string | null;
  /** 各路实际命中数（观测用；不进入日志正文） */
  recalls: { bm25: number; vector: number };
}

/** 业务时效过滤：effective_from ≤ asOf < effective_to（null 边界视为无穷） */
function temporalFilter(asOf: Date): Record<string, unknown> {
  return {
    bool: {
      must_not: [
        { range: { effective_from: { gt: asOf.toISOString() } } },
        { range: { effective_to: { lte: asOf.toISOString() } } },
      ],
    },
  };
}

/** 三路前置过滤（tenant/ACL/state=active/时效）——两路召回共用同一构造 */
export function buildPrefilter(input: {
  tenantId: string;
  aclTokens: string[];
  asOf: Date;
}): Record<string, unknown> {
  return {
    bool: {
      filter: [
        { term: { tenant_id: input.tenantId } },
        { terms: { acl_tokens: input.aclTokens } },
        { term: { state: "active" } },
        temporalFilter(input.asOf),
      ],
    },
  };
}

/** 取前置过滤的 bool.filter 子句（供 BM25 路复用；knn 路整体作 filter 传入） */
export function prefilterClauses(prefilter: Record<string, unknown>): unknown {
  const bool = (prefilter as { bool?: { filter?: unknown } }).bool;
  return bool?.filter ?? prefilter;
}

function toCandidate(
  hit: SearchHit,
  rrfScore: number,
  bm25: number | null,
  vector: number | null,
): RecallCandidate {
  const s = hit._source;
  return {
    docId: String(s["doc_id"] ?? ""),
    versionId: String(s["version_id"] ?? ""),
    chunkId: String(s["chunk_id"] ?? ""),
    parentChunkId: (s["parent_chunk_id"] as string | null) ?? null,
    bm25Score: bm25,
    vectorScore: vector,
    rrfScore,
    source: s,
  };
}

/**
 * RRF 融合（§7.3）：score = Σ 1/(k + rank_i)。两路均按 _id 去重后融合；
 * 未命中路的贡献为 0。排序稳定：rrfScore 降序，同分按 chunkId 字典序。
 */
export function fuseRRF(
  bm25Hits: SearchHit[],
  vectorHits: SearchHit[],
  k: number = RRF_K,
): RecallCandidate[] {
  const scores = new Map<
    string,
    { rrf: number; bm25: number | null; vector: number | null; hit: SearchHit }
  >();
  bm25Hits.forEach((hit, i) => {
    const cur = scores.get(hit._id) ?? {
      rrf: 0,
      bm25: null,
      vector: null,
      hit,
    };
    cur.rrf += 1 / (k + i + 1);
    cur.bm25 = hit._score ?? null;
    cur.hit = hit;
    scores.set(hit._id, cur);
  });
  vectorHits.forEach((hit, i) => {
    const cur = scores.get(hit._id) ?? {
      rrf: 0,
      bm25: null,
      vector: null,
      hit,
    };
    cur.rrf += 1 / (k + i + 1);
    cur.vector = hit._score ?? null;
    if (cur.bm25 === null) cur.hit = hit;
    scores.set(hit._id, cur);
  });
  return [...scores.entries()]
    .sort((a, b) => {
      const d = b[1].rrf - a[1].rrf;
      return d !== 0
        ? d
        : String(a[1].hit._source["chunk_id"] ?? "").localeCompare(
            String(b[1].hit._source["chunk_id"] ?? ""),
          );
    })
    .map(([, v]) => toCandidate(v.hit, v.rrf, v.bm25, v.vector));
}

/** BM25 召回：multi_match（标题/章节/正文/上下文前缀）+ 精确编号 should 加权 */
async function bm25Recall(
  os: OpenSearchClient,
  physical: string,
  nq: NormalizedQuery,
  route: QueryRoute,
  prefilter: Record<string, unknown>,
  k: number,
): Promise<SearchHit[]> {
  const should: Record<string, unknown>[] = [
    {
      multi_match: {
        query: nq.normalized,
        fields: ["doc_title^3", "section_path^2", "body", "context_prefix^1.5"],
        type: "best_fields",
      },
    },
  ];
  if (nq.codes.length > 0) {
    should.push({
      terms: { codes: nq.codes, boost: route === "exact" ? 8 : 2 },
    });
  }
  const res = await os.search(physical, {
    size: k,
    query: {
      bool: {
        filter: prefilterClauses(prefilter),
        should,
        minimum_should_match: 1,
      },
    },
  });
  return res.hits;
}

/** 向量召回：knn 只能作 query 子句（OS 2.17 实测约束，见 mapping.ts 注释） */
async function vectorRecall(
  os: OpenSearchClient,
  embedder: EmbeddingProvider,
  physical: string,
  nq: NormalizedQuery,
  prefilter: Record<string, unknown>,
  k: number,
): Promise<SearchHit[]> {
  const [vec] = await embedder.embed([nq.normalized]);
  if (!vec) return [];
  // OS 2.17：knn 作 query 子句且自带 filter（bool 兄弟键会报 Unknown key）；
  // 前置过滤与 BM25 路完全一致（§6.2 第 2 道：禁止 post_filter）
  const res = await os.search(physical, {
    size: k,
    query: {
      knn: {
        embedding: {
          vector: vec,
          k,
          filter: prefilter,
        },
      },
    },
  });
  return res.hits;
}

/**
 * 混合检索主入口。无 active 代际时返回空结果（库未发布任何内容，非错误）。
 * 注意：embedding 维度由代际配置决定，跨代际查询使用 active 代际的 embedder
 * 由调用方保证（生产装配 buildEmbedder 与 resolvePipeline 一致）。
 */
export async function hybridSearch(
  deps: HybridSearchDeps,
  input: HybridSearchInput,
): Promise<HybridSearchResult> {
  const nq = normalizeQuery(input.question);
  const route = input.route ?? routeQuery(nq);
  const strategy = input.strategy ?? "auto";
  const k = input.recallK ?? 50;
  const generation = await getActiveGeneration(deps.pool);
  if (!generation) {
    return {
      candidates: [],
      route,
      strategy,
      normalized: nq,
      generationId: null,
      recalls: { bm25: 0, vector: 0 },
    };
  }
  const asOf = input.asOf ?? new Date();
  const aclTokens = principalTokens(input.principal);
  const prefilter = buildPrefilter({
    tenantId: input.principal.tenant_id,
    aclTokens,
    asOf,
  });
  const [bm25Hits, vectorHits] = await Promise.all([
    strategy === "semantic"
      ? Promise.resolve([])
      : bm25Recall(deps.os, generation.physical_index, nq, route, prefilter, k),
    strategy === "keyword"
      ? Promise.resolve([])
      : vectorRecall(
          deps.os,
          deps.embedder,
          generation.physical_index,
          nq,
          prefilter,
          k,
        ),
  ]);
  const candidates = fuseRRF(bm25Hits, vectorHits);
  return {
    candidates,
    route,
    strategy,
    normalized: nq,
    generationId: generation.generation_id,
    recalls: { bm25: bm25Hits.length, vector: vectorHits.length },
  };
}
