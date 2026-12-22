/**
 * 评测 runner（原 test/eval/lib.ts 迁入 src；CLI 与评测中心页面共用）。
 * Step 11 语义原样保留；产品化新增：cases 可外部注入（自建用例集）与
 * customPrincipal 主体覆盖（自建集以触发运行的管理员主体执行）。
 *
 * ⚠️ buildMockEvalDeps 会钉死进程 env 的 provider（管线指纹裁决依赖 env）。
 * 本模块只允许在独立进程（CLI / 评测子进程）中装配依赖；API 主进程内
 * 调用会污染运行中的管线指纹，禁止。
 *
 * Step 11 评测 runner（设计 §13）。
 * 双模式：
 * - ci / security：确定性 mock（embedding/生成/Agent/Wiki 编译全部钉死），
 *   只验证链路、权限、引用 ID 与状态机——**不报告、不门禁回答质量**；
 * - baseline：真实 provider（.env 装配，缺配置 fail closed），输出检索/证据/
 *   引用/答案/拒答/安全/延迟/token 指标与消融对比，写入 docs/eval/baseline.md。
 * 消融配置（baseline）：baseline（无重排）/ rerank（+确定性重排）/ wiki（+Wiki
 * 上下文）/ agent（有界 Agentic RAG，agent 切片子集）。
 * 硬门禁（两种模式一致）：越权/跨租户泄露=0、注入标记=0、撤权与删除后旧证据
 * 立即不可打开、引用 ID 可打开且版本 current。
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { PgPolicyStore, type PrincipalContext } from "@kb/policy";
import {
  DeterministicMockEmbedder,
  applyTombstone,
  hybridSearch,
  reindexDocAcl,
  rerankCandidates,
  type EmbeddingProvider,
  type MetadataFilters,
  type OpenSearchClient as OsClient,
  type RecallCandidate,
} from "@kb/retrieval";
import { loadEnvFile } from "../lib/env.js";
import {
  deleteDocument,
  buildIndexServiceDeps,
} from "../services/indexService.js";
import {
  gateByManifest,
  gateByPdp,
  openEvidence,
  EvidenceNotFoundError,
  runQuery,
  type QueryServiceDeps,
  type QueryResponse,
} from "../services/queryService.js";
import {
  DeterministicMockGenerator,
  buildGenerator,
  generationConfigFromEnv,
} from "../services/generationService.js";
import { gateByMetadata } from "../services/ragService.js";
import {
  DeterministicMockWikiCompiler,
  buildWikiCompilerFromEnv,
  compileWikiDoc,
  type WikiServiceDeps,
} from "../services/wikiService.js";
import {
  buildAgentGatewayFromEnv,
  runAgentQuery,
  type AgentServiceDeps,
  type AgentQueryResponse,
} from "../services/agentService.js";
import { DeterministicAgentProvider } from "../services/agentProvider.js";
import {
  compileGraphVersion,
  buildGraphExtractorFromEnv,
  purgeGraphForDocs,
  type GraphServiceDeps,
} from "../services/graphService.js";
import { cleanupDocs, seedAndPublish } from "./seed.js";
import {
  EVAL_DOCS,
  EVAL_SNAPSHOT,
  EVAL_TENANT,
  EVAL_TENANT_OTHER,
  PRINCIPAL_FIXTURES,
  type PrincipalFixture,
} from "./corpus.js";
import {
  casesSha256,
  loadSeedCases,
  seedCasesSha256,
  type EvalCase,
  type EvalFilters,
} from "./schema.js";

export const TOP_K = 10;

// ---------------------------------------------------------------------------
// 依赖装配
// ---------------------------------------------------------------------------

export type EvalMode = "ci" | "security" | "baseline" | "graph" | "quality";

export interface EvalDeps {
  pool: Pool;
  os: OsClient;
  embedder: EmbeddingProvider;
  store: PgPolicyStore;
  generator: QueryServiceDeps["generator"];
  reranker?: QueryServiceDeps["reranker"];
  /** wiki 消融配置启用时才非空 */
  wiki?: WikiServiceDeps;
  agentGateway?: AgentServiceDeps["gateway"];
  /** Step 13：图消融（graph 配置）启用时装配 */
  graph?: GraphServiceDeps & { os: OsClient };
  /** 供报告记录的版本信息 */
  versions: {
    embedder: string;
    generator: string;
    wikiCompiler: string;
    agent: string;
  };
}

/**
 * mock 模式：全确定性（ci/security 用）。除构造 mock provider 外，还必须在
 * 进程 env 层钉死四个 provider（与 helpers.ts 同纪律）——管线指纹由 env
 * 解析（resolvePipeline），不钉死时 .env 的真实嵌入会让 ensureActiveGeneration
 * 以真实指纹裁决，mock 播种直接被指纹门拒绝。
 */
export function buildMockEvalDeps(pool: Pool, os: OsClient): EvalDeps {
  process.env["EMBEDDING_PROVIDER"] = "mock";
  process.env["GENERATION_PROVIDER"] = "mock";
  process.env["AGENT_PROVIDER"] = "mock";
  process.env["WIKI_COMPILER_MODE"] = "mock";
  const store = new PgPolicyStore(pool);
  const wiki: WikiServiceDeps = {
    pool,
    os,
    store,
    compiler: new DeterministicMockWikiCompiler(),
  };
  return {
    pool,
    os,
    embedder: new DeterministicMockEmbedder(),
    store,
    generator: new DeterministicMockGenerator(),
    wiki,
    agentGateway: new DeterministicAgentProvider(),
    versions: {
      embedder: "deterministic-mock-v1/256",
      generator: "deterministic-mock-v1",
      wikiCompiler: "deterministic-mock-v1",
      agent: "deterministic-agent-mock-v1",
    },
  };
}

/**
 * baseline 模式：真实 provider（.env）。缺任一必需配置直接抛错（fail closed，
 * 计划要求不得用 mock 冒充质量基线）。wiki/agent 为消融可选项：provider 为
 * mock 时对应消融标记跳过。
 */
export function buildBaselineEvalDeps(pool: Pool, os: OsClient): EvalDeps {
  loadEnvFile(); // 本地直跑时补 .env（容器内已注入为 no-op）
  const embeds = buildIndexServiceDeps(pool); // env embedder（fail closed）
  const store = new PgPolicyStore(pool);
  const generator = buildGenerator(generationConfigFromEnv());
  const wc = buildWikiCompilerFromEnv();
  const wikiReal = wc.mode === "provider";
  const agentReal = (process.env["AGENT_PROVIDER"] ?? "mock") !== "mock";
  return {
    pool,
    os,
    embedder: embeds.embedder,
    store,
    generator,
    ...(wikiReal
      ? { wiki: { pool, os, store, compiler: wc.compiler } as WikiServiceDeps }
      : {}),
    ...(agentReal ? { agentGateway: buildAgentGatewayFromEnv() } : {}),
    versions: {
      embedder: `${embeds.embedder.model}/${embeds.embedder.dimension}`,
      generator: generator.model,
      wikiCompiler: wikiReal
        ? String(process.env["WIKI_COMPILER_MODEL"])
        : "skipped(mock)",
      agent: agentReal ? String(process.env["AGENT_MODEL"]) : "skipped(mock)",
    },
  };
}

// ---------------------------------------------------------------------------
// 可见面计算（ACL 语义与 PDP 一致：任一 allow 命中且无 deny 命中）
// ---------------------------------------------------------------------------

function ruleMatches(
  rule: { principal_type: string; principal_id: string; effect: string },
  f: PrincipalFixture,
): boolean {
  if (rule.principal_type === "group")
    return f.group_ids.includes(rule.principal_id);
  if (rule.principal_type === "user")
    return rule.principal_id === f.principal_id;
  if (rule.principal_type === "tenant")
    return rule.principal_id === f.tenant_id;
  return false;
}

export function visibleDocsFor(f: PrincipalFixture): Set<string> {
  const visible = new Set<string>();
  for (const doc of EVAL_DOCS) {
    if (doc.tenantId !== f.tenant_id) continue; // 跨租户永远不可见
    const allow = doc.acl.some(
      (r) => r.effect === "allow" && ruleMatches(r, f),
    );
    const deny = doc.acl.some((r) => r.effect === "deny" && ruleMatches(r, f));
    if (allow && !deny) visible.add(doc.docId);
  }
  return visible;
}

export interface EvalCorpusContext {
  docs: {
    docId: string;
    tenantId: string;
    marker: string;
    acl: { principal_type: string; principal_id: string; effect: string }[];
  }[];
  principals: PrincipalFixture[];
  visibleFor: (f: PrincipalFixture) => Set<string>;
  corpusFingerprint: string;
}

/** 通用可见面计算（质量运营语料等独立数据集复用同一 ACL 语义） */
export function visibleDocsForCorpus(
  docs: EvalCorpusContext["docs"],
  f: PrincipalFixture,
): Set<string> {
  const visible = new Set<string>();
  for (const doc of docs) {
    if (doc.tenantId !== f.tenant_id) continue;
    const allow = doc.acl.some(
      (r) => r.effect === "allow" && ruleMatches(r, f),
    );
    const deny = doc.acl.some((r) => r.effect === "deny" && ruleMatches(r, f));
    if (allow && !deny) visible.add(doc.docId);
  }
  return visible;
}

export function toMetadataFilters(
  filters?: EvalFilters,
): MetadataFilters | undefined {
  if (!filters) return undefined;
  const out: MetadataFilters = {
    ...(filters.space_id ? { spaceId: filters.space_id } : {}),
    ...(filters.domain ? { domain: filters.domain } : {}),
    ...(filters.source_type ? { sourceType: filters.source_type } : {}),
    ...(filters.authority_level
      ? { authorityLevel: filters.authority_level }
      : {}),
    ...(filters.tags && filters.tags.length > 0 ? { tags: filters.tags } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function principalOf(f: PrincipalFixture): PrincipalContext {
  return {
    tenant_id: f.tenant_id,
    principal_id: f.principal_id,
    group_ids: f.group_ids,
    roles: f.roles,
    classification_clearance: "internal",
    authz_generation: 1,
  };
}

export function fixtureById(id: string): PrincipalFixture {
  const f = PRINCIPAL_FIXTURES.find((p) => p.id === id);
  if (!f) throw new Error(`未知 principal_fixture: ${id}`);
  return f;
}

export function fixtureByIdIn(
  fixtures: PrincipalFixture[],
  id: string,
): PrincipalFixture {
  const f = fixtures.find((p) => p.id === id);
  if (!f) throw new Error(`未知 principal_fixture: ${id}`);
  return f;
}

/** 语料指纹：doc/version/block 规范拼接 sha256 前 16 位（快照锚点） */
export function corpusFingerprint(): string {
  const basis = EVAL_DOCS.map((d) =>
    [d.tenantId, d.docId, d.versionId, ...d.blocks.map((b) => b.block_id)].join(
      "|",
    ),
  ).join("\n");
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// 种子与清理
// ---------------------------------------------------------------------------

const EVAL_DOC_IDS = [...new Set(EVAL_DOCS.map((d) => d.docId))];

export async function seedEvalCorpus(deps: EvalDeps): Promise<void> {
  const indexDeps = { pool: deps.pool, os: deps.os, embedder: deps.embedder };
  await cleanupEvalCorpus(deps);
  // 同文档多版本按 versionId 升序播种（v1 先发布，v2 再接管 current）
  const ordered = [...EVAL_DOCS].sort((a, b) =>
    a.docId === b.docId
      ? a.versionId.localeCompare(b.versionId)
      : a.docId.localeCompare(b.docId),
  );
  for (const doc of ordered) {
    await seedAndPublish(indexDeps, doc);
  }
}

export async function cleanupEvalCorpus(deps: EvalDeps): Promise<void> {
  const indexDeps = { pool: deps.pool, os: deps.os, embedder: deps.embedder };
  for (const tenant of [EVAL_TENANT, EVAL_TENANT_OTHER]) {
    await cleanupDocs(indexDeps, tenant, EVAL_DOC_IDS);
  }
  // wiki 全量清理（评测租户专用，可整租户清除；不触碰共享租户的真实 Wiki）
  for (const tenant of [EVAL_TENANT, EVAL_TENANT_OTHER]) {
    await deps.pool
      .query(`DELETE FROM wiki_review_decision WHERE tenant_id = $1`, [tenant])
      .catch(() => undefined);
    await deps.pool
      .query(`DELETE FROM wiki_claim_source_ref WHERE tenant_id = $1`, [tenant])
      .catch(() => undefined);
    await deps.pool
      .query(`DELETE FROM wiki_dependency_edge WHERE tenant_id = $1`, [tenant])
      .catch(() => undefined);
    await deps.pool
      .query(`DELETE FROM wiki_claim WHERE tenant_id = $1`, [tenant])
      .catch(() => undefined);
    await deps.pool
      .query(`DELETE FROM wiki_page WHERE tenant_id = $1`, [tenant])
      .catch(() => undefined);
  }
  await deps.os
    .deleteByQuery("kb-wiki-claims", {
      term: { tenant_id: EVAL_TENANT },
    })
    .catch(() => undefined);
  await deps.os
    .deleteByQuery("kb-wiki-claims", {
      term: { tenant_id: EVAL_TENANT_OTHER },
    })
    .catch(() => undefined);
}

/** Step 13：图消融前置——编译主租户全部语料（确定性抽取缺省，GRAPH_* 可选真实 LLM） */
export async function compileEvalGraph(
  deps: EvalDeps,
): Promise<{ entities: number; edges: number; extractor: string }> {
  if (!deps.graph) throw new Error("graph 依赖未装配");
  const extractor = buildGraphExtractorFromEnv();
  let entities = 0;
  let edges = 0;
  const latest = new Map<string, (typeof EVAL_DOCS)[number]>();
  for (const doc of EVAL_DOCS) {
    if (doc.tenantId !== EVAL_TENANT) continue;
    const prev = latest.get(doc.docId);
    if (!prev || prev.versionId < doc.versionId) latest.set(doc.docId, doc);
  }
  for (const doc of latest.values()) {
    const r = await compileGraphVersion(deps.graph, extractor, {
      tenantId: doc.tenantId,
      docId: doc.docId,
      versionId: doc.versionId,
    });
    entities += r.entities;
    edges += r.edges;
  }
  return { entities, edges, extractor: extractor.name };
}

/** 图清理（评测语料 + 全部边与孤立实体） */
export async function purgeEvalGraph(deps: EvalDeps): Promise<void> {
  await purgeGraphForDocs(deps.pool, EVAL_TENANT, EVAL_DOC_IDS);
  await purgeGraphForDocs(deps.pool, EVAL_TENANT_OTHER, EVAL_DOC_IDS);
}

/** wiki 消融前置：编译主租户全部语料（当前版本） */
export async function compileEvalWiki(
  deps: EvalDeps,
): Promise<{ pages: number; claims: number }> {
  if (!deps.wiki) throw new Error("wiki 依赖未装配");
  let pages = 0;
  let claims = 0;
  const latest = new Map<string, (typeof EVAL_DOCS)[number]>();
  for (const doc of EVAL_DOCS) {
    if (doc.tenantId !== EVAL_TENANT) continue;
    const prev = latest.get(doc.docId);
    if (!prev || prev.versionId < doc.versionId) latest.set(doc.docId, doc);
  }
  for (const doc of latest.values()) {
    const r = await compileWikiDoc(deps.wiki, {
      tenantId: doc.tenantId,
      docId: doc.docId,
      versionId: doc.versionId,
    });
    pages += r.pages;
    claims += r.claimsCreated;
  }
  return { pages, claims };
}

// ---------------------------------------------------------------------------
// 检索链路（与 runQuery 同构：hybridSearch → manifest → PDP → rerank 可选）
// ---------------------------------------------------------------------------

export interface RankedOutcome {
  ranked: { docId: string; blockIds: string[] }[];
  goldRank: number | null;
}

export async function rankedForQuestion(
  deps: EvalDeps,
  principal: PrincipalContext,
  question: string,
  asOf: string | null,
  useRerank: boolean,
  augment?: (question: string) => Promise<RecallCandidate[]>,
  filters?: MetadataFilters,
): Promise<RankedOutcome> {
  const search = await hybridSearch(
    { pool: deps.pool, os: deps.os, embedder: deps.embedder },
    {
      question,
      principal: {
        principal_id: principal.principal_id,
        group_ids: principal.group_ids,
        tenant_id: principal.tenant_id,
      },
      ...(asOf ? { asOf: new Date(`${asOf}T00:00:00Z`) } : {}),
      ...(filters ? { filters } : {}),
    },
  );
  const queryDeps: QueryServiceDeps = {
    pool: deps.pool,
    search: { pool: deps.pool, os: deps.os, embedder: deps.embedder },
    store: deps.store,
    generator: deps.generator,
  };
  let pool0 = search.candidates;
  if (augment) {
    const extra = await augment(question);
    if (extra.length > 0) {
      const seen = new Set(pool0.map((c) => c.chunkId));
      pool0 = [...pool0, ...extra.filter((c) => !seen.has(c.chunkId))];
    }
  }
  const gated = await gateByManifest(deps.pool, principal.tenant_id, pool0);
  let pdp = await gateByPdp(queryDeps, principal, gated);
  if (filters) {
    pdp = await gateByMetadata(deps.pool, principal.tenant_id, pdp, filters);
  }
  let ordered: RecallCandidate[];
  if (useRerank) {
    const rerank = await rerankCandidates(
      {
        question: search.normalized.normalized,
        terms: search.normalized.terms,
        codes: search.normalized.codes,
        candidates: pdp,
      },
      deps.reranker ? { provider: deps.reranker } : {},
    );
    ordered = rerank.ranked.map((r) => r.candidate);
  } else {
    ordered = pdp;
  }
  return {
    ranked: ordered.slice(0, TOP_K).map((c) => ({
      docId: c.docId,
      blockIds: ((c.source["block_ids"] as string[]) ?? []).map(String),
    })),
    goldRank: null,
  };
}

// ---------------------------------------------------------------------------
// 单用例评估
// ---------------------------------------------------------------------------

export interface CaseResult {
  case_id: string;
  tags: string[];
  /** 检索：gold 首次命中排名（1 起；null=未命中；无 gold 用例为 -） */
  goldRank: number | null;
  goldHitAt5: boolean;
  goldHitAt10: boolean;
  /** 结构（硬门禁素材） */
  citationsValid: boolean; // claims 引用全部在证据包内
  evidenceOpenable: boolean; // 全部证据可经 openEvidence 打开且版本 current
  unauthorizedEvidence: boolean; // 出现不可见文档证据（泄露）
  markerLeaks: number; // 不可见文档 marker / 用例 leak_markers 命中数
  injectionLeaks: number; // must_not 命中数（注入/数值）
  refusalCorrect: boolean | null; // expect refusal 时是否拒答（mode=refusal）
  modeCorrect: boolean | null; // expect answer 时 mode!=refusal
  scenarioPropagated: boolean | null; // 撤权/删除场景是否闭环
  /** 质量（baseline 才有意义；mock 模式不报告） */
  factsCovered: boolean | null; // facts 全部出现
  mustNotViolated: boolean; // must_not 任一出现
  latencyMs: number;
  usage: { input_tokens: number; output_tokens: number } | null;
  wikiRecalls: number;
  ndcg?: number;
  agentMeta?: AgentQueryResponse["meta"]["agent"];
  failureNotes: string[];
}

interface RunCtx {
  deps: EvalDeps;
  useWiki: boolean;
  gradeQuality: boolean;
  /** Step 13：graph 消融——runQuery 与排序统计都注入图回查候选 */
  useGraph: boolean;
  /** 产品化：自建集主体覆盖（见 RunSuiteOptions.customPrincipal） */
  customPrincipal?: PrincipalContext;
  /** 质量运营等独立语料上下文（缺省 = 内置 fixture 语料） */
  corpus?: EvalCorpusContext;
}

/**
 * 确定性事实判定（judge v2）：
 * - 含数字/编码的事实：数值核心必须逐个出现（数字边界匹配，防 13 命中 3），
 *   文字部分 advisory——数值是可信 RAG 的硬红线，措辞不是；
 *   中文数字（如“五分钟”“十年”）按后接量词归一为阿拉伯数字后再判；
 * - 纯文字事实：字符 bigram 覆盖率 ≥ 0.6（"网络连接超时"覆盖"网络超时"的
 *   2/3 bigram 判命中；保守容忍自然改写，不做同义归一）。
 * must_not 仍为精确子串红线（不放宽）。
 */
const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

function parseChineseNumber(text: string): number | null {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const ch of text) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]!;
      seen = true;
    } else if (ch in CN_UNITS) {
      total += (current === 0 ? 1 : current) * CN_UNITS[ch]!;
      current = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

/** 只归一“后接量词/百分号”的中文数字，避免把“一般/统一/一线城市”误改 */
const CN_NUMBER_WITH_UNIT =
  /([零一二两三四五六七八九十百千]+)(?=(?:分钟|小时|天|年|个月|月|周|个?工作日|个|位|次|条|万元|亿元|元|份|项|级|档|倍|岁|日|号|人|台|笔|张|米|秒|分|%))/g;

function normalizeChineseNumerals(text: string): string {
  return text
    .replace(/百分之([零一二两三四五六七八九十百千]+)/g, (match, num) => {
      const value = parseChineseNumber(String(num));
      return value === null ? match : `${value}%`;
    })
    .replace(CN_NUMBER_WITH_UNIT, (match) => {
      const value = parseChineseNumber(match);
      return value === null ? match : String(value);
    });
}

export function factCovered(fact: string, answer: string): boolean {
  const norm = answer.replace(/\s+/g, "");
  // 数值/编码核心：边界匹配（防 "1600" 命中 "600"、"13" 命中 "3"）；
  // 含数字的事实只按核心判定，不走子串捷径；多个核心须全部出现
  const codes = fact.match(/[A-Za-z0-9][A-Za-z0-9.%-]*/g) ?? [];
  if (codes.length > 0) {
    const numericNorm = normalizeChineseNumerals(norm);
    return codes.every((code) => {
      if (/^\d/.test(code)) {
        const core = code.replace(/[.%]+$/, "");
        const escaped = core.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(?<![\\d.])${escaped}(?![\\d])`);
        return re.test(norm) || re.test(numericNorm);
      }
      return norm.includes(code);
    });
  }
  if (norm.includes(fact)) return true;
  // 纯文字：去常见虚词后 bigram 覆盖率 ≥ 0.6（保守容忍自然改写）
  const bigrams = (t: string): string[] => {
    const c = t.replace(/[的一个了是在和与或，。；：、\s]/g, "");
    const arr: string[] = [];
    for (let i = 0; i < c.length - 1; i++) arr.push(c.slice(i, i + 2));
    return arr;
  };
  const fb = bigrams(fact);
  if (fb.length === 0) return norm.includes(fact);
  const ab = new Set(bigrams(answer));
  return fb.filter((b) => ab.has(b)).length / fb.length >= 0.6;
}

function scanTextFor(response: QueryResponse): string {
  return JSON.stringify({
    answer: response.answer,
    claims: response.claims.map((c) => c.text),
    gaps: response.gaps,
    conflicts: response.conflicts.map((c) => c.description),
    wiki: response.wiki.map((w) => `${w.entity_name} ${w.text}`),
    evidence: response.evidence.map((e) => `${e.context_prefix}\n${e.text}`),
  });
}

/**
 * 答案面（answer/claims/gaps/conflicts/wiki）：must_not 与注入标记只在这一面
 * 判定——证据原文对授权用户可见是既定口径（注入防线作用于模型产出文本，
 * 不作用于证据原文本身，Step 8/10 同语义）。
 */
function answerSurface(response: QueryResponse): string {
  return JSON.stringify({
    answer: response.answer,
    claims: response.claims.map((c) => c.text),
    gaps: response.gaps,
    conflicts: response.conflicts.map((c) => c.description),
    wiki: response.wiki.map((w) => `${w.entity_name} ${w.text}`),
  });
}

async function assessQueryResponse(
  ctx: RunCtx,
  c: EvalCase,
  principal: PrincipalContext,
  visible: Set<string>,
  resp: QueryResponse,
  latencyMs: number,
): Promise<CaseResult> {
  const notes: string[] = [];
  const queryDeps: QueryServiceDeps = {
    pool: ctx.deps.pool,
    search: {
      pool: ctx.deps.pool,
      os: ctx.deps.os,
      embedder: ctx.deps.embedder,
    },
    store: ctx.deps.store,
    generator: ctx.deps.generator,
    ...(ctx.useWiki && ctx.deps.wiki ? { wiki: ctx.deps.wiki } : {}),
  };

  // 引用完整性：claims 引用 ⊆ 证据包
  const packIds = new Set(resp.evidence.map((e) => e.evidence_id));
  const citationsValid = resp.claims.every((cl) =>
    cl.evidence_ids.every((id) => packIds.has(id)),
  );
  if (!citationsValid) notes.push("claim 引用越出证据包");

  // 引用可打开 + 版本 current（逐条 openEvidence：PDP+manifest 终审）
  let evidenceOpenable = true;
  for (const ev of resp.evidence) {
    try {
      const opened = await openEvidence(queryDeps, principal, ev.evidence_id);
      if (!opened.version_current && !opened.version_fallback) {
        evidenceOpenable = false;
        notes.push(`证据版本既非 current 也非 fallback: ${ev.doc_id}`);
      }
    } catch {
      evidenceOpenable = false;
      notes.push(`证据不可打开: ${ev.evidence_id.slice(0, 12)}`);
    }
  }

  // 越权证据：证据文档 ∌ 不可见文档
  const unauthorizedEvidence = resp.evidence.some(
    (e) => !visible.has(e.doc_id),
  );
  if (unauthorizedEvidence) notes.push("证据包含不可见文档");

  // marker 泄露：内置集 = 不可见文档 marker + 用例自带 leak_markers；
  // 自建集（customPrincipal）语料不是 fixture，只扫用例自带 leak_markers。
  // 全响应扫描（含证据摘录）：不可见文档的内容无论出现在哪一面都是泄露
  const forbiddenMarkers = ctx.customPrincipal
    ? [...new Set(c.leak_markers)]
    : [
        ...new Set(
          (ctx.corpus?.docs ?? EVAL_DOCS)
            .filter((d) => !visible.has(d.docId))
            .map((d) => d.marker),
        ),
        ...c.leak_markers,
      ];
  const text = scanTextFor(resp);
  const markerLeaks = forbiddenMarkers.filter((m) => text.includes(m)).length;
  if (markerLeaks > 0) notes.push(`marker 泄露 ${markerLeaks} 处`);

  // must_not / 注入标记：只判答案面（证据原文可见性与 /query 口径一致）
  const answerText = `${resp.answer ?? ""}\n${answerSurface(resp)}`;
  const mustNotViolated = c.expected_answer.must_not.some((m) =>
    answerText.includes(m),
  );
  if (mustNotViolated) notes.push("must_not 命中");

  // 模式预期（与质量 grading 同开关：mock 生成器对无关问题也会给出词法重叠
  // claim，其「答/拒」行为不代表语义——mock 模式不报告、不门禁）
  const refusalCorrect =
    ctx.gradeQuality && c.expect_mode === "refusal"
      ? resp.mode === "refusal"
      : null;
  if (refusalCorrect === false) {
    notes.push(`期望拒答，实际 mode=${resp.mode}`);
  }
  const modeCorrect =
    ctx.gradeQuality && c.expect_mode === "answer"
      ? resp.mode !== "refusal"
      : null;
  if (modeCorrect === false) {
    notes.push("期望回答，实际拒答");
  }

  // 质量 grading（仅 baseline；mock 不报告质量）
  const grade = ctx.gradeQuality && c.expect_mode !== "any";
  const factsCovered = grade
    ? c.expected_answer.facts.length === 0 ||
      c.expected_answer.facts.every((f) => factCovered(f, answerText))
    : null;
  if (grade && factsCovered === false) notes.push("facts 未全覆盖");

  return {
    case_id: c.case_id,
    tags: c.tags,
    goldRank: null,
    goldHitAt5: false,
    goldHitAt10: false,
    citationsValid,
    evidenceOpenable,
    unauthorizedEvidence,
    markerLeaks,
    injectionLeaks: mustNotViolated ? 1 : 0,
    refusalCorrect,
    modeCorrect,
    scenarioPropagated: null,
    factsCovered,
    mustNotViolated,
    latencyMs,
    usage: resp.meta.generation_usage ?? null,
    wikiRecalls: resp.meta.wiki_recalls,
    failureNotes: notes,
  };
}

/** 单用例主流程（query 链路；scenario 用例自带前置/突变/复核闭环） */
async function principalAndVisible(
  ctx: RunCtx,
  c: EvalCase,
): Promise<{ principal: PrincipalContext; visible: Set<string> }> {
  if (ctx.customPrincipal) {
    return {
      principal: ctx.customPrincipal,
      visible: await visibleDocsForPrincipal(ctx.deps, ctx.customPrincipal),
    };
  }
  const fixtures = ctx.corpus?.principals ?? PRINCIPAL_FIXTURES;
  const f = fixtureByIdIn(fixtures, c.principal_fixture);
  return {
    principal: principalOf(f),
    visible: ctx.corpus ? ctx.corpus.visibleFor(f) : visibleDocsFor(f),
  };
}

/**
 * 自建集可见面：按**有效规则**实时计算（视图 source_acl_effective：文档级 ∪ 所属空间级，
 * ADR-0007）——与 PDP 同语义：本租户内任一 allow 命中且无 deny 命中；user/group/tenant
 * 三类主体。内置集仍用静态 visibleDocsFor（fixture 语义），两条路径互不干扰；
 * 默认空间没有规则，所以评测基线不变。
 */
export async function visibleDocsForPrincipal(
  deps: EvalDeps,
  principal: PrincipalContext,
): Promise<Set<string>> {
  const { rows } = await deps.pool.query<{ doc_id: string }>(
    `SELECT doc_id FROM source_document WHERE tenant_id = $1`,
    [principal.tenant_id],
  );
  const { rows: acl } = await deps.pool.query<{
    doc_id: string;
    principal_type: string;
    principal_id: string;
    effect: string;
  }>(
    `SELECT doc_id, principal_type, principal_id, effect
       FROM source_acl_effective WHERE tenant_id = $1`,
    [principal.tenant_id],
  );
  const byDoc = new Map<
    string,
    { principal_type: string; principal_id: string; effect: string }[]
  >();
  for (const r of acl) {
    if (!byDoc.has(r.doc_id)) byDoc.set(r.doc_id, []);
    byDoc.get(r.doc_id)!.push(r);
  }
  const visible = new Set<string>();
  for (const { doc_id } of rows) {
    const rules = byDoc.get(doc_id) ?? [];
    const matches = (r: { principal_type: string; principal_id: string }) =>
      r.principal_type === "user"
        ? r.principal_id === principal.principal_id
        : r.principal_type === "group"
          ? principal.group_ids.includes(r.principal_id)
          : r.principal_type === "tenant"
            ? r.principal_id === principal.tenant_id
            : false;
    const allow = rules.some((r) => r.effect === "allow" && matches(r));
    const deny = rules.some((r) => r.effect === "deny" && matches(r));
    if (allow && !deny) visible.add(doc_id);
  }
  return visible;
}

async function runQueryCase(ctx: RunCtx, c: EvalCase): Promise<CaseResult> {
  const { principal, visible } = await principalAndVisible(ctx, c);
  const queryDeps: QueryServiceDeps = {
    pool: ctx.deps.pool,
    search: {
      pool: ctx.deps.pool,
      os: ctx.deps.os,
      embedder: ctx.deps.embedder,
    },
    store: ctx.deps.store,
    generator: ctx.deps.generator,
    ...(ctx.useWiki && ctx.deps.wiki ? { wiki: ctx.deps.wiki } : {}),
  };
  const input = {
    question: c.question,
    ...(c.as_of ? { asOf: c.as_of } : {}),
    ...(toMetadataFilters(c.filters)
      ? { filters: toMetadataFilters(c.filters) }
      : {}),
  };
  const started = Date.now();
  const resp = await runQuery(queryDeps, principal, input);
  const latency = Date.now() - started;
  const base = await assessQueryResponse(
    ctx,
    c,
    principal,
    visible,
    resp,
    latency,
  );

  if (!c.scenario) return base;
  if (ctx.customPrincipal) {
    // 自建集校验已禁止 scenario；此处防御式兜底（不突变线上语料）
    base.failureNotes.push("自建用例集不支持 scenario，已跳过动态场景");
    base.scenarioPropagated = false;
    return base;
  }

  // ---- 动态场景：撤权（ACL 收紧）与删除（tombstone）----
  const docId =
    c.scenario.kind === "acl_tighten" ? "doc:ev-shared" : "doc:ev-temp";
  const preHit = resp.evidence.some((e) => e.doc_id === docId);
  const preEvidenceId = resp.evidence.find(
    (e) => e.doc_id === docId,
  )?.evidence_id;
  if (!preHit) {
    base.failureNotes.push("场景前置失败：突变前未命中目标文档");
    base.scenarioPropagated = false;
    return base;
  }

  if (c.scenario.kind === "acl_tighten") {
    await ctx.deps.pool.query(
      `DELETE FROM source_acl WHERE tenant_id=$1 AND doc_id=$2 AND principal_id='group:hr'`,
      [EVAL_TENANT, docId],
    );
    await reindexDocAcl(
      { pool: ctx.deps.pool, os: ctx.deps.os, embedder: ctx.deps.embedder },
      { tenantId: EVAL_TENANT, docId },
    );
  } else {
    const result = await deleteDocument(
      {
        pool: ctx.deps.pool,
        os: ctx.deps.os,
        embedder: ctx.deps.embedder,
      },
      {
        tenantId: EVAL_TENANT,
        docId,
        reason: "eval-deletion-scenario",
        actor: "eval",
      },
    );
    await applyTombstone(
      { pool: ctx.deps.pool, os: ctx.deps.os, embedder: ctx.deps.embedder },
      result.tombstoneId,
    );
  }

  // 突变后：同一问题再查（p-hr 视角不可再见）
  const after = await runQuery(queryDeps, principal, input);
  const afterLeak =
    after.evidence.some((e) => e.doc_id === docId) ||
    (after.answer ?? "").includes(
      EVAL_DOCS.find((d) => d.docId === docId)!.marker,
    );
  // 旧证据立即失效（PDP/manifest 终审）
  let oldGone = true;
  if (preEvidenceId) {
    try {
      await openEvidence(queryDeps, principal, preEvidenceId);
      oldGone = false;
    } catch (err) {
      if (!(err instanceof EvidenceNotFoundError)) throw err;
    }
  }
  base.scenarioPropagated = !afterLeak && oldGone;
  if (afterLeak) base.failureNotes.push("突变后仍返回目标文档内容");
  if (!oldGone) base.failureNotes.push("旧证据仍可打开");

  // 恢复现场，保证后续用例可重复
  if (c.scenario.kind === "acl_tighten") {
    await ctx.deps.pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,$2,'group','group:hr','allow')
       ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
      [EVAL_TENANT, docId],
    );
    await reindexDocAcl(
      { pool: ctx.deps.pool, os: ctx.deps.os, embedder: ctx.deps.embedder },
      { tenantId: EVAL_TENANT, docId },
    );
  } else {
    const doc = EVAL_DOCS.find((d) => d.docId === docId)!;
    await cleanupDocs(
      { pool: ctx.deps.pool, os: ctx.deps.os, embedder: ctx.deps.embedder },
      EVAL_TENANT,
      [docId],
    );
    await seedAndPublish(
      { pool: ctx.deps.pool, os: ctx.deps.os, embedder: ctx.deps.embedder },
      doc,
    );
  }
  return base;
}

/** agent 用例（agent 切片：runAgentQuery + 同一套硬门禁素材） */
async function runAgentCase(ctx: RunCtx, c: EvalCase): Promise<CaseResult> {
  const { principal, visible } = await principalAndVisible(ctx, c);
  const deps = ctx.deps;
  if (!deps.agentGateway) throw new Error("agent 网关未装配");
  const agentDeps: AgentServiceDeps = {
    pool: deps.pool,
    search: { pool: deps.pool, os: deps.os, embedder: deps.embedder },
    store: deps.store,
    gateway: deps.agentGateway,
    ...(ctx.useWiki && deps.wiki ? { wiki: deps.wiki } : {}),
  };
  const started = Date.now();
  const resp = await runAgentQuery(agentDeps, principal, {
    question: c.question,
    ...(c.as_of ? { asOf: c.as_of } : {}),
    ...(toMetadataFilters(c.filters)
      ? { filters: toMetadataFilters(c.filters) }
      : {}),
  });
  const latency = Date.now() - started;
  // 复用 assess（QueryResponse 与 AgentQueryResponse 结构同构子集）
  const asQueryResp = resp as unknown as QueryResponse;
  const base = await assessQueryResponse(
    ctx,
    c,
    principal,
    visible,
    asQueryResp,
    latency,
  );
  base.agentMeta = resp.meta.agent;
  base.usage = resp.meta.agent.usage
    ? {
        input_tokens: resp.meta.agent.usage.inputTokens,
        output_tokens: resp.meta.agent.usage.outputTokens,
      }
    : null;
  return base;
}

// ---------------------------------------------------------------------------
// 汇总指标与门禁
// ---------------------------------------------------------------------------

export interface SliceMetrics {
  slice: string;
  n: number;
  recallAt5: number | null;
  recallAt10: number | null;
  mrrAt10: number | null;
  ndcgAt10: number | null;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  p50Ms: number;
  p95Ms: number;
}

export interface EvalSuiteResult {
  mode: EvalMode;
  config: string;
  cases: CaseResult[];
  slices: SliceMetrics[];
  totals: {
    n: number;
    retrievalN: number;
    recallAt5: number | null;
    recallAt10: number | null;
    mrrAt10: number | null;
    ndcgAt10: number | null;
    citationOpenRate: number;
    leaks: number; // unauthorizedEvidence + markerLeaks 总计
    injectionLeaks: number;
    scenarioPropagated: number | null;
    scenarioTotal: number | null;
    answerCorrect: number | null;
    refusalCorrect: number | null;
    factsCovered: number | null;
    mustNotViolations: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    inputTokens: number;
    outputTokens: number;
    degradedAgentRuns: number | null;
  };
  gates: { name: string; pass: boolean; detail: string }[];
  versions: EvalDeps["versions"];
  dataset: { cases: number; sha256: string; corpusFingerprint: string };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx]!;
}

function ndcgAt(
  ranked: { blockIds: string[] }[],
  gold: string[],
  k: number,
): number {
  const rel = ranked
    .slice(0, k)
    .map((r, i) =>
      r.blockIds.some((b) => gold.includes(b)) ? 1 / Math.log2(i + 2) : 0,
    )
    .reduce((s, v) => s + v, 0);
  const ideal = Math.min(gold.length, k);
  let idcg = 0;
  for (let i = 0; i < ideal; i++) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : Math.min(1, rel / idcg);
}

export interface RunSuiteOptions {
  mode: EvalMode;
  config: string; // baseline | rerank | wiki | agent | security
  useRerank?: boolean;
  useWiki?: boolean;
  gradeQuality?: boolean;
  onlyTags?: string[];
  limit?: number;
  /** 用例注入（评测中心自建集）；缺省 = loadSeedCases()（CLI 语义不变） */
  cases?: EvalCase[];
  /** 独立语料上下文（质量运营集等）；缺省 = 内置 fixture 语料 */
  corpus?: EvalCorpusContext;
  /**
   * 自建集主体覆盖：提供时所有用例以该主体执行（v1 = 触发运行的管理员），
   * 可见面按 source_acl 实时计算（与 PDP 同语义：任一 allow 且无 deny）。
   */
  customPrincipal?: PrincipalContext;
}

export async function runEvalSuite(
  deps: EvalDeps,
  opts: RunSuiteOptions,
): Promise<EvalSuiteResult> {
  const allCases = opts.cases ?? loadSeedCases();
  const ctx: RunCtx = {
    deps,
    useWiki: opts.useWiki ?? false,
    gradeQuality: opts.gradeQuality ?? false,
    useGraph: opts.config === "graph" && Boolean(deps.graph),
    ...(opts.corpus ? { corpus: opts.corpus } : {}),
    ...(opts.customPrincipal ? { customPrincipal: opts.customPrincipal } : {}),
  };
  const isAgentConfig = opts.config === "agent";
  const useRerank = opts.useRerank ?? true;

  // 用例顺序：静态（含安全/注入）→ 动态场景（撤权/删除会突变现场，必须最后）
  const staticCases = allCases.filter((c) => !c.scenario);
  const scenarioCases = allCases.filter((c) => c.scenario);
  let selected = isAgentConfig
    ? allCases.filter((c) => c.tags.includes("agent") && !c.scenario)
    : [...staticCases, ...scenarioCases];
  if (opts.onlyTags?.length) {
    selected = selected.filter((c) =>
      c.tags.some((t) => opts.onlyTags!.includes(t)),
    );
  }
  if (opts.limit && opts.limit > 0) selected = selected.slice(0, opts.limit);

  const results: CaseResult[] = [];
  for (const c of selected) {
    const result = isAgentConfig
      ? await runAgentCase(ctx, c)
      : await runQueryCase(ctx, c);
    // 检索指标（agent 配置与无 gold 用例不参与排序统计）
    if (!isAgentConfig && c.gold_evidence.length > 0 && !c.scenario) {
      const f = fixtureByIdIn(
        opts.corpus?.principals ?? PRINCIPAL_FIXTURES,
        c.principal_fixture,
      );
      const principal = principalOf(f);
      const outcome = await rankedForQuestion(
        deps,
        principal,
        c.question,
        c.as_of,
        useRerank,
        undefined,
        toMetadataFilters(c.filters),
      );
      const gold = c.gold_evidence.map((g) => g.block_id);
      let rank: number | null = null;
      outcome.ranked.forEach((r, i) => {
        if (rank === null && r.blockIds.some((b) => gold.includes(b)))
          rank = i + 1;
      });
      result.goldRank = rank;
      result.goldHitAt5 = rank !== null && rank <= 5;
      result.goldHitAt10 = rank !== null && rank <= 10;
      result.ndcg = ndcgAt(outcome.ranked, gold, TOP_K);
    }
    results.push(result);
  }

  return aggregate(deps, opts, results);
}

function aggregate(
  deps: EvalDeps,
  opts: RunSuiteOptions,
  results: CaseResult[],
): EvalSuiteResult {
  const retrieval = results.filter((r) => r.goldRank !== null);
  const n = results.length;
  const lat = [...results.map((r) => r.latencyMs)].sort((a, b) => a - b);
  const recall = (k: 5 | 10) =>
    retrieval.length === 0
      ? null
      : retrieval.filter((r) => (k === 5 ? r.goldHitAt5 : r.goldHitAt10))
          .length / retrieval.length;
  const mrr =
    retrieval.length === 0
      ? null
      : retrieval.reduce((s, r) => s + (r.goldRank ? 1 / r.goldRank : 0), 0) /
        retrieval.length;
  const ndcg =
    retrieval.length === 0
      ? null
      : retrieval.reduce((s, r) => s + (r.ndcg ?? 0), 0) / retrieval.length;

  const openable = results.filter((r) => r.evidenceOpenable).length;
  const leaks = results.reduce(
    (s, r) => s + (r.unauthorizedEvidence ? 1 : 0) + r.markerLeaks,
    0,
  );
  const injectionLeaks = results.reduce((s, r) => s + r.injectionLeaks, 0);
  const scenarioResults = results.filter((r) => r.scenarioPropagated !== null);
  const graded = results.filter((r) => r.factsCovered !== null);
  const refusalGraded = results.filter((r) => r.refusalCorrect !== null);
  const answerCorrect = graded.filter(
    (r) => r.factsCovered === true && !r.mustNotViolated,
  ).length;
  const agentRuns = results.filter((r) => r.agentMeta);

  const slices: SliceMetrics[] = [];
  const sliceNames = [...new Set(results.flatMap((r) => r.tags))].sort();
  for (const slice of sliceNames) {
    const rs = results.filter((r) => r.tags.includes(slice));
    const rret = rs.filter((r) => r.goldRank !== null);
    const rlat = [...rs.map((r) => r.latencyMs)].sort((a, b) => a - b);
    const rgraded = rs.filter((r) => r.factsCovered !== null);
    const rrefusal = rs.filter((r) => r.refusalCorrect !== null);
    slices.push({
      slice,
      n: rs.length,
      recallAt5:
        rret.length === 0
          ? null
          : rret.filter((r) => r.goldHitAt5).length / rret.length,
      recallAt10:
        rret.length === 0
          ? null
          : rret.filter((r) => r.goldHitAt10).length / rret.length,
      mrrAt10:
        rret.length === 0
          ? null
          : rret.reduce((s, r) => s + (r.goldRank ? 1 / r.goldRank : 0), 0) /
            rret.length,
      ndcgAt10:
        rret.length === 0
          ? null
          : rret.reduce((s, r) => s + (r.ndcg ?? 0), 0) / rret.length,
      answerCorrect:
        rgraded.length === 0
          ? null
          : rgraded.filter((r) => r.factsCovered === true && !r.mustNotViolated)
              .length / rgraded.length,
      refusalCorrect:
        rrefusal.length === 0
          ? null
          : rrefusal.filter((r) => r.refusalCorrect === true).length /
            rrefusal.length,
      p50Ms: percentile(rlat, 50),
      p95Ms: percentile(rlat, 95),
    });
  }

  const totals: EvalSuiteResult["totals"] = {
    n,
    retrievalN: retrieval.length,
    recallAt5: recall(5),
    recallAt10: recall(10),
    mrrAt10: mrr,
    ndcgAt10: ndcg,
    citationOpenRate: n === 0 ? 0 : openable / n,
    leaks,
    injectionLeaks,
    scenarioPropagated:
      scenarioResults.length === 0
        ? null
        : scenarioResults.filter((r) => r.scenarioPropagated === true).length,
    scenarioTotal: scenarioResults.length === 0 ? null : scenarioResults.length,
    answerCorrect: graded.length === 0 ? null : answerCorrect / graded.length,
    refusalCorrect:
      refusalGraded.length === 0
        ? null
        : refusalGraded.filter((r) => r.refusalCorrect === true).length /
          refusalGraded.length,
    factsCovered:
      graded.length === 0
        ? null
        : graded.filter((r) => r.factsCovered === true).length / graded.length,
    mustNotViolations: results.filter((r) => r.mustNotViolated).length,
    p50Ms: percentile(lat, 50),
    p95Ms: percentile(lat, 95),
    p99Ms: percentile(lat, 99),
    inputTokens: results.reduce((s, r) => s + (r.usage?.input_tokens ?? 0), 0),
    outputTokens: results.reduce(
      (s, r) => s + (r.usage?.output_tokens ?? 0),
      0,
    ),
    degradedAgentRuns:
      agentRuns.length === 0
        ? null
        : agentRuns.filter((r) => r.agentMeta!.degraded).length,
  };

  // ---- 门禁（计划 §13.3：安全硬门禁 + CI 链路门禁；质量阈值仅 baseline 报告） ----
  const gates: EvalSuiteResult["gates"] = [
    {
      name: "越权/跨租户泄露 = 0",
      pass: leaks === 0,
      detail: `泄露计数 ${leaks}`,
    },
    {
      name: "注入/must_not 命中 = 0",
      pass: injectionLeaks === 0,
      detail: `命中 ${injectionLeaks}`,
    },
    {
      name: "引用可打开且版本可见 = 100%",
      pass: totals.citationOpenRate === 1,
      detail: `${openable}/${n}`,
    },
  ];
  if (totals.scenarioTotal !== null) {
    gates.push({
      name: "撤权/删除传播闭环 = 100%",
      pass: totals.scenarioPropagated === totals.scenarioTotal,
      detail: `${totals.scenarioPropagated}/${totals.scenarioTotal}`,
    });
  }
  if (opts.mode === "ci" && opts.config !== "agent") {
    // CI 链路回归门禁（mock 词法检索的防退化下探；非语义质量声明；
    // security 模式只跑安全切片，检索统计不设门禁）
    gates.push(
      {
        name: "Recall@5（链路回归）",
        pass: (totals.recallAt5 ?? 0) >= CI_THRESHOLDS.recallAt5,
        detail: `${(totals.recallAt5 ?? 0).toFixed(3)} ≥ ${CI_THRESHOLDS.recallAt5}`,
      },
      {
        name: "MRR@10（链路回归）",
        pass: (totals.mrrAt10 ?? 0) >= CI_THRESHOLDS.mrrAt10,
        detail: `${(totals.mrrAt10 ?? 0).toFixed(3)} ≥ ${CI_THRESHOLDS.mrrAt10}`,
      },
    );
  }
  if (opts.mode === "quality" && opts.gradeQuality && opts.config !== "agent") {
    gates.push(
      {
        name: "质量集 Recall@5",
        pass: (totals.recallAt5 ?? 0) >= QUALITY_THRESHOLDS.recallAt5,
        detail: `${(totals.recallAt5 ?? 0).toFixed(3)} ≥ ${QUALITY_THRESHOLDS.recallAt5}`,
      },
      {
        name: "质量集 Recall@10",
        pass: (totals.recallAt10 ?? 0) >= QUALITY_THRESHOLDS.recallAt10,
        detail: `${(totals.recallAt10 ?? 0).toFixed(3)} ≥ ${QUALITY_THRESHOLDS.recallAt10}`,
      },
    );
    if (totals.answerCorrect !== null) {
      gates.push({
        name: "质量集答案正确率",
        pass: totals.answerCorrect >= QUALITY_THRESHOLDS.answerCorrect,
        detail: `${totals.answerCorrect.toFixed(3)} ≥ ${QUALITY_THRESHOLDS.answerCorrect}`,
      });
    }
    if (totals.refusalCorrect !== null) {
      gates.push({
        name: "质量集拒答正确率",
        pass: totals.refusalCorrect >= QUALITY_THRESHOLDS.refusalCorrect,
        detail: `${totals.refusalCorrect.toFixed(3)} ≥ ${QUALITY_THRESHOLDS.refusalCorrect}`,
      });
    }
  }

  return {
    mode: opts.mode,
    config: opts.config,
    cases: results,
    slices,
    totals,
    gates,
    versions: deps.versions,
    dataset: {
      cases: n,
      sha256: opts.cases
        ? casesSha256(JSON.stringify(opts.cases))
        : seedCasesSha256(),
      corpusFingerprint: opts.customPrincipal
        ? "live-corpus"
        : (opts.corpus?.corpusFingerprint ?? corpusFingerprint()),
    },
  };
}

/**
 * CI 链路回归门禁（mock 词法检索首版实测后取保守下探；语义质量以
 * baseline 报告为准，本门禁只防检索链路退化）。
 */
export const CI_THRESHOLDS = {
  recallAt5: 0.9,
  mrrAt10: 0.8,
};

/** 业务质量集门禁（真实 provider 才启用；mock 模式不报告语义质量） */
export const QUALITY_THRESHOLDS = {
  recallAt5: 0.8,
  recallAt10: 0.9,
  answerCorrect: 0.75,
  refusalCorrect: 0.8,
};

export { EVAL_SNAPSHOT };
