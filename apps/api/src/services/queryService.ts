/**
 * 查询编排（设计 §7.2 直接检索链路 + §6.2 查询期五道授权）。
 * 第 1 道（入口）：路由层 authenticate（租户/主体服务端解析）；
 * 第 2 道（检索前置过滤）：hybridSearch 两路召回同构 filter（tenant/ACL/state/时效）；
 * 第 3 道（入上下文前复核）：manifest 版本终审 + PDP decideBatch（deny 优先、未明确允许即拒绝）；
 * 第 4 道（证据获取授权）：openEvidence 逐条 PDP + manifest 复核；
 * 第 5 道（输出前泄露检查）：答案只由「通过校验的 claims」渲染；claim 引用的
 * evidence_id 必须在本次证据包内、数值/编号必须被证据覆盖，否则删 claim。
 * Step 8 加固：
 * - 输出侧注入防线（§12.1）：claim/conflict/gap 命中注入模式 → 确定性删除；
 * - 安全查询缓存（§6.5）：键含 tenant/权限指纹/authz_generation/index_generation/
 *   查询规范化/模型与管线版本；命中=同权限面重放（cache_hit 标记），不重复落账本；
 * - onProgress 进度钩子：SSE 终局验证前只发安全阶段名（无内容）。
 * 日志只记 id/计数/模式（硬规则 8：问题、证据、答案原文不落日志）。
 */
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrincipalContext } from "@kb/policy";
import { decide } from "@kb/policy";
import {
  buildEvidencePack,
  getManifest,
  getActiveGeneration,
  physicalIndexName,
  CrossEncoderReranker,
  RETRIEVAL_PIPELINE_VERSION,
  type EvidenceItem,
  type GenerationRow,
  type MetadataFilters,
  type RecallCandidate,
  type RerankProvider,
  type RetrievalStrategy,
} from "@kb/retrieval";
import {
  DeterministicMockGenerator,
  GenerationError,
  type GenerationProvider,
  type GenerationDraft,
} from "./generationService.js";
import { GENERATION_PIPELINE_VERSION } from "./generationVersion.js";
import {
  DEFAULT_SPACE_ID,
  spacesOfDocuments,
  type DocumentSpace,
} from "./spaceService.js";
import {
  gateCandidates,
  rerankGatedCandidates,
  retrieveCandidatesWithWiki,
  toWikiContextItems,
  verifyDraftClaims,
  verifyDraftConflicts,
  type RagCoreDeps,
  type VerifiedClaim,
  type WikiContextItem,
} from "./ragService.js";
import {
  buildQueryCacheKey,
  type SecureQueryCache,
} from "../lib/secureCache.js";
import { hasInjection } from "../lib/injectionGuard.js";
import type { ActiveSpan, Tracer } from "@kb/telemetry";
import { metrics as tm } from "@kb/telemetry";

export type { VerifiedClaim, WikiContextItem } from "./ragService.js";
export { gateByDomain, gateByManifest, gateByPdp } from "./ragService.js";

export interface QueryServiceDeps extends RagCoreDeps {
  generator: GenerationProvider;
  /** Step 8 安全查询缓存（缺省不缓存；由 app.ts 按环境构造注入） */
  cache?: SecureQueryCache;
  /** Step 12 可观测：span 树（retrieval→gates→rerank→evidence→generation→verify） */
  tracer?: Tracer;
  /**
   * Step 13（实验）：候选增强钩子——检索召回后、manifest/PDP 门之前注入
   * 额外候选（图 Local Search 回查的原文 chunk）。默认不装配（默认链路零变化）；
   * 注入的候选仍要过后续全部授权门与引用校验，图不豁免任何一道。
   */
  augmentCandidates?: (
    principal: PrincipalContext,
    question: string,
  ) => Promise<RecallCandidate[]>;
}

/** 查询阶段（SSE 安全进度事件只允许这些枚举值，不含任何内容） */
export type QueryStage =
  | "retrieving"
  | "gating"
  | "reranking"
  | "evidence"
  | "generating"
  | "verifying";

export interface QueryRequestInput {
  question: string;
  /** 业务有效时间（YYYY-MM-DD；缺省 now） */
  asOf?: string;
  /** 业务域过滤（Step 7 复核反馈）：只在该业务域文档内检索作答；缺省不限 */
  domain?: string;
  /** 文档级元数据筛选（空间/业务域/来源/权威级别/标签） */
  filters?: MetadataFilters;
  /** 检索策略：auto=BM25+kNN 混合；keyword=仅 BM25；semantic=仅 kNN */
  strategy?: RetrievalStrategy;
  /** 是否启用 Wiki 辅助（默认 true；Wiki 仍只作导航/回查，不单独支撑事实引用） */
  includeWiki?: boolean;
}

export interface QueryFilterEcho {
  space_id: string | null;
  domain: string | null;
  tags: string[];
  source_type: string | null;
  authority_level: string | null;
}

export interface QueryResponse {
  query_id: string;
  /** degraded：生成服务不可用但有证据时，回退确定性证据摘录（P1-8）；
   *  不是正常 AI 回答，UI 必须明示，响应不进缓存 */
  mode: "answer" | "partial" | "refusal" | "degraded";
  refusal_reason:
    "no_evidence" | "unanswerable" | "generation_unavailable" | null;
  /** 降级标记（P1-8）：mode=degraded 时恒 true；评测与反馈口径单列，防污染质量基线 */
  degraded: boolean;
  /** 用户可见正文：仅由已验证 claims/缺口/冲突渲染（设计 §7.5） */
  answer: string | null;
  /** sha256(answer ?? "")——不含原文；POST /feedback 用它做服务端一致性校验（Step 7） */
  answer_hash: string;
  claims: VerifiedClaim[];
  gaps: string[];
  conflicts: { description: string; evidence_ids: string[] }[];
  /** 证据都过了 manifest 终审与 PDP 批量复核，所属空间随文档带出（产品化 P0-2） */
  evidence: (EvidenceItem & DocumentSpace)[];
  /** Step 9：Wiki claim 导航上下文（已过精确门；非事实引用） */
  wiki: WikiContextItem[];
  meta: {
    route: "exact" | "semantic";
    strategy: RetrievalStrategy;
    wiki_enabled: boolean;
    principal_id: string;
    tenant_id: string;
    authz_generation: number;
    index_generation: string | null;
    retrieval_version: string;
    rerank_provider: string;
    rerank_degraded: boolean;
    model: string;
    recalls: { bm25: number; vector: number };
    /** Step 9：wiki claim 召回命中数（精确门之前） */
    wiki_recalls: number;
    pruned_candidates: number;
    dropped_claims: number;
    /** Step 11：生成 usage（真实 provider 才有；mock 为 null；仅计量用） */
    generation_usage?: { input_tokens: number; output_tokens: number } | null;
    /** Step 8：安全缓存命中重放标记（仅命中响应携带） */
    cache_hit?: boolean;
    /** 本次查询生效的文档级筛选（回显 + 落账，用于质量运营分析） */
    filters: QueryFilterEcho;
  };
}

/** 归一化元数据筛选：去空白、标签去重排序、domain 与 filters.domain 合并 */
export function normalizeQueryFilters(
  domain?: string,
  filters?: MetadataFilters,
): MetadataFilters {
  const clean = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  };
  const mergedDomain = clean(filters?.domain) ?? clean(domain);
  const tags = [
    ...new Set((filters?.tags ?? []).map((t) => t.trim()).filter(Boolean)),
  ].sort();
  const out: MetadataFilters = {
    ...(clean(filters?.spaceId) ? { spaceId: clean(filters?.spaceId) } : {}),
    ...(mergedDomain ? { domain: mergedDomain } : {}),
    ...(clean(filters?.sourceType)
      ? { sourceType: clean(filters?.sourceType) }
      : {}),
    ...(clean(filters?.authorityLevel)
      ? { authorityLevel: clean(filters?.authorityLevel) }
      : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
  return out;
}

export function echoQueryFilters(filters: MetadataFilters): QueryFilterEcho {
  return {
    space_id: filters.spaceId ?? null,
    domain: filters.domain ?? null,
    tags: filters.tags ?? [],
    source_type: filters.sourceType ?? null,
    authority_level: filters.authorityLevel ?? null,
  };
}

/** evidence 摘录入库上限（引用面板足够；过长截断不改变语义边界时按句截） */
const EXCERPT_MAX_CHARS = 2000;

/** 反馈一致性锚点：sha256(answer ?? "")（拒答时为空串哈希；不泄露内容） */
export function hashAnswer(answer: string | null): string {
  return createHash("sha256")
    .update(answer ?? "")
    .digest("hex");
}

export interface RunQueryOptions {
  /** 安全进度钩子（SSE 用）：只在阶段切换时收到枚举阶段名，绝不收到内容 */
  onProgress?: (stage: QueryStage) => void;
  /**
   * R8：取消信号（SSE 断连）。阶段边界检查——用户关闭浏览器即停止
   * 后续昂贵阶段（重排/生成/校验），不再空转到完成。已完成的检索
   * 不回滚（pg 无事务可中断的检索语义）；persistRun 跳过（无消费者，
   * 不产生半途 query_run 行）。
   */
  signal?: AbortSignal;
}

/** 信号取消错误：路由层识别为「客户端已走」——不再发事件（写失败无妨），只收尾 */
export class QueryAbortedError extends Error {
  constructor() {
    super("query aborted: client disconnected");
    this.name = "QueryAbortedError";
  }
}

/** 阶段边界守卫：signal 已中止 → 抛 QueryAbortedError（fetch 已走，无需再发事件） */
function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new QueryAbortedError();
}

export async function runQuery(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  input: QueryRequestInput,
  opts: RunQueryOptions = {},
): Promise<QueryResponse> {
  const asOf = input.asOf ? new Date(`${input.asOf}T00:00:00Z`) : new Date();
  if (Number.isNaN(asOf.getTime())) {
    throw new QueryInputError("as_of 必须是 YYYY-MM-DD");
  }
  const strategy = input.strategy ?? "auto";
  const includeWiki = input.includeWiki !== false;
  const filters = normalizeQueryFilters(input.domain, input.filters);

  // ---- 安全缓存（Step 8，§6.5）：先取索引代际（键成分），命中即同权限面重放 ----
  // 撤权/删除/ACL 变更 → bumpTenantAuthzGeneration → principal.authz_generation
  // 每次请求从 DB 重读 → 键必然变化 → 旧缓存不可命中（机制保证，非约定）。
  const generation = await getActiveGeneration(deps.pool);
  const cache = deps.cache?.enabled ? deps.cache : undefined;
  const cacheKey = cache
    ? buildQueryCacheKey({
        principal,
        question: input.question,
        asOf: input.asOf,
        domain: filters.domain,
        filters,
        indexGeneration: generation?.generation_id ?? null,
        model: deps.generator.model,
        rerankProvider: deps.reranker?.provider ?? "none",
        strategy,
        includeWiki,
      })
    : undefined;
  if (cache && cacheKey) {
    const cached = cache.get<QueryResponse>(cacheKey);
    if (cached) {
      // 重放原响应（含原 query_id：反馈按原 run 对账；不重复写 query_run/query_evidence）
      return { ...cached, meta: { ...cached.meta, cache_hit: true } };
    }
  }

  const started = Date.now();
  const resp = await executeQuery(deps, principal, input, {
    asOf,
    generation,
    strategy,
    includeWiki,
    filters,
    startedAt: started,
    onProgress: opts.onProgress,
    signal: opts.signal,
  });
  // Step 12 指标：区分简单查询（exact/semantic）与 Agent 查询的延迟/模式分布
  const routeLabel = resp.meta.route;
  tm.queryDuration.observe(
    { route: routeLabel },
    (Date.now() - started) / 1000,
  );
  tm.queryRequests.inc({ route: routeLabel, mode: resp.mode });
  if (resp.meta.rerank_degraded) tm.degraded.inc({ kind: "rerank" });
  if (resp.meta.cache_hit) tm.cacheHits.inc();
  if (resp.meta.generation_usage) {
    tm.generationTokens.inc(
      { direction: "input", model: resp.meta.model },
      resp.meta.generation_usage.input_tokens,
    );
    tm.generationTokens.inc(
      { direction: "output", model: resp.meta.model },
      resp.meta.generation_usage.output_tokens,
    );
  }
  // transient 生成失败不缓存（服务恢复后应重试）；降级响应（P1-8）同样不缓存
  // ——generationDegraded 的摘录答案会随服务恢复被真实生成替代，缓存会让旧
  // 降级答案滞留到 TTL。其余（含拒答）可安全缓存。
  if (
    cache &&
    cacheKey &&
    resp.refusal_reason !== "generation_unavailable" &&
    !resp.degraded
  ) {
    cache.set(cacheKey, principal.tenant_id, resp);
  }
  return resp;
}

async function executeQuery(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  input: QueryRequestInput,
  ctx: {
    asOf: Date;
    generation: GenerationRow | null;
    strategy: RetrievalStrategy;
    includeWiki: boolean;
    filters: MetadataFilters;
    startedAt: number;
    onProgress?: (stage: QueryStage) => void;
    signal?: AbortSignal;
  },
): Promise<QueryResponse> {
  const progress = ctx.onProgress ?? (() => undefined);
  const queryId = `q:${randomUUID()}`;

  const noTracer: Tracer | undefined = deps.tracer;
  const noopActive: ActiveSpan = {
    setAttribute: () => undefined,
    setStatus: () => undefined,
  };
  const span = async <T>(
    name: string,
    attrs: Record<string, string | number | boolean>,
    fn: (a: ActiveSpan) => Promise<T>,
  ): Promise<T> =>
    noTracer ? noTracer.withSpan(name, attrs, fn) : fn(noopActive);

  // ---- 检索（第 2 道在 hybridSearch 内）----
  checkAborted(ctx.signal);
  progress("retrieving");
  const retrieved = await span(
    "query.retrieval",
    {
      strategy: ctx.strategy,
      include_wiki: ctx.includeWiki,
    },
    async (a) => {
      const result = await retrieveCandidatesWithWiki(deps, principal, {
        question: input.question,
        asOf: ctx.asOf,
        domain: ctx.filters.domain,
        filters: ctx.filters,
        strategy: ctx.strategy,
        includeWiki: ctx.includeWiki,
        augmentCandidates: deps.augmentCandidates,
      });
      a.setAttribute("bm25_recalls", result.search.recalls.bm25);
      a.setAttribute("vector_recalls", result.search.recalls.vector);
      a.setAttribute("candidates", result.candidates.length);
      a.setAttribute("wiki_recalls", result.wikiRecalls);
      return result;
    },
  );
  const search = retrieved.search;
  const wikiContext = toWikiContextItems(retrieved.wikiClaims);
  const wikiRecalls = retrieved.wikiRecalls;

  // ---- 第 3 道：manifest 版本终审 + PDP 批量复核 + 业务域过滤 ----
  progress("gating");
  const gated = await span(
    "query.pdp_gate",
    { in_candidates: retrieved.candidates.length },
    async (a) => {
      const allowed = await gateCandidates(
        deps,
        principal,
        retrieved.candidates,
        ctx.filters.domain,
        ctx.filters,
      );
      a.setAttribute("out_candidates", allowed.length);
      return allowed;
    },
  );

  // ---- 重排（只改变已授权候选顺序，不引入新候选）----
  checkAborted(ctx.signal); // 重排前：断连则不进入重排/生成等昂贵阶段
  progress("reranking");
  const rerank = await span(
    "query.rerank",
    { provider: deps.reranker?.provider ?? "deterministic" },
    () => rerankGatedCandidates(deps, search.normalized.normalized, gated),
  );

  // ---- 证据包（父块扩展/去重/多样性/预算/冲突标记）----
  progress("evidence");
  let evidence: EvidenceItem[] = [];
  let pruned = 0;
  if (rerank.ranked.length > 0 && ctx.generation) {
    const pack = await span(
      "query.evidence_pack",
      { ranked: rerank.ranked.length },
      async (a) => {
        const p = await buildEvidencePack(
          deps.search.os,
          physicalIndexName(ctx.generation!.generation_id),
          principal.tenant_id,
          rerank.ranked.map((r) => r.candidate),
          rerank.ranked.map((r) => r.score),
        );
        a.setAttribute("items", p.items.length);
        a.setAttribute("pruned", p.pruned);
        return p;
      },
    );
    evidence = pack.items;
    pruned = pack.pruned;
  }

  const baseMeta: QueryResponse["meta"] = {
    route: search.route,
    strategy: retrieved.strategy,
    wiki_enabled: retrieved.wikiEnabled,
    principal_id: principal.principal_id,
    tenant_id: principal.tenant_id,
    authz_generation: principal.authz_generation,
    index_generation: search.generationId,
    retrieval_version: RETRIEVAL_PIPELINE_VERSION,
    rerank_provider: rerank.provider,
    rerank_degraded: rerank.degraded,
    model: deps.generator.model,
    recalls: search.recalls,
    wiki_recalls: wikiRecalls,
    pruned_candidates: pruned,
    dropped_claims: 0,
    generation_usage: null,
    filters: echoQueryFilters(ctx.filters),
  };

  // ---- 无证据：拒答（fail closed，不进入生成）----
  if (evidence.length === 0) {
    const resp: QueryResponse = {
      query_id: queryId,
      mode: "refusal",
      degraded: false,
      refusal_reason: "no_evidence",
      answer: null,
      answer_hash: hashAnswer(null),
      claims: [],
      gaps: ["未找到满足当前权限与时效约束的证据，无法回答。"],
      conflicts: [],
      evidence: [],
      wiki: wikiContext,
      meta: baseMeta,
    };
    // 断连的拒答不落库（无消费者；QueryAbortedError 在上方守卫抛出，
    // 这里能到说明未断连）
    await persistRun(deps, principal, resp, Date.now() - ctx.startedAt);
    return resp;
  }

  // ---- 生成结构化草稿（失败 → 确定性降级：回退证据摘录，P1-8）----
  // 无证据时已在上方 fail closed 拒答（no_evidence），走到这里必然有证据；
  // 降级仅在已检索到证据时成立，且必须走同一条第 5 道校验（不跳过安全门）。
  checkAborted(ctx.signal); // 生成前：断连则不进入 LLM 调用（最昂贵阶段）
  progress("generating");
  let draft: GenerationDraft;
  let generationDegraded = false;
  try {
    draft = await span(
      "query.generation",
      { model: deps.generator.model },
      () =>
        deps.generator.generate({
          question: input.question,
          evidences: evidence.map((e) => ({
            evidence_id: e.evidence_id,
            text: e.text,
            context_prefix: e.context_prefix,
            doc_title: e.doc_title,
            section_path: e.section_path,
          })),
        }),
    );
    baseMeta.generation_usage = draft.usage ?? null;
  } catch (err) {
    if (!(err instanceof GenerationError)) throw err;
    // 生成不可达/输出非法 → 确定性抽取式摘录（与 Agent 路径 buildFinalDraft
    // 同构；不拼凑未验证内容，明示降级不伪装成 AI 回答，结果不进缓存）
    generationDegraded = true;
    baseMeta.model = `deterministic-fallback(${GENERATION_PIPELINE_VERSION})`;
    draft = await new DeterministicMockGenerator().generate({
      question: input.question,
      evidences: evidence.map((e) => ({
        evidence_id: e.evidence_id,
        text: e.text,
        context_prefix: e.context_prefix,
        doc_title: e.doc_title,
        section_path: e.section_path,
      })),
    });
    tm.degraded.inc({ kind: "generation" });
  }

  // ---- 第 5 道：确定性引用校验 + 注入防线 + 渲染 ----
  checkAborted(ctx.signal); // 校验前：断连则不再跑确定性校验与落库
  progress("verifying");
  const verifyT0 = Date.now();
  // 模型自报缺口先过注入防线（free text 进用户可见 gaps 的唯一来源）
  const initialGaps = draft.missing_evidence.filter((m) => !hasInjection(m));
  const verified = verifyDraftClaims(draft.claims, evidence, initialGaps);
  let claims = verified.claims;
  let gaps = verified.gaps;
  const dropped = verified.dropped;
  // 模型自报 coverage=none：说明性 claim（如“证据未包含…”）不得包装成 answer。
  // 与拒答语义对齐：丢弃 claim、保留缺口清单，fail closed 走 refusal。
  if (draft.coverage === "none" && claims.length > 0) {
    claims = [];
    if (gaps.length === 0) gaps = ["证据不足以回答问题，拒答。"];
  }

  // 冲突：证据包内的版本过渡冲突 + 模型上报（id 校验通过才保留）
  const conflicts: QueryResponse["conflicts"] = [];
  const transitionDocs = [
    ...new Set(evidence.filter((e) => e.conflict).map((e) => e.doc_id)),
  ];
  for (const docId of transitionDocs) {
    conflicts.push({
      description: `文档 ${docId} 存在版本过渡期并存证据（current/fallback），已进入冲突裁决。`,
      evidence_ids: evidence
        .filter((e) => e.doc_id === docId && e.conflict)
        .map((e) => e.evidence_id),
    });
  }
  conflicts.push(...verifyDraftConflicts(draft.conflicts, evidence));

  // 降级优先于 partial/answer 判定：只要有降级标记就走 degraded 模式，
  // 让 UI/评测/反馈口径都能单列（P1-8 防污染质量基线）；拒答语义不受影响
  const mode: QueryResponse["mode"] =
    generationDegraded && claims.length > 0
      ? "degraded"
      : claims.length === 0 || draft.coverage === "none"
        ? "refusal"
        : dropped > 0 || draft.coverage === "partial"
          ? "partial"
          : "answer";
  const answer =
    claims.length === 0
      ? null
      : [
          ...claims.map((c) => c.text),
          ...(generationDegraded
            ? ["（AI 生成暂不可用，以上为证据原文摘录，未经 AI 综合。）"]
            : []),
          ...(mode === "partial"
            ? ["（以上为部分回答，存在缺口，见 gaps。）"]
            : []),
          ...(conflicts.length > 0
            ? ["（证据存在冲突，见 conflicts；冲突期间以原文证据为准。）"]
            : []),
        ].join("\n");
  if (claims.length === 0 && gaps.length === 0) {
    gaps.push("证据未能支撑任何可验证结论，拒答。");
  }

  if (deps.tracer) {
    await deps.tracer.withSpan(
      "query.verify",
      {
        kept_claims: claims.length,
        dropped_claims: dropped,
        conflicts: conflicts.length,
        ms: Date.now() - verifyT0,
      },
      async () => undefined,
    );
  }
  const resp: QueryResponse = {
    query_id: queryId,
    mode,
    degraded: mode === "degraded",
    refusal_reason:
      mode === "refusal"
        ? generationDegraded
          ? "generation_unavailable"
          : "unanswerable"
        : null,
    answer,
    answer_hash: hashAnswer(answer),
    claims,
    gaps,
    conflicts,
    evidence: await withEvidenceSpace(deps.pool, principal.tenant_id, evidence),
    wiki: wikiContext,
    meta: { ...baseMeta, dropped_claims: dropped },
  };
  await persistRun(deps, principal, resp, Date.now() - ctx.startedAt);
  return resp;
}

/** 证据所属空间（ADR-0007 §6）：证据包里的文档都已对调用方可见，空间名才随之带出。
 *  只加在返回给调用方的证据上；证据账本按文档 ID 记，打开时现取并重新过 PDP。 */
async function withEvidenceSpace(
  pool: Pool,
  tenantId: string,
  evidence: EvidenceItem[],
): Promise<QueryResponse["evidence"]> {
  if (evidence.length === 0) return [];
  const spaces = await spacesOfDocuments(
    pool,
    tenantId,
    evidence.map((e) => e.doc_id),
  );
  return evidence.map((e) => {
    const space = spaces.get(e.doc_id) ?? {
      space_id: DEFAULT_SPACE_ID,
      space_name: null,
    };
    return { ...e, ...space };
  });
}

// ---------------------------------------------------------------------------
// 持久化（query_run 骨架 + 证据账本；不含问题/答案原文）
// ---------------------------------------------------------------------------

async function persistRun(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  resp: QueryResponse,
  latencyMs: number,
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO query_run (id, tenant_id, principal_id, route, mode, refusal_reason,
          generation_id, retrieval_version, rerank_provider, model, evidence_count,
          claim_count, dropped_claims, recalls, answer_hash,
          retrieval_strategy, include_wiki, filters, latency_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18::jsonb,$19)`,
      [
        resp.query_id,
        principal.tenant_id,
        principal.principal_id,
        resp.meta.route,
        resp.mode,
        resp.refusal_reason,
        resp.meta.index_generation,
        resp.meta.retrieval_version,
        resp.meta.rerank_provider,
        resp.meta.model,
        resp.evidence.length,
        resp.claims.length,
        resp.meta.dropped_claims,
        JSON.stringify(resp.meta.recalls),
        resp.answer_hash,
        resp.meta.strategy,
        resp.meta.wiki_enabled,
        JSON.stringify(resp.meta.filters),
        Math.max(0, Math.round(latencyMs)),
      ],
    );
    for (const e of resp.evidence) {
      const excerpt = e.text.slice(0, EXCERPT_MAX_CHARS);
      await client.query(
        `INSERT INTO query_evidence (id, query_id, tenant_id, principal_id, doc_id,
            version_id, chunk_id, parent_chunk_id, doc_title, section_path, excerpt,
            context_prefix, block_ids, page, bbox, table_ref, chunk_hash, content_hash,
            authority_level, effective_from, effective_to, security_domain, sources,
            rrf_rank, rerank_score, conflict)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,
                 $17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
        [
          e.evidence_id,
          resp.query_id,
          principal.tenant_id,
          principal.principal_id,
          e.doc_id,
          e.version_id,
          e.chunk_id,
          e.parent_chunk_id,
          e.doc_title,
          e.section_path,
          excerpt,
          e.context_prefix,
          e.block_ids,
          e.page,
          e.bbox ? JSON.stringify(e.bbox) : null,
          e.table_ref ? JSON.stringify(e.table_ref) : null,
          e.chunk_hash,
          e.content_hash,
          e.authority_level,
          e.effective_from,
          e.effective_to,
          e.security_domain,
          e.sources,
          e.rrf_rank,
          e.rerank_score,
          e.conflict,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 第 4 道：证据打开（引用可回原文版本/页码/bbox/表格位置）
// ---------------------------------------------------------------------------

export class EvidenceNotFoundError extends Error {}

export async function openEvidence(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  evidenceId: string,
): Promise<
  EvidenceItem &
    DocumentSpace & {
      query_id: string;
      opened_at: string;
      /** 当前 manifest 终审：打开时该证据版本是否仍是可见版本 */
      version_current: boolean;
      version_fallback: boolean;
    }
> {
  const { rows } = await deps.pool.query<{
    id: string;
    query_id: string;
    doc_id: string;
    version_id: string;
    chunk_id: string;
    parent_chunk_id: string | null;
    doc_title: string;
    section_path: string;
    excerpt: string;
    context_prefix: string;
    block_ids: string[];
    page: number | null;
    bbox: Record<string, unknown> | null;
    table_ref: Record<string, unknown> | null;
    chunk_hash: string | null;
    content_hash: string;
    authority_level: string | null;
    effective_from: string | null;
    effective_to: string | null;
    security_domain: string | null;
    sources: string[];
    rrf_rank: number | null;
    rerank_score: number | null;
    conflict: boolean;
    created_at: Date;
  }>(
    `SELECT id, query_id, doc_id, version_id, chunk_id, parent_chunk_id, doc_title,
            section_path, excerpt, context_prefix, block_ids, page, bbox, table_ref,
            chunk_hash, content_hash, authority_level, effective_from, effective_to,
            security_domain, sources, rrf_rank, rerank_score, conflict, created_at
     FROM query_evidence
     WHERE id = $1 AND tenant_id = $2 AND principal_id = $3`,
    [evidenceId, principal.tenant_id, principal.principal_id],
  );
  const row = rows[0];
  // 不区分不存在与他人证据（避免探测泄露）；统一 404
  if (!row) throw new EvidenceNotFoundError("证据不存在或不可访问");

  // PDP 复核（第 4 道）：撤权/删 ACL 后即使账本在也不可打开
  const facts = await deps.store.resourceFacts(principal.tenant_id, row.doc_id);
  const decision = decide(
    principal,
    { tenant_id: principal.tenant_id, doc_id: row.doc_id, action: "read" },
    facts,
  );
  if (decision.decision !== "allow") {
    throw new EvidenceNotFoundError("证据不存在或不可访问");
  }
  // manifest 终审：阻断或版本已退出可见集 → 不可打开（撤版/删除后旧引用立即失效）
  const m = await getManifest(deps.pool, principal.tenant_id, row.doc_id);
  const visible =
    !m?.blocked &&
    (m?.current_version_id === row.version_id ||
      m?.fallback_version_id === row.version_id);
  if (!visible) {
    throw new EvidenceNotFoundError("证据不存在或不可访问");
  }
  // 走到这里文档已对调用方可见：所属空间这时才可以带出（ADR-0007 §6）
  const space = (
    await spacesOfDocuments(deps.pool, principal.tenant_id, [row.doc_id])
  ).get(row.doc_id) ?? { space_id: DEFAULT_SPACE_ID, space_name: null };
  return {
    ...space,
    evidence_id: row.id,
    query_id: row.query_id,
    tenant_id: principal.tenant_id,
    doc_id: row.doc_id,
    doc_title: row.doc_title,
    version_id: row.version_id,
    chunk_id: row.chunk_id,
    parent_chunk_id: row.parent_chunk_id,
    text: row.excerpt,
    context_prefix: row.context_prefix,
    section_path: row.section_path,
    block_ids: row.block_ids,
    page: row.page,
    bbox: (row.bbox as number[] | null) ?? null,
    table_ref: row.table_ref,
    chunk_hash: row.chunk_hash,
    content_hash: row.content_hash,
    authority_level: row.authority_level,
    effective_from: row.effective_from,
    effective_to: row.effective_to,
    security_domain: row.security_domain,
    sources: row.sources as ("bm25" | "vector")[],
    rrf_rank: row.rrf_rank,
    rerank_score: row.rerank_score,
    conflict: row.conflict,
    opened_at: row.created_at.toISOString(),
    version_current: m?.current_version_id === row.version_id,
    version_fallback: m?.fallback_version_id === row.version_id,
  };
}

export class QueryInputError extends Error {}

/** 生产装配：缺省确定性重排（none）；cross-encoder 配置不完整启动即失败（fail closed） */
export function buildRerankerFromEnv(): RerankProvider | undefined {
  const provider = process.env["RERANK_PROVIDER"] ?? "none";
  if (provider === "none") return undefined;
  if (provider === "cross-encoder") {
    const url = process.env["RERANK_URL"];
    const apiKey = process.env["RERANK_API_KEY"];
    const model = process.env["RERANK_MODEL"];
    if (!url || !apiKey || !model) {
      throw new Error(
        "RERANK_PROVIDER=cross-encoder 需要 RERANK_URL/RERANK_API_KEY/RERANK_MODEL（fail closed）",
      );
    }
    return new CrossEncoderReranker({ url, apiKey, model });
  }
  throw new Error(`未知 RERANK_PROVIDER: ${provider}`);
}
