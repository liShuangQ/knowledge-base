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
import type { PgPolicyStore, PrincipalContext } from "@kb/policy";
import { decide, type PdpDecision } from "@kb/policy";
import {
  buildEvidencePack,
  getManifest,
  getActiveGeneration,
  hybridSearch,
  physicalIndexName,
  rerankCandidates,
  verifyClaimSupport,
  CrossEncoderReranker,
  RETRIEVAL_PIPELINE_VERSION,
  type EvidenceItem,
  type GenerationRow,
  type HybridSearchDeps,
  type OpenSearchClient,
  type RecallCandidate,
  type RerankProvider,
} from "@kb/retrieval";
import {
  DeterministicMockGenerator,
  GenerationError,
  type GenerationProvider,
  type GenerationDraft,
} from "./generationService.js";
import { GENERATION_PIPELINE_VERSION } from "./generationVersion.js";
import { gateWikiClaims, type WikiServiceDeps } from "./wikiService.js";
import {
  DEFAULT_SPACE_ID,
  spacesOfDocuments,
  type DocumentSpace,
} from "./spaceService.js";
import {
  buildQueryCacheKey,
  type SecureQueryCache,
} from "../lib/secureCache.js";
import { scanInjection, hasInjection } from "../lib/injectionGuard.js";
import type { ActiveSpan, Tracer } from "@kb/telemetry";
import { metrics as tm } from "@kb/telemetry";
import { searchWikiClaims, RRF_K } from "@kb/retrieval";

export interface QueryServiceDeps {
  pool: Pool;
  search: HybridSearchDeps;
  store: PgPolicyStore;
  generator: GenerationProvider;
  reranker?: RerankProvider;
  /** Step 8 安全查询缓存（缺省不缓存；由 app.ts 按环境构造注入） */
  cache?: SecureQueryCache;
  /** Step 9 Wiki 依赖（claim 召回 + 查询期精确门 + 回查 raw）；缺省禁用 */
  wiki?: WikiServiceDeps;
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

/** 响应中的 Wiki 导航上下文（§7.4：可附加，但不得单独支撑事实引用） */
export interface WikiContextItem {
  claim_id: string;
  page_id: string;
  entity_name: string;
  /** 交集投影：可见页面全部 claim 才给标题（敏感实体名防泄露） */
  page_title: string | null;
  text: string;
  sources: { doc_id: string; version_id: string }[];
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
}

export interface VerifiedClaim {
  text: string;
  evidence_ids: string[];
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
        domain: input.domain,
        indexGeneration: generation?.generation_id ?? null,
        model: deps.generator.model,
        rerankProvider: deps.reranker?.provider ?? "none",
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
  const search = await span("query.retrieval", {}, async (a) => {
    const r = await hybridSearch(deps.search, {
      question: input.question,
      principal: {
        principal_id: principal.principal_id,
        group_ids: principal.group_ids,
        tenant_id: principal.tenant_id,
      },
      asOf: ctx.asOf,
    });
    a.setAttribute("bm25_recalls", r.recalls.bm25);
    a.setAttribute("vector_recalls", r.recalls.vector);
    a.setAttribute("candidates", r.candidates.length);
    return r;
  });

  // ---- Step 9：Wiki claim 召回（§7.2 W 路）----
  // claim 命中 → 查询期精确门（全部必需来源 PDP + manifest 版本终审）→
  // 沿 source_refs 回查 raw chunk 并入候选池（Wiki 是导航与召回信号，
  // 最终事实引用永远来自原文证据，§7.4）
  let wikiContext: WikiContextItem[] = [];
  let wikiRecalls = 0;
  let mergedCandidates = search.candidates;
  if (deps.wiki && ctx.generation) {
    const wikiHits = await searchWikiClaims(deps.search.os, {
      question: input.question,
      principal: {
        principal_id: principal.principal_id,
        group_ids: principal.group_ids,
        tenant_id: principal.tenant_id,
      },
      asOf: ctx.asOf,
    });
    wikiRecalls = wikiHits.length;
    if (wikiHits.length > 0) {
      const gated = await gateWikiClaims(deps.wiki, principal, wikiHits);
      wikiContext = gated.slice(0, 5).map((g) => ({
        claim_id: g.claim_id,
        page_id: g.page_id,
        entity_name: g.entity_name,
        page_title: g.page_title,
        text: g.text,
        sources: g.required.map((r) => ({
          doc_id: r.doc_id,
          version_id: r.version_id,
        })),
      }));
      mergedCandidates = await backfillWikiSourceChunks(
        deps.search.os,
        physicalIndexName(ctx.generation.generation_id),
        search.candidates,
        gated,
      );
    }
  }

  // ---- Step 13（实验）：图候选增强（默认不装配；注入候选仍过后续全部门）----
  if (deps.augmentCandidates) {
    const extra = await deps.augmentCandidates(principal, input.question);
    if (extra.length > 0) {
      const seen = new Set(mergedCandidates.map((c) => c.chunkId));
      mergedCandidates = [
        ...mergedCandidates,
        ...extra.filter((c) => !seen.has(c.chunkId)),
      ];
    }
  }

  // ---- 第 3 道：manifest 版本终审（current/fallback；blocked/无 manifest 一律拒）----
  const versionGated = await gateByManifest(
    deps.pool,
    principal.tenant_id,
    mergedCandidates,
  );

  // ---- 第 3 道：PDP 批量复核（deny 优先；未明确允许即拒绝）----
  const pdpAllowed = await span(
    "query.pdp_gate",
    { in_candidates: versionGated.length },
    async (a) => {
      const allowed = await gateByPdp(deps, principal, versionGated);
      const denied = versionGated.length - allowed.length;
      a.setAttribute("denied", denied);
      if (denied > 0) tm.aclDenied.inc({}, denied);
      return allowed;
    },
  );
  progress("gating");

  // ---- 业务域过滤（Step 7 复核反馈）：授权门之后、重排之前按 PG 业务域收敛候选。
  // 只删候选不引入新候选（不改变授权面）；业务域未下推 OS 索引，走 PG 批量事实 ----
  const domainFiltered = input.domain
    ? await gateByDomain(
        deps.pool,
        principal.tenant_id,
        pdpAllowed,
        input.domain,
      )
    : pdpAllowed;

  // ---- 重排（只改变已授权候选顺序，不引入新候选）----
  checkAborted(ctx.signal); // 重排前：断连则不进入重排/生成等昂贵阶段
  progress("reranking");
  const rerank = await span(
    "query.rerank",
    { provider: deps.reranker?.provider ?? "deterministic" },
    () =>
      rerankCandidates(
        {
          question: search.normalized.normalized,
          terms: search.normalized.terms,
          codes: search.normalized.codes,
          candidates: domainFiltered,
        },
        deps.reranker ? { provider: deps.reranker } : {},
      ),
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
    await persistRun(deps, principal, resp);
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
  const byId = new Map(evidence.map((e) => [e.evidence_id, e]));
  const claims: VerifiedClaim[] = [];
  // 模型自报缺口先过注入防线（free text 进用户可见 gaps 的唯一来源）
  const gaps: string[] = draft.missing_evidence.filter((m) => !hasInjection(m));
  let dropped = 0;
  for (const claim of draft.claims) {
    // evidence_id 必须存在且属于本次证据包（未知/越权 id 一律不进答案）
    const cited = claim.evidence_ids
      .map((id) => byId.get(id))
      .filter((e): e is EvidenceItem => Boolean(e));
    if (cited.length === 0) {
      dropped += 1;
      gaps.push(`claim 引用的证据不在本次证据包内，已删除。`);
      continue;
    }
    // Step 8 注入防线（§12.1）：claim 命中注入模式 → 确定性删除（不劝阻、不过滤改写）
    const injected = scanInjection(claim.text);
    if (injected.length > 0) {
      dropped += 1;
      gaps.push(
        `claim 命中疑似提示注入模式（${injected.map((m) => m.pattern_id).join("、")}），已删除。`,
      );
      continue;
    }
    // 数值/编号支持度校验（verify.ts：代码执行，不交给模型）
    const violations = verifyClaimSupport(
      claim.text,
      cited.map((e) => `${e.context_prefix}\n${e.text}`),
    );
    if (violations.length > 0) {
      dropped += 1;
      gaps.push(
        `claim 含证据未覆盖的${violations[0]!.kind === "number" ? "数值" : "编号"}（${violations.map((v) => v.token).join("、")}），已删除。`,
      );
      continue;
    }
    claims.push({
      text: claim.text,
      evidence_ids: cited.map((e) => e.evidence_id),
    });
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
  for (const c of draft.conflicts) {
    if (hasInjection(c.description)) continue; // 注入防线：描述命中即整条丢弃
    if (
      c.evidence_ids.length > 0 &&
      c.evidence_ids.every((id) => byId.has(id))
    ) {
      conflicts.push(c);
    }
  }

  // 降级优先于 partial/answer 判定：只要有降级标记就走 degraded 模式，
  // 让 UI/评测/反馈口径都能单列（P1-8 防污染质量基线）；拒答语义不受影响
  const mode: QueryResponse["mode"] =
    generationDegraded && claims.length > 0
      ? "degraded"
      : claims.length === 0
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
  await persistRun(deps, principal, resp);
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
// Step 9：Wiki 命中回查 raw（沿 source_refs 把来源 chunk 并入候选池）
// ---------------------------------------------------------------------------

/** Wiki 回查补位分：低于任何 RRF 命中（1/(k+1)≈0.0164），高于 0；
 *  只补召回缺口，不与 raw 直接命中抢排名（重排阶段统一再排） */
const WIKI_BACKFILL_SCORE = 1 / (RRF_K + 200);

/**
 * 回查 raw：按 claim 必需来源的 chunk_ids 从当前代际物理索引 mget，
 * 仅接受 state=active 的 chunk；与 raw 候选按 chunkId 去重（保留原候选）。
 * 这些 chunk 与 raw 候选走完全相同的 manifest/PDP/重排/证据包路径（纵深防御）。
 */
async function backfillWikiSourceChunks(
  os: OpenSearchClient,
  physicalIndex: string,
  rawCandidates: RecallCandidate[],
  wikiClaims: Awaited<ReturnType<typeof gateWikiClaims>>,
): Promise<RecallCandidate[]> {
  const chunkIds = [
    ...new Set(
      wikiClaims.flatMap((g) => g.required.flatMap((r) => r.chunk_ids)),
    ),
  ].slice(0, 100);
  if (chunkIds.length === 0) return rawCandidates;
  const sources = await os.mget(physicalIndex, chunkIds);
  const existing = new Set(rawCandidates.map((c) => c.chunkId));
  const merged = [...rawCandidates];
  for (const src of sources) {
    if (!src || src["state"] !== "active") continue;
    const chunkId = String(src["chunk_id"] ?? "");
    if (!chunkId || existing.has(chunkId)) continue;
    existing.add(chunkId);
    merged.push({
      docId: String(src["doc_id"] ?? ""),
      versionId: String(src["version_id"] ?? ""),
      chunkId,
      parentChunkId: (src["parent_chunk_id"] as string | null) ?? null,
      bm25Score: null,
      vectorScore: null,
      rrfScore: WIKI_BACKFILL_SCORE,
      source: src,
    });
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 第 3 道实现：manifest 版本终审 + PDP 批量复核
// ---------------------------------------------------------------------------

/** manifest 终审：版本 ∈ {current, fallback} 且未阻断；无 manifest fail closed */
export async function gateByManifest(
  pool: Pool,
  tenantId: string,
  candidates: RecallCandidate[],
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((c) => c.docId))];
  const manifests = new Map<
    string,
    { allowed: Set<string>; blocked: boolean }
  >();
  for (const docId of docIds) {
    const m = await getManifest(pool, tenantId, docId);
    manifests.set(
      docId,
      m
        ? {
            allowed: new Set(
              [m.current_version_id, m.fallback_version_id].filter(
                (v): v is string => Boolean(v),
              ),
            ),
            blocked: m.blocked,
          }
        : { allowed: new Set(), blocked: true }, // 无 manifest 视为不可见
    );
  }
  return candidates.filter((c) => {
    const m = manifests.get(c.docId);
    return m && !m.blocked && m.allowed.has(c.versionId);
  });
}

/** PDP 批量复核：decideBatch + resourceFactsBatch；deny 优先、未明确允许即拒绝 */
export async function gateByPdp(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  candidates: RecallCandidate[],
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((c) => c.docId))];
  if (docIds.length === 0) return [];
  const facts = await deps.store.resourceFactsBatch(
    principal.tenant_id,
    docIds,
  );
  const decisions = new Map<string, PdpDecision>();
  for (const docId of docIds) {
    decisions.set(
      docId,
      decide(
        principal,
        { tenant_id: principal.tenant_id, doc_id: docId, action: "read" },
        facts.get(docId)!,
      ),
    );
  }
  return candidates.filter((c) => decisions.get(c.docId)?.decision === "allow");
}

/** 业务域收敛：只保留 source_document.domain === domain 的候选（域为空即不匹配） */
export async function gateByDomain(
  pool: Pool,
  tenantId: string,
  candidates: RecallCandidate[],
  domain: string,
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((c) => c.docId))];
  if (docIds.length === 0) return [];
  const { rows } = await pool.query<{ doc_id: string }>(
    `SELECT doc_id FROM source_document
      WHERE tenant_id = $1 AND doc_id = ANY($2) AND domain = $3`,
    [tenantId, docIds, domain],
  );
  const allowed = new Set(rows.map((r) => r.doc_id));
  return candidates.filter((c) => allowed.has(c.docId));
}

// ---------------------------------------------------------------------------
// 持久化（query_run 骨架 + 证据账本；不含问题/答案原文）
// ---------------------------------------------------------------------------

async function persistRun(
  deps: QueryServiceDeps,
  principal: PrincipalContext,
  resp: QueryResponse,
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO query_run (id, tenant_id, principal_id, route, mode, refusal_reason,
          generation_id, retrieval_version, rerank_provider, model, evidence_count,
          claim_count, dropped_claims, recalls, answer_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15)`,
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
