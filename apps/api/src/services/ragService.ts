/**
 * 共享 RAG 核心：原文检索、可选 Wiki 辅助、授权门、重排、证据校验。
 *
 * 普通 /query 与 /agent 的 search_raw / search_wiki 都从这里取候选与证据，
 * 避免两条链路各自维护一份 manifest/PDP/domain/rerank 逻辑。
 * 权限语义不变：所有候选仍依次经过 manifest 终审、PDP 复核和业务域过滤；
 * Wiki 只提供导航与回查线索，最终事实引用必须来自原文 EvidenceItem。
 */
import type { Pool } from "pg";
import type { PgPolicyStore, PrincipalContext } from "@kb/policy";
import { decide } from "@kb/policy";
import {
  buildEvidencePack,
  filterDocIdsByMetadata,
  getActiveGeneration,
  getManifest,
  hybridSearch,
  normalizeQuery,
  physicalIndexName,
  rerankCandidates,
  searchWikiClaims,
  verifyClaimSupport,
  RRF_K,
  hasMetadataFilters,
  type EvidenceItem,
  type HybridSearchDeps,
  type HybridSearchResult,
  type MetadataFilters,
  type RerankProvider,
  type RerankResult,
  type RecallCandidate,
  type RetrievalStrategy,
} from "@kb/retrieval";
import { metrics as tm } from "@kb/telemetry";
import {
  gateWikiClaims,
  type GatedWikiClaim,
  type WikiServiceDeps,
} from "./wikiService.js";
import { hasInjection, scanInjection } from "../lib/injectionGuard.js";

export interface RagCoreDeps {
  pool: Pool;
  search: HybridSearchDeps;
  store: PgPolicyStore;
  reranker?: RerankProvider;
  wiki?: WikiServiceDeps;
}

export interface WikiContextItem {
  claim_id: string;
  page_id: string;
  entity_name: string;
  /** 交集投影：可见页面全部 claim 才给标题（敏感实体名防泄露） */
  page_title: string | null;
  text: string;
  sources: { doc_id: string; version_id: string }[];
}

export interface VerifiedClaim {
  text: string;
  evidence_ids: string[];
}

export interface RetrieveCandidatesInput {
  question: string;
  asOf: Date;
  domain?: string;
  filters?: MetadataFilters;
  strategy?: RetrievalStrategy;
  includeWiki?: boolean;
  recallK?: number;
  augmentCandidates?: (
    principal: PrincipalContext,
    question: string,
  ) => Promise<RecallCandidate[]>;
}

export interface RetrievedCandidates {
  search: HybridSearchResult;
  wikiClaims: GatedWikiClaim[];
  wikiRecalls: number;
  /** 已合并 Wiki 回查候选，但尚未过 manifest/PDP/domain 门 */
  candidates: RecallCandidate[];
  wikiEnabled: boolean;
  strategy: RetrievalStrategy;
}

export interface WikiBackfillResult {
  generationId: string | null;
  wikiClaims: GatedWikiClaim[];
  wikiRecalls: number;
  candidates: RecallCandidate[];
}

/** Wiki 回查补位分：低于任何 RRF 命中，高于 0，只补召回缺口。 */
const WIKI_BACKFILL_SCORE = 1 / (RRF_K + 200);

function searchPrincipal(principal: PrincipalContext): {
  principal_id: string;
  group_ids: string[];
  tenant_id: string;
} {
  return {
    principal_id: principal.principal_id,
    group_ids: principal.group_ids,
    tenant_id: principal.tenant_id,
  };
}

/**
 * 原文召回 + 可选 Wiki claim 召回/回查。返回的候选尚未过 manifest/PDP/domain，
 * 调用方必须继续调用 gateCandidates。
 */
export async function retrieveCandidatesWithWiki(
  deps: RagCoreDeps,
  principal: PrincipalContext,
  input: RetrieveCandidatesInput,
): Promise<RetrievedCandidates> {
  const strategy = input.strategy ?? "auto";
  const includeWiki = input.includeWiki !== false;
  const filters: MetadataFilters = {
    ...(input.filters ?? {}),
    ...(input.domain ? { domain: input.domain } : {}),
  };
  const search = await hybridSearch(deps.search, {
    question: input.question,
    principal: searchPrincipal(principal),
    asOf: input.asOf,
    strategy,
    ...(hasMetadataFilters(filters) ? { filters } : {}),
    ...(input.recallK !== undefined ? { recallK: input.recallK } : {}),
  });

  let wikiClaims: GatedWikiClaim[] = [];
  let wikiRecalls = 0;
  let candidates = search.candidates;
  const wikiEnabled = Boolean(includeWiki && deps.wiki);

  if (wikiEnabled && deps.wiki && search.generationId) {
    const wikiHits = await searchWikiClaims(deps.search.os, {
      question: input.question,
      principal: searchPrincipal(principal),
      asOf: input.asOf,
    });
    wikiRecalls = wikiHits.length;
    if (wikiHits.length > 0) {
      const gated = await gateWikiClaims(deps.wiki, principal, wikiHits);
      wikiClaims = await filterWikiClaimsByMetadata(
        deps.pool,
        principal.tenant_id,
        gated,
        filters,
      );
      candidates = await backfillWikiSourceChunks(
        deps.search.os,
        physicalIndexName(search.generationId),
        search.candidates,
        wikiClaims,
      );
    }
  }

  if (input.augmentCandidates) {
    const extra = await input.augmentCandidates(principal, input.question);
    if (extra.length > 0) {
      const seen = new Set(candidates.map((candidate) => candidate.chunkId));
      candidates = [
        ...candidates,
        ...extra.filter((candidate) => !seen.has(candidate.chunkId)),
      ];
    }
  }

  return {
    search,
    wikiClaims,
    wikiRecalls,
    candidates,
    wikiEnabled,
    strategy,
  };
}

/**
 * Agent 的 search_wiki 专用路径：Wiki 召回 → claim 级精确门 → 回查当前代际
 * raw chunk（只收 state=active）→ 走与 search_raw 相同的三道候选门。
 */
export async function retrieveWikiBackfill(
  deps: RagCoreDeps,
  principal: PrincipalContext,
  input: {
    question: string;
    asOf: Date;
    domain?: string;
    filters?: MetadataFilters;
    limit?: number;
  },
): Promise<WikiBackfillResult> {
  if (!deps.wiki) {
    return {
      generationId: null,
      wikiClaims: [],
      wikiRecalls: 0,
      candidates: [],
    };
  }
  const generation = await getActiveGeneration(deps.pool);
  if (!generation) {
    return {
      generationId: null,
      wikiClaims: [],
      wikiRecalls: 0,
      candidates: [],
    };
  }
  const wikiHits = await searchWikiClaims(deps.search.os, {
    question: input.question,
    principal: searchPrincipal(principal),
    asOf: input.asOf,
    k: input.limit ?? 20,
  });
  if (wikiHits.length === 0) {
    return {
      generationId: generation.generation_id,
      wikiClaims: [],
      wikiRecalls: 0,
      candidates: [],
    };
  }
  const gated = await filterWikiClaimsByMetadata(
    deps.pool,
    principal.tenant_id,
    await gateWikiClaims(deps.wiki, principal, wikiHits),
    {
      ...(input.filters ?? {}),
      ...(input.domain ? { domain: input.domain } : {}),
    },
  );
  let candidates = await backfillWikiSourceChunks(
    deps.search.os,
    physicalIndexName(generation.generation_id),
    [],
    gated,
  );
  candidates = await gateCandidates(
    deps,
    principal,
    candidates,
    input.domain,
    input.filters,
  );
  return {
    generationId: generation.generation_id,
    wikiClaims: gated,
    wikiRecalls: wikiHits.length,
    candidates,
  };
}

/** Wiki claim 的必需来源 chunk 回查（仅当前代际 active chunk）。 */
async function backfillWikiSourceChunks(
  os: RagCoreDeps["search"]["os"],
  physicalIndex: string,
  rawCandidates: RecallCandidate[],
  wikiClaims: GatedWikiClaim[],
): Promise<RecallCandidate[]> {
  const chunkIds = [
    ...new Set(
      wikiClaims.flatMap((claim) =>
        claim.required.flatMap((source) => source.chunk_ids),
      ),
    ),
  ].slice(0, 100);
  if (chunkIds.length === 0) return rawCandidates;
  const sources = await os.mget(physicalIndex, chunkIds);
  const existing = new Set(rawCandidates.map((candidate) => candidate.chunkId));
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

/** 三道候选门：manifest 版本终审 → PDP 批量复核 → 业务域过滤。 */
export async function gateCandidates(
  deps: RagCoreDeps,
  principal: PrincipalContext,
  candidates: RecallCandidate[],
  domain?: string,
  filters?: MetadataFilters,
): Promise<RecallCandidate[]> {
  const versionGated = await gateByManifest(
    deps.pool,
    principal.tenant_id,
    candidates,
  );
  const pdpAllowed = await gateByPdp(deps, principal, versionGated);
  const combined: MetadataFilters = {
    ...(filters ?? {}),
    ...(domain ? { domain } : {}),
  };
  return hasMetadataFilters(combined)
    ? gateByMetadata(deps.pool, principal.tenant_id, pdpAllowed, combined)
    : pdpAllowed;
}

export async function rerankGatedCandidates(
  deps: Pick<RagCoreDeps, "reranker">,
  question: string,
  candidates: RecallCandidate[],
): Promise<RerankResult> {
  const normalized = normalizeQuery(question);
  return rerankCandidates(
    {
      question: normalized.normalized,
      terms: normalized.terms,
      codes: normalized.codes,
      candidates,
    },
    deps.reranker ? { provider: deps.reranker } : {},
  );
}

/** manifest 终审：版本 ∈ {current, fallback} 且未阻断；无 manifest fail closed。 */
export async function gateByManifest(
  pool: Pool,
  tenantId: string,
  candidates: RecallCandidate[],
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((candidate) => candidate.docId))];
  const manifests = new Map<
    string,
    { allowed: Set<string>; blocked: boolean }
  >();
  for (const docId of docIds) {
    const manifest = await getManifest(pool, tenantId, docId);
    manifests.set(
      docId,
      manifest
        ? {
            allowed: new Set(
              [
                manifest.current_version_id,
                manifest.fallback_version_id,
              ].filter((versionId): versionId is string => Boolean(versionId)),
            ),
            blocked: manifest.blocked,
          }
        : { allowed: new Set(), blocked: true },
    );
  }
  return candidates.filter((candidate) => {
    const manifest = manifests.get(candidate.docId);
    return (
      manifest && !manifest.blocked && manifest.allowed.has(candidate.versionId)
    );
  });
}

/** PDP 批量复核：deny 优先、未明确允许即拒绝。 */
export async function gateByPdp(
  deps: { store: PgPolicyStore },
  principal: PrincipalContext,
  candidates: RecallCandidate[],
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((candidate) => candidate.docId))];
  if (docIds.length === 0) return [];
  const facts = await deps.store.resourceFactsBatch(
    principal.tenant_id,
    docIds,
  );
  const decisions = new Map<string, ReturnType<typeof decide>>();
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
  const allowed = candidates.filter(
    (candidate) => decisions.get(candidate.docId)?.decision === "allow",
  );
  const denied = candidates.length - allowed.length;
  if (denied > 0) tm.aclDenied.inc({}, denied);
  return allowed;
}

/**
 * 元数据收敛（纵深防御）：与 OS 前置过滤同语义，PG 侧再核一遍。
 * 同时覆盖「命中文档超过下推上限」时的退化路径。
 */
export async function gateByMetadata(
  pool: Pool,
  tenantId: string,
  candidates: RecallCandidate[],
  filters: MetadataFilters,
): Promise<RecallCandidate[]> {
  const docIds = [...new Set(candidates.map((candidate) => candidate.docId))];
  if (docIds.length === 0) return [];
  const allowed = await filterDocIdsByMetadata(pool, tenantId, docIds, filters);
  return candidates.filter((candidate) => allowed.has(candidate.docId));
}

/**
 * Wiki claim 的元数据门控：claim 的全部 required 来源都必须落在筛选范围内。
 * 与原文候选同一口径（先筛选后召回），避免筛选只约束原文、Wiki 旁路漏出。
 */
export async function filterWikiClaimsByMetadata(
  pool: Pool,
  tenantId: string,
  claims: GatedWikiClaim[],
  filters: MetadataFilters,
): Promise<GatedWikiClaim[]> {
  if (claims.length === 0 || !hasMetadataFilters(filters)) return claims;
  const docIds = [
    ...new Set(claims.flatMap((claim) => claim.required.map((r) => r.doc_id))),
  ];
  const allowed = await filterDocIdsByMetadata(pool, tenantId, docIds, filters);
  return claims.filter((claim) =>
    claim.required.every((r) => allowed.has(r.doc_id)),
  );
}

/** 业务域收敛：只保留 source_document.domain === domain 的候选。 */
export async function gateByDomain(
  pool: Pool,
  tenantId: string,
  candidates: RecallCandidate[],
  domain: string,
): Promise<RecallCandidate[]> {
  return gateByMetadata(pool, tenantId, candidates, { domain });
}

export function toWikiContextItems(
  claims: GatedWikiClaim[],
  limit = 5,
): WikiContextItem[] {
  return claims.slice(0, limit).map((claim) => ({
    claim_id: claim.claim_id,
    page_id: claim.page_id,
    entity_name: claim.entity_name,
    page_title: claim.page_title,
    text: claim.text,
    sources: claim.required.map((source) => ({
      doc_id: source.doc_id,
      version_id: source.version_id,
    })),
  }));
}

/**
 * 第 5 道输出校验的共享实现：证据引用、注入防线、数值/编号覆盖。
 * 调用方只负责把返回的 claims 渲染成最终答案；任何未通过校验的 claim 都不会返回。
 */
export function verifyDraftClaims(
  rawClaims: { text: string; evidence_ids: string[] }[],
  evidence: EvidenceItem[],
  initialGaps: string[] = [],
): { claims: VerifiedClaim[]; gaps: string[]; dropped: number } {
  const byId = new Map(evidence.map((item) => [item.evidence_id, item]));
  const claims: VerifiedClaim[] = [];
  const gaps = [...initialGaps];
  let dropped = 0;
  for (const claim of rawClaims) {
    const cited = claim.evidence_ids
      .map((id) => byId.get(id))
      .filter((item): item is EvidenceItem => Boolean(item));
    if (cited.length === 0) {
      dropped += 1;
      gaps.push("claim 引用的证据不在本次证据包内，已删除。");
      continue;
    }
    const injected = scanInjection(claim.text);
    if (injected.length > 0) {
      dropped += 1;
      gaps.push(
        `claim 命中疑似提示注入模式（${injected.map((match) => match.pattern_id).join("、")}），已删除。`,
      );
      continue;
    }
    const violations = verifyClaimSupport(
      claim.text,
      cited.map((item) => `${item.context_prefix}\n${item.text}`),
    );
    if (violations.length > 0) {
      dropped += 1;
      gaps.push(
        `claim 含证据未覆盖的${violations[0]!.kind === "number" ? "数值" : "编号"}（${violations.map((violation) => violation.token).join("、")}），已删除。`,
      );
      continue;
    }
    claims.push({
      text: claim.text,
      evidence_ids: cited.map((item) => item.evidence_id),
    });
  }
  return { claims, gaps, dropped };
}

export function verifyDraftConflicts(
  rawConflicts: { description: string; evidence_ids: string[] }[],
  evidence: EvidenceItem[],
): { description: string; evidence_ids: string[] }[] {
  const evidenceIds = new Set(evidence.map((item) => item.evidence_id));
  return rawConflicts.filter(
    (conflict) =>
      !hasInjection(conflict.description) &&
      conflict.evidence_ids.length > 0 &&
      conflict.evidence_ids.every((id) => evidenceIds.has(id)),
  );
}

export { buildEvidencePack };
