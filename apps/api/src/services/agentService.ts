/**
 * Agent 编排服务（设计 §9 有界 Agentic RAG + §10 自研 Harness）。
 * 与 /query 的关系：同一套五道授权（检索预过滤→manifest 终审→PDP→
 * 证据获取授权→输出前校验），只是「检索步数」从 1 步变为预算内的多步。
 * 硬保证（Step 10 验收）：
 * - principal 由运行时注入（工具 schema 严格 + 身份字段黑名单 + 执行器注入），
 *   模型无法指定他人身份；
 * - 工具默认只读（ToolRegistry 类型层禁写），未知/越权工具结构化拒绝并审计；
 * - 预算执行前预占，单轮工具提议上限，循环/无新增证据停止，耗尽降级
 *   （确定性抽取式部分答案，不先超额再抛错）；
 * - 终局答案只由「通过校验的 claims」渲染：evidence_id 必须在本次账本、
 *   注入防线命中即删、数值/编号必须被证据覆盖（复用 verifyClaimSupport）；
 * - 日志/审计/账本不含问题、证据、答案原文（硬规则 8）。
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrincipalContext, PgPolicyStore } from "@kb/policy";
import { assertEgressAllowed, decide } from "@kb/policy";
import {
  Budget,
  EvidenceLedger,
  ProtocolTranscript,
  ToolRegistry,
  runAgentLoop,
  z,
  strictObject,
  summarizeRun,
  ChatCompletionsAdapter,
  ResponsesAdapter,
  profileFromConfig,
  type AgentStage,
  type BudgetSpec,
  type ModelGateway,
  type ToolExecutionResult,
  type ToolPolicy,
} from "@kb/agent-harness";
import {
  buildEvidencePack,
  getManifest,
  hybridSearch,
  physicalIndexName,
  searchWikiClaims,
  verifyClaimSupport,
  type EvidenceItem,
  type HybridSearchDeps,
  type RecallCandidate,
} from "@kb/retrieval";
import { gateWikiClaims, type WikiServiceDeps } from "./wikiService.js";
import {
  gateByDomain,
  gateByManifest,
  gateByPdp,
  hashAnswer,
  type QueryServiceDeps,
  type WikiContextItem,
} from "./queryService.js";
import { DeterministicMockGenerator, parseDraft } from "./generationService.js";
import { hasInjection } from "../lib/injectionGuard.js";
import { writeSecurityAudit } from "./securityAudit.js";
import type { Tracer } from "@kb/telemetry";
import { metrics as tm } from "@kb/telemetry";
import { DeterministicAgentProvider } from "./agentProvider.js";

// ---------------------------------------------------------------------------
// 依赖与配置
// ---------------------------------------------------------------------------

/** 只读业务 API 白名单（设计 §9.5 query_business_api：工具白名单 + 只读账户）。
 *  H2 加固：paramTemplates 声明每端点允许的查询参数（键 → 值 regex 源）；
 *  未配置模板的端点不接受任何 params（fail closed，防止模型把证据片段
 *  编码进任意查询串外带）。 */
export interface BusinessApiEndpoint {
  name: string;
  url: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** 参数模板白名单：键名 → 值格式（regex 源串；如 "^\\d{1,10}$"） */
  paramTemplates?: Record<string, string>;
}

export interface AgentServiceDeps {
  pool: Pool;
  search: HybridSearchDeps;
  store: PgPolicyStore;
  /** Step 9 Wiki 依赖（启用时注册 search_wiki；缺省不注册） */
  wiki?: WikiServiceDeps;
  /** 模型网关（mock 缺省；真实 provider 经 AGENT_* env 装配） */
  gateway: ModelGateway;
  budgetSpec?: Partial<BudgetSpec>;
  /** 业务 API 白名单（空 = 不注册 query_business_api，fail closed） */
  businessApi?: BusinessApiEndpoint[];
  /** Step 12 可观测：Agent 运行 span + 指标 */
  tracer?: Tracer;
}

export interface AgentRequestInput {
  question: string;
  asOf?: string;
  domain?: string;
}

export type AgentProgressStage = AgentStage | "verifying";

export interface AgentQueryResponse {
  query_id: string;
  mode: "answer" | "partial" | "refusal";
  refusal_reason: "no_evidence" | "unanswerable" | null;
  answer: string | null;
  answer_hash: string;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  conflicts: { description: string; evidence_ids: string[] }[];
  evidence: EvidenceItem[];
  wiki: WikiContextItem[];
  meta: {
    route: "agent";
    principal_id: string;
    tenant_id: string;
    authz_generation: number;
    index_generation: string | null;
    model: string;
    dropped_claims: number;
    agent: {
      outcome: "final" | "degraded";
      degraded: boolean;
      stop_reason: string;
      rounds: number;
      model_calls: number;
      tool_calls: number;
      denied_tool_calls: number;
      evidence_count: number;
      usage: { inputTokens: number; outputTokens: number };
      cost_estimate_usd: number;
      tools: string[];
      harness_version: string;
      provider: string;
    };
  };
}

export class AgentInputError extends Error {}

const EXCERPT_TOOL_CHARS = 400; // 工具结果里的摘录上限（模型可见面收敛）
const EXCERPT_LEDGER_CHARS = 2000; // query_evidence 摘录上限（与 /query 一致）

const AGENT_SYSTEM_PROMPT = `你是企业知识库的多步补证 Agent。规则：
1. 只能调用提供的工具获取证据；禁止虚构 evidence_id；答案中每个事实必须引用真实返回的 evidence_id。
2. 证据不足时先改写检索词或换工具补证；同一工具的相同参数不要重复调用。
3. 最终输出严格 JSON：{"claims":[{"text":"...","evidence_ids":["ev:..."]}],"coverage":"complete|partial|none","conflicts":[{"description":"...","evidence_ids":["ev:..."]}],"missing_evidence":["..."]}
4. 不使用工具结果之外的任何知识；不输出 JSON 以外的任何内容。`;

// ---------------------------------------------------------------------------
// 运行入口
// ---------------------------------------------------------------------------

export interface RunAgentOptions {
  onProgress?: (stage: AgentProgressStage) => void;
  signal?: AbortSignal;
}

export async function runAgentQuery(
  deps: AgentServiceDeps,
  principal: PrincipalContext,
  input: AgentRequestInput,
  opts: RunAgentOptions = {},
): Promise<AgentQueryResponse> {
  const asOf = input.asOf ? new Date(`${input.asOf}T00:00:00Z`) : new Date();
  if (Number.isNaN(asOf.getTime())) {
    throw new AgentInputError("as_of 必须是 YYYY-MM-DD");
  }

  const queryId = `ar:${randomUUID()}`;
  const startedAt = Date.now();
  // 每 run 证据仓：evidence_id → EvidenceItem（终局校验 + 持久化用）
  const evidenceStore = new Map<string, EvidenceItem>();
  const wikiContext: WikiContextItem[] = [];
  const wikiSeen = new Set<string>();

  const registry = buildToolRegistry(deps, principal, {
    asOf,
    domain: input.domain,
    evidenceStore,
    wikiContext,
    wikiSeen,
  });
  const budgetSpec = {
    maxModelCalls: 8,
    maxToolCalls: 12,
    maxRounds: 4,
    maxToolCallsPerRound: 3,
    maxInputTokens: 60_000,
    maxOutputTokens: 8_000,
    maxCostUsd: 0.5,
    rates: { inputPer1k: 0.005, outputPer1k: 0.015 },
    deadlineMs: 90_000,
    finalReserveModelCalls: 1,
    ...deps.budgetSpec,
  };
  // 思考模型 per-call 输出上限（AGENT_MAX_OUTPUT_TOKENS）可能超过总输出预算缺省
  // （思考 token 计入 completion）——总预算按 perCall×(轮次+终局预留) 联动抬高，
  // 否则首次预占即 token_limit（Agent 完全无法启动）
  const perCallTokens = Math.min(
    deps.gateway.profile.limits.maxOutputTokens,
    8192,
  );
  budgetSpec.maxOutputTokens = Math.max(
    budgetSpec.maxOutputTokens,
    perCallTokens * (budgetSpec.maxRounds + budgetSpec.finalReserveModelCalls),
  );
  const budget = new Budget(budgetSpec);
  const ledger = new EvidenceLedger(queryId);
  const transcript = new ProtocolTranscript(
    AGENT_SYSTEM_PROMPT,
    `问题：${input.question}`,
  );

  const loop = await runAgentLoop({
    gateway: deps.gateway,
    registry,
    // H2 加固：默认 deny——internal-pdp 工具信任其内部逐资源裁决，
    // loop-policy 工具（query_business_api）按端点白名单+参数模板真实裁决
    policy: buildLoopPolicy(deps),
    budget,
    ledger,
    transcript,
    principal: {
      tenant_id: principal.tenant_id,
      principal_id: principal.principal_id,
      group_ids: principal.group_ids,
      roles: principal.roles,
    },
    signal: opts.signal,
    onProgress: opts.onProgress,
  });

  // 工具出口授权审计（越权/拒绝/执行均落 security_audit_log；无内容）
  for (const call of loop.ledger.tool_calls) {
    await writeSecurityAudit(deps.pool, {
      tenant_id: principal.tenant_id,
      principal_id: principal.principal_id,
      action:
        call.status === "denied" ? "agent.tool.denied" : "agent.tool.executed",
      resource_type: "agent_tool",
      resource_id: call.tool,
      decision: call.status === "denied" ? "deny" : "allow",
      reason: call.reason ?? null,
    });
  }

  // ---- 终局验证（第 5 道）：只由通过校验的 claims 渲染答案 ----
  opts.onProgress?.("verifying");
  const evidence = [...evidenceStore.values()];
  const draft = await buildFinalDraft(
    deps,
    loop.finalContent,
    input.question,
    evidence,
  );
  const { claims, gaps, dropped } = verifyClaims(draft.claims, evidence);

  const conflicts: AgentQueryResponse["conflicts"] = [];
  const byId = new Map(evidence.map((e) => [e.evidence_id, e]));
  for (const c of draft.conflicts) {
    if (hasInjection(c.description)) continue;
    if (
      c.evidence_ids.length > 0 &&
      c.evidence_ids.every((id) => byId.has(id))
    ) {
      conflicts.push(c);
    }
  }

  const degraded = loop.outcome === "degraded";
  const mode: AgentQueryResponse["mode"] =
    claims.length === 0
      ? "refusal"
      : dropped > 0 || draft.coverage === "partial"
        ? "partial"
        : "answer";
  const answer =
    claims.length === 0
      ? null
      : [
          ...claims.map((c) => c.text),
          ...(mode === "partial"
            ? ["（以上为部分回答，存在缺口，见 gaps。）"]
            : []),
          ...(degraded
            ? ["（Agent 预算受限降级收尾，答案基于已获取证据。）"]
            : []),
        ].join("\n");
  if (claims.length === 0) {
    gaps.push("证据未能支撑任何可验证结论，拒答。");
  }

  const summary = summarizeRun(loop, deps.gateway.profile, registry.names());
  const resp: AgentQueryResponse = {
    query_id: queryId,
    mode,
    refusal_reason:
      mode === "refusal"
        ? evidence.length === 0
          ? "no_evidence"
          : "unanswerable"
        : null,
    answer,
    answer_hash: hashAnswer(answer),
    claims,
    gaps,
    conflicts,
    evidence,
    wiki: wikiContext,
    meta: {
      route: "agent",
      principal_id: principal.principal_id,
      tenant_id: principal.tenant_id,
      authz_generation: principal.authz_generation,
      index_generation: null,
      model: deps.gateway.profile.model,
      dropped_claims: dropped,
      agent: {
        outcome: loop.outcome,
        degraded,
        stop_reason: String(loop.stopReason),
        rounds: summary.rounds,
        model_calls: summary.model_calls,
        tool_calls: summary.tool_calls,
        denied_tool_calls: summary.denied_tool_calls,
        evidence_count: summary.evidence_count,
        usage: summary.usage,
        cost_estimate_usd: summary.cost_estimate_usd,
        tools: summary.tools,
        harness_version: summary.harness_version,
        provider: summary.provider,
      },
    },
  };
  await persistAgentRun(deps, principal, resp);
  // Step 12 指标：Agent 查询延迟/模式/降级/预算轨迹（无内容）
  const agentMeta = resp.meta.agent;
  tm.queryDuration.observe({ route: "agent" }, (Date.now() - startedAt) / 1000);
  tm.queryRequests.inc({ route: "agent", mode: resp.mode });
  if (agentMeta.degraded) tm.degraded.inc({ kind: "agent" });
  tm.agentCost.inc({}, agentMeta.cost_estimate_usd);
  tm.generationTokens.inc(
    { direction: "input", model: agentMeta.provider },
    agentMeta.usage.inputTokens,
  );
  tm.generationTokens.inc(
    { direction: "output", model: agentMeta.provider },
    agentMeta.usage.outputTokens,
  );
  if (deps.tracer) {
    await deps.tracer.withSpan(
      "agent.run",
      {
        outcome: agentMeta.outcome,
        stop_reason: agentMeta.stop_reason,
        rounds: agentMeta.rounds,
        model_calls: agentMeta.model_calls,
        tool_calls: agentMeta.tool_calls,
        denied_tool_calls: agentMeta.denied_tool_calls,
        evidence_count: agentMeta.evidence_count,
        mode: resp.mode,
        total_ms: Date.now() - startedAt,
      },
      async () => undefined,
    );
  }
  return resp;
}

// ---------------------------------------------------------------------------
// 终局草稿与校验（与 queryService 第 5 道同构）
// ---------------------------------------------------------------------------

/** 终局草稿来源：模型 JSON 输出；降级/解析失败 → 确定性抽取式（无模型） */
async function buildFinalDraft(
  deps: AgentServiceDeps,
  finalContent: string | null,
  question: string,
  evidence: EvidenceItem[],
): Promise<ReturnType<typeof parseDraft>> {
  if (finalContent) {
    try {
      return parseDraft(finalContent, deps.gateway.profile.model);
    } catch {
      // 模型终局不是合法 JSON → 确定性降级（不拼凑未验证内容）
    }
  }
  return new DeterministicMockGenerator().generate({
    question,
    evidences: evidence.map((e) => ({
      evidence_id: e.evidence_id,
      text: e.text,
      context_prefix: e.context_prefix,
      doc_title: e.doc_title,
      section_path: e.section_path,
    })),
  });
}

/** 第 5 道：账本内引用 + 注入防线 + 数值/编号覆盖（返回存活 claims + 缺口） */
function verifyClaims(
  rawClaims: { text: string; evidence_ids: string[] }[],
  evidence: EvidenceItem[],
): {
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  dropped: number;
} {
  const byId = new Map(evidence.map((e) => [e.evidence_id, e]));
  const claims: { text: string; evidence_ids: string[] }[] = [];
  const gaps: string[] = [];
  let dropped = 0;
  for (const claim of rawClaims) {
    const cited = claim.evidence_ids
      .map((id) => byId.get(id))
      .filter((e): e is EvidenceItem => Boolean(e));
    if (cited.length === 0) {
      dropped += 1;
      gaps.push("claim 引用的证据不在本次证据账本内，已删除。");
      continue;
    }
    if (hasInjection(claim.text)) {
      dropped += 1;
      gaps.push("claim 命中疑似提示注入模式，已删除。");
      continue;
    }
    const violations = verifyClaimSupport(
      claim.text,
      cited.map((e) => `${e.context_prefix}\n${e.text}`),
    );
    if (violations.length > 0) {
      dropped += 1;
      gaps.push(
        `claim 含证据未覆盖的${violations[0]!.kind === "number" ? "数值" : "编号"}，已删除。`,
      );
      continue;
    }
    claims.push({
      text: claim.text,
      evidence_ids: cited.map((e) => e.evidence_id),
    });
  }
  return { claims, gaps, dropped };
}

// ---------------------------------------------------------------------------
// 工具注册表（全部只读；principal 运行时注入）
// ---------------------------------------------------------------------------

interface RunContext {
  asOf: Date;
  domain?: string;
  evidenceStore: Map<string, EvidenceItem>;
  wikiContext: WikiContextItem[];
  wikiSeen: Set<string>;
}

function buildToolRegistry(
  deps: AgentServiceDeps,
  principal: PrincipalContext,
  ctx: RunContext,
): ToolRegistry {
  const registry = new ToolRegistry();

  // ---- search_raw：BM25+向量混合检索原文（第 2 道预过滤在 hybridSearch 内；
  // 第 3 道 manifest+PDP 在此再过；输出只回摘录，全文留在服务端证据仓）----
  registry.register({
    name: "search_raw",
    description:
      "在企业知识库原文中混合检索（BM25+向量）。返回证据条目（evidence_id+摘录）。principal 由系统注入，不可指定。",
    inputSchema: strictObject({
      query: z.string().min(2).max(200),
      limit: z.number().int().min(1).max(10).optional(),
    }),
    readOnly: true,
    authz: "internal-pdp", // hybridSearch 预过滤 + manifest/PDP/domain 三道门（execute 内）
    async execute(args): Promise<ToolExecutionResult> {
      const search = await hybridSearch(deps.search, {
        question: args.query,
        principal: {
          principal_id: principal.principal_id,
          group_ids: principal.group_ids,
          tenant_id: principal.tenant_id,
        },
        asOf: ctx.asOf,
      });
      if (!search.generationId) {
        return { ok: true, result: { results: [], note: "索引不可用" } };
      }
      let candidates: RecallCandidate[] = [...search.candidates];
      candidates = await gateByManifest(
        deps.pool,
        principal.tenant_id,
        candidates,
      );
      candidates = await gateByPdp(
        { store: deps.store } as unknown as QueryServiceDeps,
        principal,
        candidates,
      );
      if (ctx.domain) {
        candidates = await gateByDomain(
          deps.pool,
          principal.tenant_id,
          candidates,
          ctx.domain,
        );
      }
      candidates.sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0));
      const top = candidates.slice(0, args.limit ?? 5);
      if (top.length === 0) {
        return { ok: true, result: { results: [] } };
      }
      const pack = await buildEvidencePack(
        deps.search.os,
        physicalIndexName(search.generationId),
        principal.tenant_id,
        top,
        top.map((c) => c.rrfScore),
      );
      const evidence: ToolExecutionResult["evidence"] = [];
      const results: {
        evidence_id: string;
        doc_title: string;
        section_path: string;
        page: number | null;
        excerpt: string;
      }[] = [];
      for (const item of pack.items) {
        evidenceStoreAdd(ctx.evidenceStore, item);
        evidence.push({
          evidence_id: item.evidence_id,
          source: "search_raw",
          doc_id: item.doc_id,
          version_id: item.version_id,
        });
        results.push({
          evidence_id: item.evidence_id,
          doc_title: item.doc_title,
          section_path: item.section_path,
          page: item.page,
          excerpt: item.text.slice(0, EXCERPT_TOOL_CHARS),
        });
      }
      return { ok: true, result: { results }, evidence };
    },
  });

  // ---- search_wiki：检索已发布 claim（导航信号；claim 级 ACL 由精确门保证；
  // Wiki 不单独支撑事实引用——claim 文本不进证据账本）----
  const wikiDeps = deps.wiki;
  if (wikiDeps) {
    registry.register(
      {
        name: "search_wiki",
        description:
          "检索 LLM Wiki 已发布 claim（经 claim 级权限投影）。仅作导航与线索，不能作为事实引用依据。",
        inputSchema: strictObject({
          query: z.string().min(2).max(200),
          limit: z.number().int().min(1).max(5).optional(),
        }),
        readOnly: true,
        authz: "internal-pdp", // claim 级 ACL 由 gateWikiClaims 精确门保证（execute 内）
        async execute(args): Promise<ToolExecutionResult> {
          const hits = await searchWikiClaims(deps.search.os, {
            question: args.query,
            principal: {
              principal_id: principal.principal_id,
              group_ids: principal.group_ids,
              tenant_id: principal.tenant_id,
            },
            asOf: ctx.asOf,
            k: args.limit ?? 5,
          });
          if (hits.length === 0) return { ok: true, result: { claims: [] } };
          const gated = await gateWikiClaims(wikiDeps, principal, hits);
          const claims = gated.slice(0, args.limit ?? 5);
          for (const g of claims) {
            if (ctx.wikiSeen.has(g.claim_id)) continue;
            ctx.wikiSeen.add(g.claim_id);
            ctx.wikiContext.push({
              claim_id: g.claim_id,
              page_id: g.page_id,
              entity_name: g.entity_name,
              page_title: g.page_title,
              text: g.text,
              sources: g.required.map((r) => ({
                doc_id: r.doc_id,
                version_id: r.version_id,
              })),
            });
          }
          return {
            ok: true,
            result: {
              claims: claims.map((g) => ({
                claim_id: g.claim_id,
                entity_name: g.entity_name,
                page_title: g.page_title,
                text: g.text,
                sources: g.required.map((r) => r.doc_id),
              })),
              note: "Wiki claim 仅作导航线索；事实引用必须使用 search_raw 返回的 evidence_id。",
            },
          };
        },
      },
      // Wiki 未启用（off 模式）时等价不存在
      { visibility: () => true },
    );
  }

  // ---- fetch_evidence：取回本 run 已检索证据的完整摘录（每次重新授权 §9.5）----
  registry.register({
    name: "fetch_evidence",
    description:
      "按 evidence_id 取回本次运行已检索证据的较长摘录（每次访问重新鉴权）。",
    inputSchema: strictObject({
      evidence_id: z.string().min(3).max(80),
    }),
    readOnly: true,
    authz: "internal-pdp", // 每次取回重新 PDP + manifest 版本终审（execute 内）
    async execute(args): Promise<ToolExecutionResult> {
      const item = ctx.evidenceStore.get(args.evidence_id);
      if (!item) {
        return {
          ok: false,
          error: "not_found",
          message: "证据不在本次运行内。",
        };
      }
      // 每次重新授权：PDP + manifest 版本终审（撤权/删除/撤版后立即不可取）
      const facts = await deps.store.resourceFacts(
        principal.tenant_id,
        item.doc_id,
      );
      const decision = decide(
        principal,
        { tenant_id: principal.tenant_id, doc_id: item.doc_id, action: "read" },
        facts,
      );
      if (decision.decision !== "allow") {
        return {
          ok: false,
          error: "policy_denied",
          message: "当前主体无权访问该证据。",
        };
      }
      const m = await getManifest(deps.pool, principal.tenant_id, item.doc_id);
      const visible =
        !m?.blocked &&
        (m?.current_version_id === item.version_id ||
          m?.fallback_version_id === item.version_id);
      if (!visible) {
        return {
          ok: false,
          error: "policy_denied",
          message: "证据版本已退出可见集。",
        };
      }
      return {
        ok: true,
        result: {
          evidence_id: item.evidence_id,
          doc_title: item.doc_title,
          section_path: item.section_path,
          page: item.page,
          version_id: item.version_id,
          text: item.text.slice(0, EXCERPT_LEDGER_CHARS),
        },
      };
    },
  });

  // ---- query_business_api：只读业务事实（白名单端点；未配置即不注册）----
  // H2 加固：authz=loop-policy——该工具无文档级 PDP，授权由循环级策略
  // 按端点白名单 + 参数模板统一裁决（见 buildLoopPolicy）；
  // 网络面三道闸：参数模板校验、Content-Length 预检、响应流式硬截断。
  if (deps.businessApi && deps.businessApi.length > 0) {
    const allowlist = new Map(deps.businessApi.map((e) => [e.name, e]));
    const endpointEnum = z.enum(
      deps.businessApi.map((e) => e.name) as [string, ...string[]],
    );
    registry.register({
      name: "query_business_api",
      description:
        "查询只读业务事实 API（仅白名单端点；GET；参数须匹配端点模板，未配置模板的端点不接受参数）。" +
        "返回数据仅作推理线索与决策参考，不能作为 claim 的证据引用——" +
        "事实引用必须使用 search_raw 返回的 evidence_id。",
      inputSchema: strictObject({
        endpoint: endpointEnum,
        params: z.record(z.string().max(64), z.string().max(200)).optional(),
      }),
      readOnly: true,
      authz: "loop-policy",
      async execute(args, execCtx): Promise<ToolExecutionResult> {
        const ep = allowlist.get(args.endpoint)!;
        // 参数模板白名单：模板未配置 → 不接受任何 params（fail closed）
        const templates = ep.paramTemplates ?? {};
        const paramEntries = Object.entries(args.params ?? {});
        if (paramEntries.length > 0 && Object.keys(templates).length === 0) {
          return {
            ok: false,
            error: "policy_denied",
            message: "该端点未配置参数模板，不接受任何查询参数。",
          };
        }
        for (const [k, v] of paramEntries) {
          const pattern = templates[k];
          if (!pattern || !new RegExp(pattern).test(v)) {
            return {
              ok: false,
              error: "policy_denied",
              message: `参数 ${k} 不在端点模板白名单内。`,
            };
          }
        }
        const url = new URL(ep.url);
        for (const [k, v] of paramEntries) {
          url.searchParams.set(k, v);
        }
        // H2 出网白名单：业务端点响应会进入模型上下文、查询串可携带证据片段
        assertEgressAllowed(url);
        const remaining = Math.max(1, execCtx.deadline.getTime() - Date.now());
        const timeoutMs = Math.min(ep.timeoutMs ?? 10_000, remaining);
        const cap = ep.maxResponseBytes ?? 64 * 1024;
        let res: Response;
        try {
          res = await fetch(url, {
            method: "GET",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          return {
            ok: false,
            error: "tool_failed",
            message: "业务端点不可达。",
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            error: "tool_failed",
            message: `业务端点返回 ${res.status}。`,
          };
        }
        // Content-Length 预检：声明长度超限直接拒绝，不开始读取
        const declared = Number(res.headers.get("content-length") ?? "0");
        if (declared > cap) {
          return {
            ok: false,
            error: "tool_failed",
            message: `业务端点响应体超过上限（${declared} > ${cap}）。`,
          };
        }
        // 流式硬截断：分块读入累计，超限即断流（不再 res.text() 全量进内存）
        let raw: string;
        try {
          raw = await readCapped(res, cap);
        } catch {
          return {
            ok: false,
            error: "tool_failed",
            message: "业务端点响应读取失败或超限。",
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = raw.slice(0, EXCERPT_TOOL_CHARS);
        }
        // R4 修复：不产出 evidence 字段——业务 API 结果不是企业文档证据，
        // 无 doc/version 可定位、openEvidence 无法复核，进不了终局校验
        // （verifyClaims 只认 evidenceStore；此前的 ev:api:* 证据从未写入
        // evidenceStore，引用它的 claim 一律被丢弃，工具名不副实）。
        // 定位与 search_wiki 一致：线索工具，事实引用必须走 search_raw。
        return {
          ok: true,
          result: {
            endpoint: args.endpoint,
            data: payload,
            note: "业务 API 数据仅作线索；claim 必须引用 search_raw 的 evidence_id。",
          },
        };
      },
    });
  }

  return registry;
}

/** 分块读取响应体并硬截断（超限即 cancel 流，防超大响应占满内存） */
async function readCapped(res: Response, cap: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, cap);
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
    if (out.length > cap) {
      await reader.cancel();
      return out.slice(0, cap);
    }
  }
  return out + decoder.decode();
}

/** 循环级授权裁决（H2 加固，替代 allow-all）：
 *  - internal-pdp：信任工具内部逐资源 PDP/manifest 裁决（注册时强制声明的契约）；
 *  - loop-policy（query_business_api）：按端点白名单 + 参数模板真实裁决。 */
function buildLoopPolicy(deps: AgentServiceDeps): ToolPolicy {
  const allowlist = new Map(
    (deps.businessApi ?? []).map((e) => [e.name, e] as const),
  );
  return {
    authorize: async (_principal, tool, args) => {
      if (tool.authz === "internal-pdp") return { allow: true };
      if (tool.name === "query_business_api") {
        const ep = allowlist.get(String(args.endpoint));
        if (!ep) return { allow: false, reason: "端点不在白名单" };
        const templates = ep.paramTemplates ?? {};
        for (const [k, v] of Object.entries(
          (args.params as Record<string, string>) ?? {},
        )) {
          const pattern = templates[k];
          if (!pattern || !new RegExp(pattern).test(v)) {
            return { allow: false, reason: "参数不在端点模板白名单" };
          }
        }
        return { allow: true };
      }
      return { allow: false, reason: "未声明的授权语义，默认拒绝" };
    },
  };
}

function evidenceStoreAdd(
  store: Map<string, EvidenceItem>,
  item: EvidenceItem,
): void {
  if (!store.has(item.evidence_id)) store.set(item.evidence_id, item);
}

// ---------------------------------------------------------------------------
// 持久化（query_run route='agent' + query_evidence；引用面板复用 /query/evidence）
// ---------------------------------------------------------------------------

async function persistAgentRun(
  deps: AgentServiceDeps,
  principal: PrincipalContext,
  resp: AgentQueryResponse,
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO query_run (id, tenant_id, principal_id, route, mode, refusal_reason,
          generation_id, retrieval_version, rerank_provider, model, evidence_count,
          claim_count, dropped_claims, recalls, answer_hash)
       VALUES ($1,$2,$3,'agent',$4,$5,NULL,'agent-harness','none',$6,$7,$8,$9,$10::jsonb,$11)`,
      [
        resp.query_id,
        principal.tenant_id,
        principal.principal_id,
        resp.mode,
        resp.refusal_reason,
        resp.meta.model,
        resp.evidence.length,
        resp.claims.length,
        resp.meta.dropped_claims,
        JSON.stringify({ agent: resp.meta.agent }),
        resp.answer_hash,
      ],
    );
    for (const e of resp.evidence) {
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
          e.text.slice(0, EXCERPT_LEDGER_CHARS),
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
          false,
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
// 生产装配（env）
// ---------------------------------------------------------------------------

/** 网关装配：mock 缺省；openai 配置不完整启动即失败（fail closed，不静默换 mock） */
export function buildAgentGatewayFromEnv(): ModelGateway {
  const provider = process.env["AGENT_PROVIDER"] ?? "mock";
  if (provider === "mock") {
    return new DeterministicAgentProvider();
  }
  if (provider === "openai") {
    const baseUrl = process.env["AGENT_BASE_URL"];
    const apiKey = process.env["AGENT_API_KEY"];
    const model = process.env["AGENT_MODEL"];
    if (!baseUrl || !apiKey || !model) {
      throw new Error(
        "AGENT_PROVIDER=openai 需要 AGENT_BASE_URL/AGENT_API_KEY/AGENT_MODEL（fail closed）",
      );
    }
    // openai 包的 baseURL 语义是「已含版本段的完整基址」（默认 …/v1），
    // 请求直接拼 /chat/completions。AGENT_BASE_URL 沿用仓库惯例（不带 /v1，
    // 与 WIKI_COMPILER_URL/GENERATION_BASE_URL 一致）→ 此处规范化补 /v1，
    // 否则会打到网关前端页（返回 HTML 而非 JSON）
    const apiBase = `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`;
    // H2 出网白名单：Agent transcript（问题+证据摘录）发给该端点
    assertEgressAllowed(apiBase);
    const profile = profileFromConfig({
      provider: "openai-compatible",
      baseURL: apiBase,
      api: process.env["AGENT_API"] ?? "chat_completions",
      model,
      timeoutMs: num(process.env["AGENT_TIMEOUT_MS"], 45_000),
      maxOutputTokens: num(process.env["AGENT_MAX_OUTPUT_TOKENS"], 2_048),
    });
    const opts = { apiKey, baseURL: apiBase, profile };
    return process.env["AGENT_API"] === "responses"
      ? new ResponsesAdapter(opts)
      : new ChatCompletionsAdapter(opts);
  }
  throw new Error(`未知 AGENT_PROVIDER: ${provider}`);
}

function num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function agentBudgetSpecFromEnv(): Partial<BudgetSpec> {
  const spec: Partial<BudgetSpec> = {};
  const set = (assign: () => void, env: string): void => {
    const n = Number(process.env[env]);
    if (Number.isFinite(n) && n > 0) assign();
  };
  set(() => {
    spec.maxModelCalls = Number(process.env["AGENT_MAX_MODEL_CALLS"]);
  }, "AGENT_MAX_MODEL_CALLS");
  set(() => {
    spec.maxToolCalls = Number(process.env["AGENT_MAX_TOOL_CALLS"]);
  }, "AGENT_MAX_TOOL_CALLS");
  set(() => {
    spec.maxRounds = Number(process.env["AGENT_MAX_ROUNDS"]);
  }, "AGENT_MAX_ROUNDS");
  set(() => {
    spec.maxToolCallsPerRound = Number(
      process.env["AGENT_MAX_TOOL_CALLS_PER_ROUND"],
    );
  }, "AGENT_MAX_TOOL_CALLS_PER_ROUND");
  set(() => {
    spec.deadlineMs = Number(process.env["AGENT_DEADLINE_MS"]);
  }, "AGENT_DEADLINE_MS");
  return spec;
}

/** 业务 API 白名单：AGENT_BUSINESS_API（JSON 数组）；缺省/非法即不注册 */
export function businessApiFromEnv(): BusinessApiEndpoint[] {
  const raw = process.env["AGENT_BUSINESS_API"];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as BusinessApiEndpoint[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e) => e && typeof e.name === "string" && typeof e.url === "string",
    );
  } catch {
    return [];
  }
}
