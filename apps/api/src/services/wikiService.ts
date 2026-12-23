/**
 * LLM Wiki 编译与治理服务（设计 §8、§6.3；计划 Step 9）。
 *
 * 铁律（设计 §1/§8）：
 * - Wiki 是**可重建的派生视图**，不替代原文：所有 Wiki 命中必须回查当前原文；
 * - claim 是事实与权限的最小单元；索引与返回单元只能是 claim，禁止页面全文；
 * - claim 可见性 = 对**全部必需来源**均有权限（PDP + manifest 版本终审）；
 * - 页面标题/摘要/目录 = **交集投影**（可见全部 claim 才可见标题摘要），
 *   敏感实体名不得借元数据泄露；snippet=claim 自身文本，继承 claim 可见性；
 * - 立即失效：查询期精确门（gateWikiClaims）在服务端代码同步裁决，正确性
 *   不依赖异步任务；异步任务只做状态迁移与 OS 清理的收敛；
 * - 非 active（draft/stale/conflict/deprecated）claim 不参与事实回答；
 * - 好答案转 Wiki 必须重走来源与权限审核（本步未开放用户提交入口，编译
 *   只来自已发布文档——设计 §8.3）。
 *
 * 编译器 provider：确定性 mock（缺省基线，与 Step 6 生成器同约定）/ OpenAI
 * 兼容（WIKI_COMPILER_* env）；真实 provider 缺配置 fail closed（任务失败、
 * 页面保持 draft，不得用 mock 内容冒充真实知识）。
 *
 * 日志只记 id/状态/计数/原因码（硬规则 8：claim 文本、原文不落日志）。
 */
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgPolicyStore, PrincipalContext } from "@kb/policy";
import { assertEgressAllowed, decide } from "@kb/policy";
import {
  WIKI_PIPELINE_VERSION,
  deleteWikiClaims,
  extractCodes,
  getManifest,
  indexWikiClaims,
  verifyClaimSupport,
  type IrBlock,
  type OpenSearchClient,
  type WikiClaimDoc,
  type WikiRecallHit,
} from "@kb/retrieval";
import { enqueueJob, insertOutboxEvent } from "../lib/queue.js";
import type { SecureQueryCache } from "../lib/secureCache.js";
import { hasInjection } from "../lib/injectionGuard.js";
import { writeSecurityAuditInTx } from "./securityAudit.js";
import {
  buildWikiRelations,
  selectWikiRelationGraph,
  type WikiRelationKind,
} from "./wikiRelations.js";
import { allowTokens } from "@kb/retrieval";

export interface WikiServiceDeps {
  pool: Pool;
  os: OpenSearchClient;
  store: PgPolicyStore;
  compiler: WikiCompileProvider;
  /** 查询缓存：任何 claim 可见性/索引变化即失效整个租户（fail-safe） */
  cache?: SecureQueryCache;
}

export class WikiCompileError extends Error {}
export class WikiNotFoundError extends Error {}
export class WikiReviewError extends Error {}

// ---------------------------------------------------------------------------
// 编译器 provider
// ---------------------------------------------------------------------------

export interface BlockRef {
  block_id: string;
  page: number | null;
}

export interface CompiledClaimDraft {
  text: string;
  entity_name: string;
  page_type: "entity" | "concept" | "topic";
  required: BlockRef[];
  supporting: BlockRef[];
}

export interface WikiCompileInput {
  docTitle: string;
  blocks: IrBlock[];
}

export interface WikiCompileProvider {
  readonly model: string;
  compile(input: WikiCompileInput): Promise<{ claims: CompiledClaimDraft[] }>;
}

export const WIKI_COMPILER_PIPELINE_VERSION = "wiki-compiler-v1";

/** claim 候选句判定（确定性）：长度≥12 且 含数字或制度性表述 */
const POLICY_MARKERS = [
  "必须",
  "不得",
  "禁止",
  "上限",
  "下限",
  "不超过",
  "至少",
  "不少于",
  "须",
  "应",
  "为",
];

export function isClaimCandidate(sentence: string): boolean {
  if (sentence.length < 12 || sentence.length > 500) return false;
  if (/\d/.test(sentence)) return true;
  return POLICY_MARKERS.some((m) => sentence.includes(m));
}

/**
 * 确定性 mock 编译器（CI/缺省基线）：抽取式——从 IR 块中挑「制度性句子」作
 * claim，实体 = 章节根路径（缺省文档标题）。同输入必得同输出；只用于验证
 * 状态机/权限/失效链路，不宣称综合质量（与 Step 6 mock 生成器同一约定）。
 */
export class DeterministicMockWikiCompiler implements WikiCompileProvider {
  readonly model = `deterministic-mock-v1(${WIKI_COMPILER_PIPELINE_VERSION})`;

  async compile(input: WikiCompileInput): Promise<{
    claims: CompiledClaimDraft[];
  }> {
    const claims: CompiledClaimDraft[] = [];
    const seen = new Set<string>();
    for (const b of input.blocks) {
      if (b.type !== "paragraph" && b.type !== "list_item") continue;
      const entity =
        b.section_path?.find((s) => s.trim().length > 0) ?? input.docTitle;
      const sentences = b.text
        .split(/(?<=[。！？；!?;\n])/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of sentences) {
        if (!isClaimCandidate(s)) continue;
        const key = `${entity}::${s}`;
        if (seen.has(key)) continue;
        seen.add(key);
        claims.push({
          text: s,
          entity_name: entity,
          page_type: "concept",
          required: [{ block_id: b.block_id, page: b.page ?? null }],
          supporting: [],
        });
        if (claims.length >= 40) return { claims };
      }
    }
    return { claims };
  }
}

/** 单次编译输入上界（字符）：超出截断（保留靠前块）——大文档不整体进 prompt */
const COMPILE_INPUT_CHAR_BUDGET = 60_000;

/** 分段目标（字符）＝单段上限：≤60k 的文档单次调用（上下文最全、实体归组
 * 综合质量最好——效果优先）；实测 Qwen/Qwen3.8-27B：16.6k 字 90s / 42k 字
 * 162s，60k 段在 420s 超时内有余量。超大文档按 60k 切段（≤8 段）。
 * （对比：Qwen3.8-Max 重度思考型 16.6k 字即 182s，42k 撞 300s 超时——弃用） */
const COMPILE_SEGMENT_CHAR_TARGET = 60_000;

/** 分段数上界：超出即截断（保留靠前内容；Wiki 可随重编增量补全） */
const COMPILE_MAX_SEGMENTS = 8;

/** 贪心装箱：按块序切到 ≤target 的段（首段至少 1 块防死循环），供逐段编译 */
export function segmentBlocksForCompile(blocks: IrBlock[]): IrBlock[][] {
  const segments: IrBlock[][] = [];
  let cur: IrBlock[] = [];
  let used = 0;
  for (const b of blocks) {
    const size = (b.text?.length ?? 0) + 80; // 块本身的 prompt 开销近似
    if (cur.length > 0 && used + size > COMPILE_SEGMENT_CHAR_TARGET) {
      segments.push(cur);
      cur = [];
      used = 0;
      if (segments.length >= COMPILE_MAX_SEGMENTS) break;
    }
    cur.push(b);
    used += size;
  }
  if (cur.length > 0 && segments.length < COMPILE_MAX_SEGMENTS) {
    segments.push(cur);
  }
  return segments.length > 0 ? segments : [blocks.slice(0, 1)];
}

/**
 * 模型块引用解析：prompt 里每行带 `#序号` 与真实 block_id，实测 Qwen 等模型
 * 倾向回指 `#0` 索引而非回抄真实 id——两译法都接受，纯数字/`#数字` 按序号映射，
 * 其余按真实 block_id 原样返回（未知 id 由 Lint 层 fail closed 丢弃）。
 */
function resolveBlockRef(
  ref: unknown,
  indexToBlockId: Map<number, string>,
): string | null {
  const s = String(ref ?? "").trim();
  if (!s) return null;
  const m = /^#?(\d+)$/.exec(s);
  if (m) return indexToBlockId.get(Number(m[1])) ?? null;
  return s;
}

/** provider 输出裁剪：剥离 markdown 代码围栏后 JSON.parse（部分网关会加围栏） */
function parseProviderJson(content: string): unknown {
  const stripped = content
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();
  return JSON.parse(stripped);
}

function toPage(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** OpenAI 兼容真实编译器（WIKI_COMPILER_* env 接入；JSON 输出；fail closed） */
export class OpenAICompatibleWikiCompiler implements WikiCompileProvider {
  readonly model: string;
  constructor(
    private readonly opts: {
      baseUrl: string;
      apiKey: string;
      model: string;
      timeoutMs?: number;
    },
  ) {
    this.model = opts.model;
  }

  async compile(input: WikiCompileInput): Promise<{
    claims: CompiledClaimDraft[];
  }> {
    const lines: string[] = [];
    const indexToBlockId = new Map<number, string>();
    let used = 0;
    for (let i = 0; i < input.blocks.length; i++) {
      const b = input.blocks[i];
      if (!b) continue;
      const line = `#${i} type=${b.type} block_id=${b.block_id} path=${(b.section_path ?? []).join("/")} :: ${b.text}`;
      if (lines.length > 0 && used + line.length > COMPILE_INPUT_CHAR_BUDGET) {
        break; // 输入上界：截断而非爆 prompt（Wiki 可增量重编，不是终判）
      }
      lines.push(line);
      used += line.length;
      indexToBlockId.set(i, b.block_id);
    }
    // H2 出网白名单：文档块正文全文会发给该端点
    assertEgressAllowed(
      `${this.opts.baseUrl.replace(/\/$/, "")}/v1/chat/completions`,
    );
    const res = await fetch(
      `${this.opts.baseUrl.replace(/\/$/, "")}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify({
          model: this.opts.model,
          messages: [
            {
              role: "system",
              content: `你是企业知识库的 Wiki 编译器。从给定文档块中抽取可长期沉淀的事实性 claim，输出严格 JSON：
{"claims":[{"text":"...","entity_name":"...","page_type":"concept","required":[{"block_id":"#编号对应","page":1}],"supporting":[]}]}
规则：
1. claim 必须由 required 块直接支撑（可综合但不得引入块外知识）
2. 不编译实时状态、高频变化内容；无合适内容时 claims 为空数组
3. entity_name 用稳定的实体/概念名；只输出 JSON`,
            },
            {
              role: "user",
              content: `文档：${input.docTitle}\n\n${lines.join("\n")}`,
            },
          ],
          temperature: 0,
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000),
      },
    );
    if (!res.ok) {
      throw new WikiCompileError(
        `Wiki 编译 provider 失败（fail closed）: HTTP ${res.status}`,
      );
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = json.choices?.[0]?.message?.content ?? "";
    let raw: { claims?: unknown };
    try {
      raw = parseProviderJson(content) as { claims?: unknown };
    } catch {
      throw new WikiCompileError(
        "Wiki 编译 provider 输出非 JSON（fail closed）",
      );
    }
    if (!Array.isArray(raw.claims)) return { claims: [] };
    // 归一化：#序号引用 → 真实 block_id；实体名/文本裁剪；未知 id 交 Lint fail closed
    const claims: CompiledClaimDraft[] = [];
    for (const c of raw.claims as Record<string, unknown>[]) {
      const text = String(c["text"] ?? "")
        .trim()
        .slice(0, 500);
      const entity =
        String(c["entity_name"] ?? "")
          .trim()
          .slice(0, 200) || input.docTitle;
      const pageType = ["entity", "concept", "topic"].includes(
        String(c["page_type"]),
      )
        ? (String(c["page_type"]) as CompiledClaimDraft["page_type"])
        : "concept";
      const resolve = (arr: unknown): BlockRef[] =>
        (Array.isArray(arr) ? arr : [])
          .map((r) => {
            const ref = r as Record<string, unknown>;
            const blockId = resolveBlockRef(ref["block_id"], indexToBlockId);
            return blockId
              ? { block_id: blockId, page: toPage(ref["page"]) }
              : null;
          })
          .filter((r): r is BlockRef => r !== null);
      const required = resolve(c["required"]);
      if (!text || required.length === 0) continue;
      claims.push({
        text,
        entity_name: entity,
        page_type: pageType,
        required,
        supporting: resolve(c["supporting"]),
      });
      if (claims.length >= 60) break; // 输出上界（mock 为 40；provider 略宽）
    }
    return { claims };
  }
}

/**
 * 生产装配：
 * - WIKI_COMPILER_MODE=off → 不编译（事件入队后任务直接成功跳过）
 * - =provider → OpenAI 兼容（缺任一配置启动即 fail closed）
 * - 缺省 mock（本地/CI 既定基线）
 */
export function buildWikiCompilerFromEnv(): {
  compiler: WikiCompileProvider;
  mode: "mock" | "provider" | "off";
} {
  const mode = (process.env["WIKI_COMPILER_MODE"] ?? "mock") as
    "mock" | "provider" | "off";
  if (mode === "off") {
    return { compiler: new DeterministicMockWikiCompiler(), mode };
  }
  if (mode === "provider") {
    const url = process.env["WIKI_COMPILER_URL"];
    const apiKey = process.env["WIKI_COMPILER_API_KEY"];
    const model = process.env["WIKI_COMPILER_MODEL"];
    if (!url || !apiKey || !model) {
      throw new Error(
        "WIKI_COMPILER_MODE=provider 需要 WIKI_COMPILER_URL/API_KEY/MODEL（fail closed，不得以 mock 冒充真实编译）",
      );
    }
    const timeout = Number(process.env["WIKI_COMPILER_TIMEOUT_MS"] ?? 120_000);
    return {
      compiler: new OpenAICompatibleWikiCompiler({
        baseUrl: url,
        apiKey,
        model,
        timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 120_000,
      }),
      mode,
    };
  }
  return { compiler: new DeterministicMockWikiCompiler(), mode };
}

// ---------------------------------------------------------------------------
// 风险分级（确定性，§8.3）
// ---------------------------------------------------------------------------

/** 高权威来源（policy/regulatory 前缀匹配）或敏感主题 → 高风险 → 人工审核 */
const HIGH_AUTHORITY_PREFIXES = ["policy", "regulat", "legal", "offical"];
const SENSITIVE_CLAIM_MARKERS = [
  "薪酬",
  "工资",
  "裁员",
  "处分",
  "处罚",
  "诉讼",
  "机密",
  "密级",
  "审计",
  "并购",
];

export function classifyClaimRisk(
  claimText: string,
  sourceAuthorityLevels: string[],
): "low" | "high" {
  if (
    sourceAuthorityLevels.some((a) =>
      HIGH_AUTHORITY_PREFIXES.some((p) => a.toLowerCase().startsWith(p)),
    )
  ) {
    return "high";
  }
  return SENSITIVE_CLAIM_MARKERS.some((m) => claimText.includes(m))
    ? "high"
    : "low";
}

// ---------------------------------------------------------------------------
// 内部数据装载
// ---------------------------------------------------------------------------

interface LoadedVersion {
  status: string;
  docTitle: string;
  authorityLevel: string;
  securityDomain: string;
  blocks: IrBlock[];
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  /** allow 规则主体 token 并集（OS 预过滤；精确门在查询期 PDP） */
  aclTokens: string[];
}

async function loadWikiVersion(
  pool: Pool,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<LoadedVersion | null> {
  const { rows } = await pool.query<{
    status: string;
    title: string | null;
    authority: string;
    acl: AclRuleRow[] | null;
    ir: { blocks?: IrBlock[] } | null;
    effective_from: Date | null;
    effective_to: Date | null;
  }>(
    `SELECT v.status, v.original_filename AS title, d.authority_level AS authority,
            (SELECT json_agg(json_build_object(
                'principal_type', a.principal_type, 'principal_id', a.principal_id,
                'effect', a.effect, 'security_domain', a.security_domain))
             FROM source_acl_effective a
             WHERE a.tenant_id = v.tenant_id AND a.doc_id = v.doc_id) AS acl,
            (SELECT ir FROM document_ir r
             WHERE r.tenant_id = v.tenant_id AND r.doc_id = v.doc_id
               AND r.version_id = v.version_id
             ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS ir,
            v.effective_from, v.effective_to
     FROM source_version v
     JOIN source_document d ON d.tenant_id = v.tenant_id AND d.doc_id = v.doc_id
     WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3`,
    [tenantId, docId, versionId],
  );
  const r = rows[0];
  if (!r) return null;
  const rules = r.acl ?? [];
  const allows = rules.filter((a) => a.effect === "allow");
  const domains = allows
    .map((a) => a.security_domain)
    .filter((s): s is string => Boolean(s));
  return {
    status: r.status,
    docTitle: r.title ?? docId,
    authorityLevel: r.authority,
    // 页面安全域分片：取 allow 规则的安全域众数（缺省 default），跨域不合并编译
    securityDomain: majority(domains) ?? "default",
    blocks: r.ir?.blocks ?? [],
    effectiveFrom: r.effective_from,
    effectiveTo: r.effective_to,
    aclTokens: allowTokens(
      rules.map((a) => ({
        principal_type: a.principal_type,
        principal_id: a.principal_id,
        effect: a.effect,
        security_domain: a.security_domain,
      })),
    ),
  };
}

interface AclRuleRow {
  principal_type: "user" | "group" | "tenant";
  principal_id: string;
  effect: "allow" | "deny";
  security_domain: string | null;
}

function majority<T>(items: T[]): T | null {
  if (items.length === 0) return null;
  const counts = new Map<T, number>();
  for (const it of items) counts.set(it, (counts.get(it) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

/** block → chunk 映射（回查 raw 与 source_refs 定位） */
async function blockChunkMap(
  pool: Pool,
  tenantId: string,
  docId: string,
  versionId: string,
  blockIds: string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (blockIds.length === 0) return map;
  const { rows } = await pool.query<{ block_ids: string[]; chunk_id: string }>(
    `SELECT block_ids, chunk_id FROM raw_chunk
     WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3
       AND block_ids && $4`,
    [tenantId, docId, versionId, blockIds],
  );
  for (const row of rows) {
    for (const b of row.block_ids) {
      const cur = map.get(b) ?? [];
      if (!cur.includes(row.chunk_id)) cur.push(row.chunk_id);
      map.set(b, cur);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// 编译主流程（wiki_compile_doc 任务体；幂等）
// ---------------------------------------------------------------------------

export interface CompileResult {
  pages: number;
  claimsCreated: number;
  autoPublished: number;
  pendingReview: number;
  staleMarked: number;
  conflicts: number;
}

export async function compileWikiDoc(
  deps: WikiServiceDeps,
  input: { tenantId: string; docId: string; versionId: string },
): Promise<CompileResult> {
  const loaded = await loadWikiVersion(
    deps.pool,
    input.tenantId,
    input.docId,
    input.versionId,
  );
  if (!loaded) {
    throw new WikiCompileError(
      `版本不存在，拒绝编译: ${input.docId}/${input.versionId}`,
    );
  }
  if (loaded.status !== "published") {
    // 只有 DocumentPublished 之后才编译（§8.2）；其余状态 no-op（幂等重放安全）
    return {
      pages: 0,
      claimsCreated: 0,
      autoPublished: 0,
      pendingReview: 0,
      staleMarked: 0,
      conflicts: 0,
    };
  }

  // ---- 影响分析（§8.2）：本文档旧版本的 active claim 立即转 stale ----
  const staleMarked = await staleClaimsForNewVersion(
    deps,
    input.tenantId,
    input.docId,
    input.versionId,
    `source_version_superseded:${input.versionId}`,
  );

  // ---- 编译（provider；大文档分段逐段调用，claim 合并去重）----
  // 实测 Qwen3.8-Max：11 块小文档 60–90s；519 块/4.1 万字符大文档单次调用
  // 超过 180s 超时。分段把单次调用延迟压回有界区间（每段 ≤ 预算一半），
  // 段间重复 claim 由确定性 claim_id 在发布层天然去重。
  const segments = segmentBlocksForCompile(loaded.blocks);
  const draftClaims: CompiledClaimDraft[] = [];
  for (const seg of segments) {
    const r = await deps.compiler.compile({
      docTitle: loaded.docTitle,
      blocks: seg,
    });
    draftClaims.push(...r.claims);
    if (draftClaims.length >= 200) break; // 全局输出上界（分段后仍收敛）
  }
  const draft = { claims: draftClaims };

  // ---- 确定性 Lint：来源存在 / 注入防线 / 支持度 / 去重 ----
  const blockById = new Map(loaded.blocks.map((b) => [b.block_id, b]));
  const chunkMap = await blockChunkMap(
    deps.pool,
    input.tenantId,
    input.docId,
    input.versionId,
    draft.claims.flatMap((c) => c.required.map((r) => r.block_id)),
  );
  const linted: CompiledClaimDraft[] = [];
  const seenText = new Set<string>();
  for (const c of draft.claims) {
    const required = c.required.filter((r) => blockById.has(r.block_id));
    if (required.length === 0) continue; // 无真实来源 → 丢弃（fail closed）
    const text = c.text.trim();
    if (text.length < 8 || text.length > 500) continue;
    const dedupeKey = text.replace(/\s+/g, "");
    if (seenText.has(dedupeKey)) continue;
    if (hasInjection(text)) continue; // 编译产物过注入防线（真实 provider 通道）
    // 数值/编号支持度：claim 文本必须被来源块文本覆盖（代码裁决，§7.5 同口径）
    const violations = verifyClaimSupport(
      text,
      required.map((r) => blockById.get(r.block_id)!.text),
    );
    if (violations.length > 0) continue;
    seenText.add(dedupeKey);
    linted.push({ ...c, text, required, supporting: c.supporting ?? [] });
  }

  // ---- 冲突检测（确定性）：同实体同编号、跨文档/同批次数值不一致 → 双方 conflict ----
  const { accepted, conflicts } = await detectConflicts(
    deps,
    input.tenantId,
    loaded.securityDomain,
    linted,
  );

  // ---- 风险分级 + 原子发布 ----
  const result: CompileResult = {
    pages: 0,
    claimsCreated: 0,
    autoPublished: 0,
    pendingReview: 0,
    staleMarked,
    conflicts: conflicts.length,
  };
  const toIndex: WikiClaimDoc[] = [];
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const byPage = new Map<string, CompiledClaimDraft[]>();
    for (const c of [...accepted, ...conflicts]) {
      const cur = byPage.get(c.entity_name) ?? [];
      cur.push(c);
      byPage.set(c.entity_name, cur);
    }
    for (const [entity, claims] of byPage) {
      const page = await upsertPage(
        client,
        input.tenantId,
        loaded.securityDomain,
        entity,
        claims[0]!.page_type,
        deps.compiler.model,
      );
      result.pages += 1;
      for (const c of claims) {
        const isConflict = conflicts.includes(c);
        const risk = classifyClaimRisk(c.text, [loaded.authorityLevel]);
        const claimId = deterministicClaimId(
          input.tenantId,
          loaded.securityDomain,
          entity,
          c.text,
        );
        const chunkIds = [
          ...new Set(c.required.flatMap((r) => chunkMap.get(r.block_id) ?? [])),
        ];
        const blockIds = c.required.map((r) => r.block_id);
        const page0 = c.required[0]?.page ?? null;
        const state = isConflict
          ? "conflict"
          : risk === "low"
            ? "active"
            : "draft";
        const review = isConflict
          ? "pending"
          : risk === "low"
            ? "auto_published"
            : "pending";
        await client.query(
          `INSERT INTO wiki_claim (tenant_id, claim_id, page_id, page_version,
              claim_version, text, state, risk, review_status, sampled,
              confidence, codes, invalid_reason)
           VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,false,1,$9,$10)
           ON CONFLICT (tenant_id, claim_id) DO UPDATE
             SET page_version = EXCLUDED.page_version, state = EXCLUDED.state,
                 risk = EXCLUDED.risk, review_status = EXCLUDED.review_status,
                 invalid_reason = EXCLUDED.invalid_reason,
                 invalidated_at =
                   CASE WHEN EXCLUDED.state = 'active' THEN NULL
                        ELSE wiki_claim.invalidated_at END,
                 updated_at = now()`,
          [
            input.tenantId,
            claimId,
            page.page_id,
            page.page_version,
            c.text,
            state,
            risk,
            review,
            extractCodes(c.text),
            isConflict ? "conflicting_sources" : null,
          ],
        );
        for (const [i, ref] of c.required.entries()) {
          await client.query(
            `INSERT INTO wiki_claim_source_ref (tenant_id, claim_id, ref_role,
                doc_id, version_id, chunk_ids, block_ids, page, ordinal)
             VALUES ($1,$2,'required',$3,$4,$5,$6,$7,$8)
             ON CONFLICT (tenant_id, claim_id, doc_id, version_id, ref_role)
             DO NOTHING`,
            [
              input.tenantId,
              claimId,
              input.docId,
              input.versionId,
              chunkIds,
              blockIds,
              ref.page ?? page0,
              i,
            ],
          );
        }
        await client.query(
          `INSERT INTO wiki_dependency_edge (tenant_id, source_doc_id,
              source_version_id, block_id, target_type, target_id)
           VALUES ($1,$2,$3,$4,'claim',$5)
           ON CONFLICT DO NOTHING`,
          [
            input.tenantId,
            input.docId,
            input.versionId,
            blockIds[0] ?? null,
            claimId,
          ],
        );
        result.claimsCreated += 1;
        if (state === "active") result.autoPublished += 1;
        if (state === "draft") result.pendingReview += 1;
        if (state === "active") {
          toIndex.push(
            claimDoc(
              input.tenantId,
              page.page_id,
              page.page_version,
              entity,
              claimId,
              c.text,
              risk,
              loaded.aclTokens,
              loaded.securityDomain,
              loaded.effectiveFrom,
              loaded.effectiveTo,
              [
                {
                  doc_id: input.docId,
                  version_id: input.versionId,
                  chunk_ids: chunkIds,
                  block_ids: blockIds,
                  page: page0,
                },
              ],
            ),
          );
        }
      }
      await recomputePageStatus(client, input.tenantId, page.page_id);
    }
    // 页面依赖边（影响分析：doc → page）
    for (const [entity] of byPage) {
      const page = await findPage(
        client,
        input.tenantId,
        loaded.securityDomain,
        entity,
      );
      if (page) {
        await client.query(
          `INSERT INTO wiki_dependency_edge (tenant_id, source_doc_id,
              source_version_id, target_type, target_id)
           VALUES ($1,$2,$3,'page',$4)
           ON CONFLICT DO NOTHING`,
          [input.tenantId, input.docId, input.versionId, page.page_id],
        );
        await insertOutboxEvent(client, {
          event_type: "wiki.page_compiled",
          tenant_id: input.tenantId,
          aggregate_type: "wiki_page",
          aggregate_id: page.page_id,
          payload: {
            page_id: page.page_id,
            page_version: page.page_version,
            doc_id: input.docId,
            version_id: input.versionId,
            compiler: deps.compiler.model,
          },
          priority: 5,
        });
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  // ---- OS 索引（PG 提交后；确定性 claim_id 使重放幂等）----
  if (toIndex.length > 0) {
    await indexWikiClaims(deps.os, toIndex);
  }
  deps.cache?.invalidateTenant(input.tenantId);
  return result;
}

function claimDoc(
  tenantId: string,
  pageId: string,
  pageVersion: number,
  entity: string,
  claimId: string,
  text: string,
  risk: "low" | "high",
  aclTokens: string[],
  securityDomain: string,
  from: Date | null,
  to: Date | null,
  sourceRefs: WikiClaimDoc["source_refs"],
): WikiClaimDoc {
  return {
    tenant_id: tenantId,
    page_id: pageId,
    claim_id: claimId,
    page_version: pageVersion,
    entity_name: entity,
    claim_text: text,
    codes: extractCodes(text),
    acl_tokens: aclTokens,
    security_domain: securityDomain,
    risk,
    effective_from: from ? from.toISOString() : null,
    effective_to: to ? to.toISOString() : null,
    source_refs: sourceRefs,
    state: "active",
  };
}

function deterministicClaimId(
  tenantId: string,
  securityDomain: string,
  entity: string,
  text: string,
): string {
  const h = createHash("sha256")
    .update(
      `${tenantId}|${securityDomain}|${entity}|${text.replace(/\s+/g, "")}`,
    )
    .digest("hex")
    .slice(0, 24);
  return `wc:${h}`;
}

async function findPage(
  q: Pool | PoolClient,
  tenantId: string,
  securityDomain: string,
  entity: string,
): Promise<{ page_id: string; page_version: number } | null> {
  const { rows } = await q.query<{ page_id: string; page_version: string }>(
    `SELECT page_id, page_version FROM wiki_page
     WHERE tenant_id = $1 AND security_domain = $2 AND entity_name = $3`,
    [tenantId, securityDomain, entity],
  );
  const r = rows[0];
  return r
    ? { page_id: r.page_id, page_version: Number(r.page_version) }
    : null;
}

async function upsertPage(
  q: Pool | PoolClient,
  tenantId: string,
  securityDomain: string,
  entity: string,
  pageType: string,
  compiler: string,
): Promise<{ page_id: string; page_version: number }> {
  const existing = await findPage(q, tenantId, securityDomain, entity);
  if (existing) {
    await q.query(
      `UPDATE wiki_page SET page_version = page_version + 1, compiler = $3,
          updated_at = now()
       WHERE tenant_id = $1 AND page_id = $2`,
      [tenantId, existing.page_id, compiler],
    );
    return {
      page_id: existing.page_id,
      page_version: existing.page_version + 1,
    };
  }
  const h = createHash("sha256")
    .update(`${securityDomain}|${entity}`)
    .digest("hex")
    .slice(0, 16);
  const pageId = `wp:${h}`;
  await q.query(
    `INSERT INTO wiki_page (tenant_id, page_id, entity_name, security_domain,
        page_type, status, page_version, review_status, title, compiler)
     VALUES ($1,$2,$3,$4,$5,'draft',1,'pending_review',$6,$7)`,
    [tenantId, pageId, entity, securityDomain, pageType, entity, compiler],
  );
  return { page_id: pageId, page_version: 1 };
}

/** 页面状态派生：conflict > stale > published(≥1 active) > draft > deprecated */
async function recomputePageStatus(
  q: Pool | PoolClient,
  tenantId: string,
  pageId: string,
): Promise<string> {
  const { rows } = await q.query<{ state: string; review: string }>(
    `SELECT state, review_status AS review FROM wiki_claim
     WHERE tenant_id = $1 AND page_id = $2`,
    [tenantId, pageId],
  );
  const states = rows.map((r) => r.state);
  let status: string;
  if (rows.length === 0 || states.every((s) => s === "deprecated"))
    status = "deprecated";
  else if (states.includes("conflict")) status = "conflict";
  else if (states.includes("stale")) status = "stale";
  else if (states.includes("active")) status = "published";
  else status = "draft";
  const review = rows.some((r) => r.review === "pending")
    ? "pending_review"
    : rows.some((r) => r.review === "approved")
      ? "approved"
      : rows.some((r) => r.review === "auto_published")
        ? "auto_published"
        : "rejected";
  await q.query(
    `UPDATE wiki_page SET status = $3, review_status = $4, updated_at = now()
     WHERE tenant_id = $1 AND page_id = $2`,
    [tenantId, pageId, status, review],
  );
  return status;
}

/** 同实体同编号数值不一致（跨文档现存 active 或同批次）→ 全部进冲突队列 */
async function detectConflicts(
  deps: WikiServiceDeps,
  tenantId: string,
  securityDomain: string,
  drafts: CompiledClaimDraft[],
): Promise<{
  accepted: CompiledClaimDraft[];
  conflicts: CompiledClaimDraft[];
}> {
  const conflicts: CompiledClaimDraft[] = [];
  const accepted: CompiledClaimDraft[] = [];
  // 每条 claim 的 code → 数值集合
  const signature = (text: string): Map<string, Set<string>> => {
    const m = new Map<string, Set<string>>();
    // 冲突键只取**含字母**的编号（KB-2026-001、INV-12a）：纯数字 token（600、
    // 2026）通常是数值本身而非条目标识，作键会把不同条目的金额误判为冲突
    for (const code of extractCodes(text)) {
      if (/[A-Za-z]/.test(code)) m.set(code, numbersOf(text));
    }
    return m;
  };
  // 现存同租户同域 active claim（跨文档冲突对照）
  const { rows } = await deps.pool.query<{ text: string; claim_id: string }>(
    `SELECT c.text, c.claim_id FROM wiki_claim c
     JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
     WHERE c.tenant_id = $1 AND p.security_domain = $2 AND c.state = 'active'`,
    [tenantId, securityDomain],
  );
  const existing = rows.map((r) => ({
    id: r.claim_id,
    sig: signature(r.text),
    text: r.text,
  }));
  const conflictedExistingIds = new Set<string>();
  for (const d of drafts) {
    const sig = signature(d.text);
    if (sig.size === 0) {
      accepted.push(d);
      continue;
    }
    let conflict = false;
    // 同批次：同实体 claim 间同 code 数值不同
    for (const other of drafts) {
      if (other === d || other.entity_name !== d.entity_name) continue;
      const osig = signature(other.text);
      for (const [code, nums] of sig) {
        const onums = osig.get(code);
        if (onums && !setEq(nums, onums)) conflict = true;
      }
    }
    // 跨文档：与现存 active claim 同 code 数值不同
    for (const e of existing) {
      for (const [code, nums] of sig) {
        const enums = e.sig.get(code);
        if (enums && !setEq(nums, enums)) {
          conflict = true;
          conflictedExistingIds.add(e.id);
        }
      }
    }
    if (conflict) conflicts.push(d);
    else accepted.push(d);
  }
  // 现存 claim 被判定冲突 → 状态迁移 + OS 移除（立即退出事实回答）
  if (conflictedExistingIds.size > 0) {
    await transitionClaims(
      deps,
      tenantId,
      [...conflictedExistingIds],
      "conflict",
      "conflicting_sources",
    );
  }
  return { accepted, conflicts };
}

function numbersOf(text: string): Set<string> {
  return new Set(text.match(/\d+(?:\.\d+)?/g) ?? []);
}

function setEq(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 && b.size === 0) return true;
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 状态迁移与立即失效
// ---------------------------------------------------------------------------

async function transitionClaims(
  deps: WikiServiceDeps,
  tenantId: string,
  claimIds: string[],
  state: "stale" | "conflict" | "deprecated",
  reason: string,
): Promise<number> {
  if (claimIds.length === 0) return 0;
  const { rows } = await deps.pool.query<{ claim_id: string; page_id: string }>(
    `UPDATE wiki_claim
     SET state = $3, invalid_reason = $4, invalidated_at = now(), updated_at = now()
     WHERE tenant_id = $1 AND claim_id = ANY($2) AND state <> $3
     RETURNING claim_id, page_id`,
    [tenantId, claimIds, state, reason],
  );
  // OS 立即移除（非 active 不参与事实回答；PG 为权威，OS 滞后只影响召回）
  await deleteWikiClaims(
    deps.os,
    rows.map((r) => r.claim_id),
  );
  for (const pageId of new Set(rows.map((r) => r.page_id))) {
    await recomputePageStatus(deps.pool, tenantId, pageId);
  }
  if (rows.length > 0) {
    deps.cache?.invalidateTenant(tenantId);
    await insertOutboxEvent(deps.pool, {
      event_type: "wiki.claims_invalidated",
      tenant_id: tenantId,
      aggregate_type: "wiki_claim",
      aggregate_id: rows[0]!.claim_id,
      payload: {
        count: rows.length,
        state,
        reason,
        claim_ids: rows.map((r) => r.claim_id),
      },
      priority: 3,
    }).catch(() => undefined);
  }
  return rows.length;
}

/** 新版本发布 → 本文档旧版本引用的 active claim 转 stale（影响分析） */
async function staleClaimsForNewVersion(
  deps: WikiServiceDeps,
  tenantId: string,
  docId: string,
  newVersionId: string,
  reason: string,
): Promise<number> {
  const { rows } = await deps.pool.query<{ claim_id: string }>(
    `SELECT DISTINCT r.claim_id FROM wiki_claim_source_ref r
     JOIN wiki_claim c ON c.tenant_id = r.tenant_id AND c.claim_id = r.claim_id
     WHERE r.tenant_id = $1 AND r.doc_id = $2 AND r.version_id <> $3
       AND c.state = 'active'`,
    [tenantId, docId, newVersionId],
  );
  return transitionClaims(
    deps,
    tenantId,
    rows.map((r) => r.claim_id),
    "stale",
    reason,
  );
}

/** 文档删除（tombstone）：引用该文档的 claim 全部立即失效（fail closed 方向） */
export async function invalidateWikiForDoc(
  deps: WikiServiceDeps,
  input: { tenantId: string; docId: string; reason: string },
): Promise<number> {
  const { rows } = await deps.pool.query<{ claim_id: string }>(
    `SELECT DISTINCT r.claim_id FROM wiki_claim_source_ref r
     JOIN wiki_claim c ON c.tenant_id = r.tenant_id AND c.claim_id = r.claim_id
     WHERE r.tenant_id = $1 AND r.doc_id = $2 AND c.state IN ('active','stale','conflict','draft')`,
    [input.tenantId, input.docId],
  );
  return transitionClaims(
    deps,
    input.tenantId,
    rows.map((r) => r.claim_id),
    "deprecated",
    `source_deleted:${input.reason}`.slice(0, 200),
  );
}

/** 撤版：引用该版本的 claim 全部立即失效 */
export async function invalidateWikiForVersion(
  deps: WikiServiceDeps,
  input: { tenantId: string; docId: string; versionId: string; reason: string },
): Promise<number> {
  const { rows } = await deps.pool.query<{ claim_id: string }>(
    `SELECT DISTINCT r.claim_id FROM wiki_claim_source_ref r
     JOIN wiki_claim c ON c.tenant_id = r.tenant_id AND c.claim_id = r.claim_id
     WHERE r.tenant_id = $1 AND r.doc_id = $2 AND r.version_id = $3
       AND c.state IN ('active','stale','conflict','draft')`,
    [input.tenantId, input.docId, input.versionId],
  );
  return transitionClaims(
    deps,
    input.tenantId,
    rows.map((r) => r.claim_id),
    "deprecated",
    `source_retired:${input.reason}`.slice(0, 200),
  );
}

/** ACL 变更 → 重算受影响 claim 的 OS 预过滤 token（精确门在查询期，无安全依赖） */
export async function recheckWikiAclForDoc(
  deps: WikiServiceDeps,
  input: { tenantId: string; docId: string },
): Promise<number> {
  const { rows } = await deps.pool.query<{ claim_id: string }>(
    `SELECT DISTINCT r.claim_id FROM wiki_claim_source_ref r
     JOIN wiki_claim c ON c.tenant_id = r.tenant_id AND c.claim_id = r.claim_id
     WHERE r.tenant_id = $1 AND r.doc_id = $2 AND c.state = 'active'`,
    [input.tenantId, input.docId],
  );
  if (rows.length === 0) return 0;
  const docs: WikiClaimDoc[] = [];
  for (const r of rows) {
    const doc = await buildClaimDocForIndex(deps, input.tenantId, r.claim_id);
    if (doc) docs.push(doc);
  }
  await indexWikiClaims(deps.os, docs);
  deps.cache?.invalidateTenant(input.tenantId);
  return docs.length;
}

// ---------------------------------------------------------------------------
// 查询期 claim 精确门（§6.3：全部必需来源 PDP allow + manifest 版本终审）
// ---------------------------------------------------------------------------

export interface GatedWikiClaim {
  claim_id: string;
  page_id: string;
  entity_name: string;
  text: string;
  rank: number;
  title_visible: boolean;
  page_title: string | null;
  required: {
    doc_id: string;
    version_id: string;
    chunk_ids: string[];
    block_ids: string[];
    page: number | null;
  }[];
}

export async function gateWikiClaims(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  hits: WikiRecallHit[],
): Promise<GatedWikiClaim[]> {
  if (hits.length === 0) return [];
  const claimIds = hits.map((h) => h.claimId);
  // PG 为权威（OS 可能滞后于最近失效）
  const { rows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
    state: string;
    text: string;
  }>(
    `SELECT claim_id, page_id, state, text FROM wiki_claim
     WHERE tenant_id = $1 AND claim_id = ANY($2) AND state = 'active'`,
    [principal.tenant_id, claimIds],
  );
  const activeById = new Map(rows.map((r) => [r.claim_id, r]));
  const { rows: refRows } = await deps.pool.query<{
    claim_id: string;
    ref_role: "required" | "supporting";
    doc_id: string;
    version_id: string;
    chunk_ids: string[];
    block_ids: string[];
    page: number | null;
  }>(
    `SELECT claim_id, ref_role, doc_id, version_id, chunk_ids, block_ids, page
     FROM wiki_claim_source_ref
     WHERE tenant_id = $1 AND claim_id = ANY($2)`,
    [principal.tenant_id, claimIds],
  );
  const refsByClaim = new Map<string, typeof refRows>();
  for (const r of refRows) {
    const cur = refsByClaim.get(r.claim_id) ?? [];
    cur.push(r);
    refsByClaim.set(r.claim_id, cur);
  }

  // 逐 claim 裁决（去重 doc 的 manifest/PDP 批量事实）
  const docCache = new Map<
    string,
    { manifestOk: (versionId: string) => boolean; allow: boolean }
  >();
  const docVerdict = async (docId: string) => {
    const cached = docCache.get(docId);
    if (cached) return cached;
    const facts = await deps.store.resourceFacts(principal.tenant_id, docId);
    const decision = decide(
      principal,
      { tenant_id: principal.tenant_id, doc_id: docId, action: "read" },
      facts,
    );
    const m = await getManifest(deps.pool, principal.tenant_id, docId);
    const verdict = {
      allow: decision.decision === "allow",
      manifestOk: (versionId: string) =>
        Boolean(
          m &&
          !m.blocked &&
          (m.current_version_id === versionId ||
            m.fallback_version_id === versionId),
        ),
    };
    docCache.set(docId, verdict);
    return verdict;
  };

  const visible: GatedWikiClaim[] = [];
  for (const hit of hits) {
    const claim = activeById.get(hit.claimId);
    if (!claim) continue; // OS 滞后/已失效：PG 权威拒绝
    const refs = refsByClaim.get(hit.claimId) ?? [];
    const required = refs.filter((r) => r.ref_role === "required");
    if (required.length === 0) continue; // 无必需来源 → 不可见（fail closed）
    let ok = true;
    for (const r of required) {
      const v = await docVerdict(r.doc_id);
      if (!v.allow || !v.manifestOk(r.version_id)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    visible.push({
      claim_id: hit.claimId,
      page_id: claim.page_id,
      entity_name: hit.entityId,
      text: claim.text,
      rank: hit.rank,
      title_visible: false, // 下方按页面填充
      page_title: null,
      required: required.map((r) => ({
        doc_id: r.doc_id,
        version_id: r.version_id,
        chunk_ids: r.chunk_ids,
        block_ids: r.block_ids,
        page: r.page,
      })),
    });
  }

  // 标题/摘要交集投影：principal 可见页面**全部** active claim 才可见标题
  const pageIds = [...new Set(visible.map((v) => v.page_id))];
  for (const pageId of pageIds) {
    const titleInfo = await pageTitleVisibility(
      deps,
      principal,
      pageId,
      docVerdict,
    );
    for (const v of visible) {
      if (v.page_id === pageId) {
        v.title_visible = titleInfo.visible;
        v.page_title = titleInfo.visible ? titleInfo.title : null;
      }
    }
  }
  return visible;
}

async function pageTitleVisibility(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  pageId: string,
  docVerdict: (
    docId: string,
  ) => Promise<{ allow: boolean; manifestOk: (v: string) => boolean }>,
): Promise<{ visible: boolean; title: string | null }> {
  const { rows } = await deps.pool.query<{
    title: string;
    claim_id: string;
  }>(
    `SELECT p.title, c.claim_id FROM wiki_page p
     JOIN wiki_claim c ON c.tenant_id = p.tenant_id AND c.page_id = p.page_id
     WHERE p.tenant_id = $1 AND p.page_id = $2 AND c.state = 'active'`,
    [principal.tenant_id, pageId],
  );
  if (rows.length === 0) return { visible: false, title: null };
  const { rows: refRows } = await deps.pool.query<{
    claim_id: string;
    doc_id: string;
    version_id: string;
    ref_role: string;
  }>(
    `SELECT claim_id, doc_id, version_id, ref_role FROM wiki_claim_source_ref
     WHERE tenant_id = $1 AND claim_id = ANY($2)`,
    [principal.tenant_id, rows.map((r) => r.claim_id)],
  );
  const refsByClaim = new Map<string, typeof refRows>();
  for (const r of refRows) {
    const cur = refsByClaim.get(r.claim_id) ?? [];
    cur.push(r);
    refsByClaim.set(r.claim_id, cur);
  }
  for (const row of rows) {
    const refs = (refsByClaim.get(row.claim_id) ?? []).filter(
      (r) => r.ref_role === "required",
    );
    if (refs.length === 0) return { visible: false, title: null };
    for (const r of refs) {
      const v = await docVerdict(r.doc_id);
      if (!v.allow || !v.manifestOk(r.version_id)) {
        return { visible: false, title: null };
      }
    }
  }
  return { visible: true, title: rows[0]!.title };
}

// ---------------------------------------------------------------------------
// 审核（§8.3：高风险人工审核，低风险自动发布抽样）
// ---------------------------------------------------------------------------

export interface ReviewQueueItem {
  claim_id: string;
  page_id: string;
  entity_name: string;
  text: string;
  risk: "low" | "high";
  state: string;
  created_at: string;
  sources: { doc_id: string; version_id: string; role: string }[];
}

export async function listReviewQueue(
  deps: WikiServiceDeps,
  tenantId: string,
  filter: { state?: string; limit?: number } = {},
): Promise<ReviewQueueItem[]> {
  const clauses = ["c.review_status = 'pending'", "c.tenant_id = $1"];
  const params: unknown[] = [tenantId];
  if (filter.state) {
    params.push(filter.state);
    clauses.push(`c.state = $${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 50, 200));
  const { rows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
    entity_name: string;
    text: string;
    risk: "low" | "high";
    state: string;
    created_at: Date;
    sources: { doc_id: string; version_id: string; role: string }[];
  }>(
    `SELECT c.claim_id, c.page_id, p.entity_name, c.text, c.risk, c.state,
            c.created_at,
            (SELECT json_agg(json_build_object('doc_id', r.doc_id,
                'version_id', r.version_id, 'role', r.ref_role))
             FROM wiki_claim_source_ref r
             WHERE r.tenant_id = c.tenant_id AND r.claim_id = c.claim_id) AS sources
     FROM wiki_claim c
     JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY c.risk DESC, c.created_at
     LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    claim_id: r.claim_id,
    page_id: r.page_id,
    entity_name: r.entity_name,
    text: r.text,
    risk: r.risk,
    state: r.state,
    created_at: new Date(r.created_at).toISOString(),
    sources: r.sources ?? [],
  }));
}

export async function decideClaimReview(
  deps: WikiServiceDeps,
  input: {
    tenantId: string;
    claimId: string;
    decision: "approve" | "reject";
    reviewer: string;
    note?: string;
  },
): Promise<{ state: string; page_status: string }> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      claim_id: string;
      page_id: string;
      state: string;
      review_status: string;
    }>(
      `SELECT claim_id, page_id, state, review_status FROM wiki_claim
       WHERE tenant_id = $1 AND claim_id = $2 AND review_status = 'pending'
       FOR UPDATE`,
      [input.tenantId, input.claimId],
    );
    const claim = rows[0];
    if (!claim) {
      throw new WikiReviewError("claim 不存在或不在待审核状态");
    }
    if (input.decision === "approve") {
      // approved → active（参与事实回答）；版本终审仍在查询期逐次复核
      await client.query(
        `UPDATE wiki_claim SET state = 'active', review_status = 'approved',
            invalid_reason = NULL, invalidated_at = NULL, updated_at = now()
         WHERE tenant_id = $1 AND claim_id = $2`,
        [input.tenantId, input.claimId],
      );
    } else {
      await client.query(
        `UPDATE wiki_claim SET state = 'deprecated', review_status = 'rejected',
            invalid_reason = 'review_rejected', invalidated_at = now(),
            updated_at = now()
         WHERE tenant_id = $1 AND claim_id = $2`,
        [input.tenantId, input.claimId],
      );
    }
    await client.query(
      `INSERT INTO wiki_review_decision (tenant_id, claim_id, decision, reviewer, note)
       VALUES ($1,$2,$3,$4,$5)`,
      [
        input.tenantId,
        input.claimId,
        input.decision,
        input.reviewer,
        input.note?.slice(0, 500) ?? null,
      ],
    );
    const pageStatus = await recomputePageStatus(
      client,
      input.tenantId,
      claim.page_id,
    );
    // R7：审核裁决决定 claim 可见性（权限面变更）——审计移入事务内
    // （writeSecurityAuditInTx）：写失败则裁决整体回滚，「成功响应 = 审计已落」
    await writeSecurityAuditInTx(client, {
      tenant_id: input.tenantId,
      principal_id: input.reviewer,
      action: "wiki.review.decided",
      resource_id: input.claimId,
      decision: input.decision === "approve" ? "allow" : "deny",
      reason: input.note?.slice(0, 200) ?? null,
    });
    await client.query("COMMIT");

    if (input.decision === "approve") {
      // OS 补索引（approved claim 开始参与检索）
      const doc = await buildClaimDocForIndex(
        deps,
        input.tenantId,
        input.claimId,
      );
      if (doc) await indexWikiClaims(deps.os, [doc]);
    } else {
      await deleteWikiClaims(deps.os, [input.claimId]);
    }
    deps.cache?.invalidateTenant(input.tenantId);
    return {
      state: input.decision === "approve" ? "active" : "deprecated",
      page_status: pageStatus,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function buildClaimDocForIndex(
  deps: WikiServiceDeps,
  tenantId: string,
  claimId: string,
): Promise<WikiClaimDoc | null> {
  const { rows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
    page_version: string;
    entity_name: string;
    text: string;
    codes: string[];
    risk: "low" | "high";
    security_domain: string;
    effective_from: Date | null;
    effective_to: Date | null;
  }>(
    `SELECT c.claim_id, p.page_id, p.page_version, p.entity_name, c.text,
            c.codes, c.risk, p.security_domain, v.effective_from, v.effective_to
     FROM wiki_claim c
     JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
     JOIN LATERAL (
       SELECT min(sv.effective_from) AS effective_from, max(sv.effective_to) AS effective_to
       FROM wiki_claim_source_ref r
       JOIN source_version sv ON sv.tenant_id = r.tenant_id
         AND sv.doc_id = r.doc_id AND sv.version_id = r.version_id
       WHERE r.tenant_id = c.tenant_id AND r.claim_id = c.claim_id AND r.ref_role = 'required'
     ) v ON true
     WHERE c.tenant_id = $1 AND c.claim_id = $2 AND c.state = 'active'`,
    [tenantId, claimId],
  );
  const c = rows[0];
  if (!c) return null;
  const { rows: refRows } = await deps.pool.query<{
    doc_id: string;
    version_id: string;
    chunk_ids: string[];
    block_ids: string[];
    page: number | null;
  }>(
    `SELECT doc_id, version_id, chunk_ids, block_ids, page
     FROM wiki_claim_source_ref
     WHERE tenant_id = $1 AND claim_id = $2 AND ref_role = 'required'`,
    [tenantId, claimId],
  );
  const aclTokens: string[] = [];
  for (const r of refRows) {
    const rules = await deps.store.listAcl(tenantId, r.doc_id);
    aclTokens.push(...allowTokens(rules));
  }
  return claimDoc(
    tenantId,
    c.page_id,
    Number(c.page_version),
    c.entity_name,
    c.claim_id,
    c.text,
    c.risk,
    [...new Set(aclTokens)],
    c.security_domain,
    c.effective_from ? new Date(c.effective_from) : null,
    c.effective_to ? new Date(c.effective_to) : null,
    refRows.map((r) => ({
      doc_id: r.doc_id,
      version_id: r.version_id,
      chunk_ids: r.chunk_ids,
      block_ids: r.block_ids,
      page: r.page,
    })),
  );
}

// ---------------------------------------------------------------------------
// 页面投影 / 失效视图 / 血缘（§6.3 投影；ADR-0004 管理视图）
// ---------------------------------------------------------------------------

export interface PageProjection {
  page_id: string;
  /** 交集投影：可见全部 active claim 才给实体名/标题/摘要（敏感实体名防泄露） */
  entity_name: string | null;
  security_domain: string;
  status: string;
  page_version: number;
  /** 交集投影：可见全部 active claim 才给标题/摘要（敏感实体名防泄露） */
  title: string | null;
  summary: string | null;
  title_visible: boolean;
  claims: {
    claim_id: string;
    text: string;
    sources: { doc_id: string; version_id: string; role: string }[];
  }[];
}

export async function getPageProjection(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  pageId: string,
): Promise<PageProjection | null> {
  const { rows } = await deps.pool.query<{
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: string;
    title: string;
    summary: string | null;
  }>(
    `SELECT page_id, entity_name, security_domain, status, page_version,
            title, summary
     FROM wiki_page WHERE tenant_id = $1 AND page_id = $2`,
    [principal.tenant_id, pageId],
  );
  const page = rows[0];
  if (!page) return null;
  const { rows: claimRows } = await deps.pool.query<{
    claim_id: string;
    text: string;
  }>(
    `SELECT claim_id, text FROM wiki_claim
     WHERE tenant_id = $1 AND page_id = $2 AND state = 'active'`,
    [principal.tenant_id, pageId],
  );
  const gated = await gateWikiClaims(
    deps,
    principal,
    claimRows.map((c, i) => ({
      claimId: c.claim_id,
      pageId,
      entityId: page.entity_name,
      text: c.text,
      score: 0,
      rank: i + 1,
      sourceRefs: [],
    })),
  );
  const summaryVisible =
    gated.length === claimRows.length && claimRows.length > 0;
  return {
    page_id: page.page_id,
    // 交集投影：entity_name 即标题内容，与 title/summary 同门
    entity_name: summaryVisible ? page.entity_name : null,
    security_domain: page.security_domain,
    status: page.status,
    page_version: Number(page.page_version),
    title: summaryVisible ? page.title : null,
    summary: summaryVisible ? page.summary : null,
    title_visible: summaryVisible,
    claims: gated.map((g) => ({
      claim_id: g.claim_id,
      text: g.text,
      sources: g.required.map((r) => ({
        doc_id: r.doc_id,
        version_id: r.version_id,
        role: "required",
      })),
    })),
  };
}

export interface InvalidatedClaim {
  claim_id: string;
  page_id: string;
  entity_name: string;
  state: string;
  invalid_reason: string | null;
  invalidated_at: string | null;
}

export async function listInvalidatedClaims(
  deps: WikiServiceDeps,
  tenantId: string,
  filter: { state?: string; limit?: number } = {},
): Promise<InvalidatedClaim[]> {
  const clauses = ["c.tenant_id = $1"];
  const params: unknown[] = [tenantId];
  const states = filter.state
    ? [filter.state]
    : ["stale", "conflict", "deprecated"];
  params.push(states);
  clauses.push(`c.state = ANY($${params.length})`);
  params.push(Math.min(filter.limit ?? 50, 200));
  const { rows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
    entity_name: string;
    state: string;
    invalid_reason: string | null;
    invalidated_at: Date | null;
  }>(
    `SELECT c.claim_id, c.page_id, p.entity_name, c.state, c.invalid_reason,
            c.invalidated_at
     FROM wiki_claim c
     JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY c.invalidated_at DESC NULLS LAST
     LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    claim_id: r.claim_id,
    page_id: r.page_id,
    entity_name: r.entity_name,
    state: r.state,
    invalid_reason: r.invalid_reason,
    invalidated_at: r.invalidated_at
      ? new Date(r.invalidated_at).toISOString()
      : null,
  }));
}

export interface WikiLineage {
  page: {
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: number;
    compiler: string;
  };
  claims: {
    claim_id: string;
    text: string;
    state: string;
    risk: string;
    review_status: string;
    sources: {
      doc_id: string;
      version_id: string;
      role: string;
      block_ids: string[];
      chunk_ids: string[];
      page: number | null;
    }[];
  }[];
  edges: {
    source_doc_id: string;
    source_version_id: string;
    target_type: string;
    target_id: string;
  }[];
}

export async function getPageLineage(
  deps: WikiServiceDeps,
  tenantId: string,
  pageId: string,
): Promise<WikiLineage | null> {
  const { rows } = await deps.pool.query<{
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: string;
    compiler: string;
  }>(
    `SELECT page_id, entity_name, security_domain, status, page_version, compiler
     FROM wiki_page WHERE tenant_id = $1 AND page_id = $2`,
    [tenantId, pageId],
  );
  const page = rows[0];
  if (!page) return null;
  const { rows: claimRows } = await deps.pool.query<{
    claim_id: string;
    text: string;
    state: string;
    risk: string;
    review_status: string;
    sources: WikiLineage["claims"][number]["sources"];
  }>(
    `SELECT c.claim_id, c.text, c.state, c.risk, c.review_status,
            (SELECT json_agg(json_build_object('doc_id', r.doc_id,
                'version_id', r.version_id, 'role', r.ref_role,
                'block_ids', r.block_ids, 'chunk_ids', r.chunk_ids, 'page', r.page))
             FROM wiki_claim_source_ref r
             WHERE r.tenant_id = c.tenant_id AND r.claim_id = c.claim_id) AS sources
     FROM wiki_claim c
     WHERE c.tenant_id = $1 AND c.page_id = $2
     ORDER BY c.created_at`,
    [tenantId, pageId],
  );
  const { rows: edgeRows } = await deps.pool.query<{
    source_doc_id: string;
    source_version_id: string;
    target_type: string;
    target_id: string;
  }>(
    `SELECT source_doc_id, source_version_id, target_type, target_id
     FROM wiki_dependency_edge
     WHERE tenant_id = $1 AND ((target_type = 'page' AND target_id = $2)
        OR (target_type = 'claim' AND target_id = ANY($3)))`,
    [tenantId, pageId, claimRows.map((c) => c.claim_id)],
  );
  return {
    page: {
      page_id: page.page_id,
      entity_name: page.entity_name,
      security_domain: page.security_domain,
      status: page.status,
      page_version: Number(page.page_version),
      compiler: page.compiler,
    },
    claims: claimRows.map((c) => ({
      claim_id: c.claim_id,
      text: c.text,
      state: c.state,
      risk: c.risk,
      review_status: c.review_status,
      sources: c.sources ?? [],
    })),
    edges: edgeRows,
  };
}

// ---------------------------------------------------------------------------
// outbox → wiki 任务（事件驱动编译与失效）
// ---------------------------------------------------------------------------

export async function handleVersionPublishedForWiki(
  deps: WikiServiceDeps,
  event: { tenant_id: string; payload: Record<string, unknown> },
): Promise<void> {
  const p = event.payload;
  if (!p["doc_id"] || !p["version_id"]) return;
  await enqueueJob(deps.pool, {
    tenant_id: event.tenant_id,
    job_type: "wiki_compile_doc",
    idempotency_key: `wiki:${p["doc_id"]}/${p["version_id"]}:${WIKI_PIPELINE_VERSION}`,
    priority: 4,
    payload: {
      tenant_id: event.tenant_id,
      doc_id: String(p["doc_id"]),
      version_id: String(p["version_id"]),
    },
  });
}

export async function handleDocumentTombstonedForWiki(
  deps: WikiServiceDeps,
  event: { tenant_id: string; payload: Record<string, unknown> },
): Promise<void> {
  const p = event.payload;
  if (!p["doc_id"]) return;
  await enqueueJob(deps.pool, {
    tenant_id: event.tenant_id,
    job_type: "wiki_invalidate_doc",
    idempotency_key: `wiki-invalidate:${p["doc_id"]}:${randomUUID().slice(0, 8)}`,
    priority: 1,
    payload: {
      tenant_id: event.tenant_id,
      doc_id: String(p["doc_id"]),
      reason: String(p["reason"] ?? "document_deleted"),
    },
  });
}

export async function handleVersionRetiredForWiki(
  deps: WikiServiceDeps,
  event: { tenant_id: string; payload: Record<string, unknown> },
): Promise<void> {
  const p = event.payload;
  if (!p["doc_id"] || !p["version_id"]) return;
  await enqueueJob(deps.pool, {
    tenant_id: event.tenant_id,
    job_type: "wiki_invalidate_version",
    idempotency_key: `wiki-invalidate:${p["doc_id"]}/${p["version_id"]}:${randomUUID().slice(0, 8)}`,
    priority: 1,
    payload: {
      tenant_id: event.tenant_id,
      doc_id: String(p["doc_id"]),
      version_id: String(p["version_id"]),
      reason: String(p["reason"] ?? "version_retired"),
    },
  });
}

export async function handleAclReplacedForWiki(
  deps: WikiServiceDeps,
  event: { tenant_id: string; payload: Record<string, unknown> },
): Promise<void> {
  const p = event.payload;
  if (!p["doc_id"]) return;
  await enqueueJob(deps.pool, {
    tenant_id: event.tenant_id,
    job_type: "wiki_recheck_acl",
    idempotency_key: `wiki-acl:${p["doc_id"]}:${new Date().toISOString().slice(0, 14)}`,
    priority: 2,
    payload: {
      tenant_id: event.tenant_id,
      doc_id: String(p["doc_id"]),
    },
  });
}

/** 管理端手动重编（POST /wiki/recompile）：指定文档或全量已发布版本 */
export async function enqueueWikiRecompile(
  deps: WikiServiceDeps,
  tenantId: string,
  docId?: string,
): Promise<number> {
  if (docId) {
    const { rows } = await deps.pool.query<{ version_id: string }>(
      `SELECT version_id FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2 AND status = 'published'`,
      [tenantId, docId],
    );
    for (const r of rows) {
      await enqueueJob(deps.pool, {
        tenant_id: tenantId,
        job_type: "wiki_compile_doc",
        idempotency_key: `wiki:${docId}/${r.version_id}:${WIKI_PIPELINE_VERSION}:recompile:${Date.now()}`,
        priority: 4,
        payload: {
          tenant_id: tenantId,
          doc_id: docId,
          version_id: r.version_id,
        },
      });
    }
    return rows.length;
  }
  const { rows } = await deps.pool.query<{
    doc_id: string;
    version_id: string;
  }>(
    `SELECT doc_id, version_id FROM source_version
     WHERE tenant_id = $1 AND status = 'published'`,
    [tenantId],
  );
  for (const r of rows) {
    await enqueueJob(deps.pool, {
      tenant_id: tenantId,
      job_type: "wiki_compile_doc",
      idempotency_key: `wiki:${r.doc_id}/${r.version_id}:${WIKI_PIPELINE_VERSION}:recompile:${Date.now()}`,
      priority: 4,
      payload: {
        tenant_id: tenantId,
        doc_id: r.doc_id,
        version_id: r.version_id,
      },
    });
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// 用户侧页面列表（投影：仅含 ≥1 可见 claim 的页面；标题按交集投影）
// ---------------------------------------------------------------------------

export interface UserWikiPageItem {
  page_id: string;
  /** 交集投影：与 title 同门（entity_name 即标题内容，防敏感实体名借元数据泄露） */
  entity_name: string | null;
  security_domain: string;
  status: string;
  page_version: number;
  title: string | null;
  visible_claims: number;
  total_active_claims: number;
}

export async function listPagesForUser(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  filter: { q?: string; limit?: number } = {},
): Promise<UserWikiPageItem[]> {
  const clauses = ["p.tenant_id = $1", "p.status <> 'deprecated'"];
  const params: unknown[] = [principal.tenant_id];
  if (filter.q) {
    // N6：通配符转义（与 recycle/governance 统一）——用户输入 %/_ 只按字面匹配
    params.push(`%${filter.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    clauses.push(`p.entity_name ILIKE $${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 30, 100));
  const { rows } = await deps.pool.query<{
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: string;
    title: string;
  }>(
    `SELECT p.page_id, p.entity_name, p.security_domain, p.status,
            p.page_version, p.title
     FROM wiki_page p
     WHERE ${clauses.join(" AND ")}
     ORDER BY p.updated_at DESC
     LIMIT $${params.length}`,
    params,
  );
  if (rows.length === 0) return [];
  const pageIds = rows.map((r) => r.page_id);
  const { rows: claimRows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
  }>(
    `SELECT claim_id, page_id FROM wiki_claim
     WHERE tenant_id = $1 AND page_id = ANY($2) AND state = 'active'`,
    [principal.tenant_id, pageIds],
  );
  const { rows: refRows } = await deps.pool.query<{
    claim_id: string;
    ref_role: string;
    doc_id: string;
    version_id: string;
  }>(
    `SELECT claim_id, ref_role, doc_id, version_id FROM wiki_claim_source_ref
     WHERE tenant_id = $1 AND claim_id = ANY($2)`,
    [principal.tenant_id, claimRows.map((c) => c.claim_id)],
  );
  const refsByClaim = new Map<string, typeof refRows>();
  for (const r of refRows) {
    const cur = refsByClaim.get(r.claim_id) ?? [];
    cur.push(r);
    refsByClaim.set(r.claim_id, cur);
  }
  const docCache = new Map<
    string,
    { manifestOk: (versionId: string) => boolean; allow: boolean }
  >();
  const docVerdict = async (docId: string) => {
    const cached = docCache.get(docId);
    if (cached) return cached;
    const facts = await deps.store.resourceFacts(principal.tenant_id, docId);
    const decision = decide(
      principal,
      { tenant_id: principal.tenant_id, doc_id: docId, action: "read" },
      facts,
    );
    const m = await getManifest(deps.pool, principal.tenant_id, docId);
    const verdict = {
      allow: decision.decision === "allow",
      manifestOk: (versionId: string) =>
        Boolean(
          m &&
          !m.blocked &&
          (m.current_version_id === versionId ||
            m.fallback_version_id === versionId),
        ),
    };
    docCache.set(docId, verdict);
    return verdict;
  };
  const claimsByPage = new Map<string, typeof claimRows>();
  for (const c of claimRows) {
    const cur = claimsByPage.get(c.page_id) ?? [];
    cur.push(c);
    claimsByPage.set(c.page_id, cur);
  }
  const out: UserWikiPageItem[] = [];
  for (const page of rows) {
    const claims = claimsByPage.get(page.page_id) ?? [];
    let visible = 0;
    for (const c of claims) {
      const refs = (refsByClaim.get(c.claim_id) ?? []).filter(
        (r) => r.ref_role === "required",
      );
      if (refs.length === 0) continue;
      let ok = true;
      for (const r of refs) {
        const v = await docVerdict(r.doc_id);
        if (!v.allow || !v.manifestOk(r.version_id)) {
          ok = false;
          break;
        }
      }
      if (ok) visible += 1;
    }
    if (visible === 0) continue; // 页面零可见 claim → 整页不可见（含标题）
    // 交集投影：entity_name 即标题内容，与 title 同门（防敏感实体名借元数据泄露）
    const allVisible = visible === claims.length && claims.length > 0;
    out.push({
      page_id: page.page_id,
      entity_name: allVisible ? page.entity_name : null,
      security_domain: page.security_domain,
      status: page.status,
      page_version: Number(page.page_version),
      title: allVisible ? page.title : null,
      visible_claims: visible,
      total_active_claims: claims.length,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 管理列表（页面清单；含状态过滤与 claim 计数）
// ---------------------------------------------------------------------------

export interface WikiPageListItem {
  page_id: string;
  entity_name: string;
  security_domain: string;
  status: string;
  page_version: number;
  review_status: string;
  compiler: string;
  updated_at: string;
  claim_counts: {
    active: number;
    stale: number;
    conflict: number;
    deprecated: number;
    draft: number;
  };
}

export async function listWikiPages(
  deps: WikiServiceDeps,
  tenantId: string,
  filter: { status?: string; q?: string; limit?: number } = {},
): Promise<WikiPageListItem[]> {
  const clauses = ["p.tenant_id = $1"];
  const params: unknown[] = [tenantId];
  if (filter.status) {
    params.push(filter.status);
    clauses.push(`p.status = $${params.length}`);
  }
  if (filter.q) {
    // N6：通配符转义（与 recycle/governance 统一）——用户输入 %/_ 只按字面匹配
    params.push(`%${filter.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    clauses.push(`p.entity_name ILIKE $${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 100, 300));
  const { rows } = await deps.pool.query<{
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: string;
    review_status: string;
    compiler: string;
    updated_at: Date;
    active: string;
    stale: string;
    conflict: string;
    deprecated: string;
    draft: string;
  }>(
    `SELECT p.page_id, p.entity_name, p.security_domain, p.status,
            p.page_version, p.review_status, p.compiler, p.updated_at,
            COUNT(c.claim_id) FILTER (WHERE c.state = 'active') AS active,
            COUNT(c.claim_id) FILTER (WHERE c.state = 'stale') AS stale,
            COUNT(c.claim_id) FILTER (WHERE c.state = 'conflict') AS conflict,
            COUNT(c.claim_id) FILTER (WHERE c.state = 'deprecated') AS deprecated,
            COUNT(c.claim_id) FILTER (WHERE c.state = 'draft') AS draft
     FROM wiki_page p
     LEFT JOIN wiki_claim c ON c.tenant_id = p.tenant_id AND c.page_id = p.page_id
     WHERE ${clauses.join(" AND ")}
     GROUP BY p.page_id, p.entity_name, p.security_domain, p.status,
              p.page_version, p.review_status, p.compiler, p.updated_at
     ORDER BY p.updated_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    page_id: r.page_id,
    entity_name: r.entity_name,
    security_domain: r.security_domain,
    status: r.status,
    page_version: Number(r.page_version),
    review_status: r.review_status,
    compiler: r.compiler,
    updated_at: new Date(r.updated_at).toISOString(),
    claim_counts: {
      active: Number(r.active),
      stale: Number(r.stale),
      conflict: Number(r.conflict),
      deprecated: Number(r.deprecated),
      draft: Number(r.draft),
    },
  }));
}

// ---------------------------------------------------------------------------
// P1-10 ③：Wiki 图（文档 ↔ 知识页溯源图 + 知识页 ↔ 知识页知识关系图）
// 用户侧只读聚合，节点/边逐条 PDP + manifest 过滤
// ---------------------------------------------------------------------------

export interface WikiGraphDocNode {
  doc_id: string;
  /** 文档可见时的原始文件名（不可见文档整节点不出图） */
  filename: string | null;
  claim_count: number;
}

export interface WikiGraphPageNode {
  page_id: string;
  /** 交集投影标题（页面含不可见 claim 时为 null） */
  title: string | null;
  entity_name: string | null;
  visible_claims: number;
}

export interface WikiGraphEdge {
  doc_id: string;
  page_id: string;
  weight: number;
}

export interface WikiGraphView {
  docs: WikiGraphDocNode[];
  pages: WikiGraphPageNode[];
  edges: WikiGraphEdge[];
}

export interface WikiKnowledgeGraphNode {
  page_id: string;
  /** 交集投影标题（页面含不可见 claim 时为 null） */
  title: string | null;
  entity_name: string | null;
  page_type: string;
  visible_claims: number;
}

export interface WikiKnowledgeGraphEdge {
  source: string;
  target: string;
  relation: WikiRelationKind;
  weight: number;
}

export interface WikiKnowledgeGraphView {
  nodes: WikiKnowledgeGraphNode[];
  edges: WikiKnowledgeGraphEdge[];
}

interface VisibleWikiCorePage {
  page_id: string;
  entity_name: string | null;
  title: string | null;
  page_type: string;
  visible_claims: number;
}

interface VisibleWikiCoreClaim {
  claim_id: string;
  page_id: string;
  text: string;
  codes: string[];
}

interface VisibleWikiCore {
  pages: VisibleWikiCorePage[];
  claims: VisibleWikiCoreClaim[];
  docs: WikiGraphDocNode[];
  docPageEdges: WikiGraphEdge[];
}

/**
 * 可见性底座（两个图共用，统一口径，避免投影逻辑漂移）：
 * - 文档可见 = PDP decide read allow + manifest 未 blocked + 引用版本是
 *   current/fallback（三道门无豁免，与 listPagesForUser 同口径）；
 * - claim 可见 = 全部 required 来源可见（无 required 时按全部 refs，fail closed）；
 * - 页面标题/entity_name = 全部 active claim 可见才投影（交集投影）；
 * - 文档节点与溯源边只取「该 ref 自身可见」的行——不可见文档整节点/整边消失。
 */
async function collectVisibleWikiGraph(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
): Promise<VisibleWikiCore> {
  // 1. claim 级聚合：page → 来源文档 → 引用数（join active claim + ref）
  const { rows: rawRows } = await deps.pool.query<{
    page_id: string;
    entity_name: string | null;
    page_type: string;
    doc_id: string;
    filename: string | null;
  }>(
    `SELECT c.page_id, p.entity_name, p.page_type, r.doc_id, v.original_filename
       FROM wiki_claim c
       JOIN wiki_claim_source_ref r
         ON r.tenant_id = c.tenant_id AND r.claim_id = c.claim_id
       JOIN wiki_page p ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
       LEFT JOIN source_version v
         ON v.tenant_id = r.tenant_id AND v.doc_id = r.doc_id
        AND v.version_id = r.version_id
      WHERE c.tenant_id = $1 AND c.state = 'active'
        AND p.status <> 'deprecated'`,
    [principal.tenant_id],
  );
  if (rawRows.length === 0) {
    return { pages: [], claims: [], docs: [], docPageEdges: [] };
  }

  // 2. 文档可见性批量判定（PDP decide + manifest 终审）。
  const docIds = [...new Set(rawRows.map((r) => r.doc_id))];
  const facts = await deps.store.resourceFactsBatch(
    principal.tenant_id,
    docIds,
  );
  const { rows: manifestRows } = await deps.pool.query<{
    doc_id: string;
    current_version_id: string | null;
    fallback_version_id: string | null;
    blocked: boolean;
  }>(
    `SELECT doc_id, current_version_id, fallback_version_id, blocked
       FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [principal.tenant_id, docIds],
  );
  const manifestByDoc = new Map(manifestRows.map((m) => [m.doc_id, m]));
  const docVerdict = (docId: string, versionId: string): boolean => {
    const f = facts.get(docId);
    const d = f
      ? decide(
          principal,
          { tenant_id: principal.tenant_id, doc_id: docId, action: "read" },
          f,
        )
      : null;
    if (!d || d.decision !== "allow") return false;
    const m = manifestByDoc.get(docId);
    return Boolean(
      m &&
      !m.blocked &&
      (m.current_version_id === versionId ||
        m.fallback_version_id === versionId),
    );
  };

  // 3. claim 级可见性（与 gateWikiClaims 同语义）；顺带取 text/codes 供
  //    知识关系推导（只用于服务端计算，响应不回传原文/编号原值）。
  //    计数按 claim 去重（R11 口径修正：claim×ref join 行不得当 claim 数）。
  const { rows: claimRefRows } = await deps.pool.query<{
    claim_id: string;
    page_id: string;
    text: string;
    codes: string[];
    ref_role: string;
    doc_id: string;
    version_id: string;
  }>(
    `SELECT r.claim_id, c.page_id, c.text, c.codes,
            r.ref_role, r.doc_id, r.version_id
       FROM wiki_claim_source_ref r
       JOIN wiki_claim c
         ON c.tenant_id = r.tenant_id AND c.claim_id = r.claim_id
       JOIN wiki_page p
         ON p.tenant_id = c.tenant_id AND p.page_id = c.page_id
      WHERE r.tenant_id = $1 AND c.state = 'active'
        AND p.status <> 'deprecated'`,
    [principal.tenant_id],
  );
  const refsByClaim = new Map<
    string,
    {
      ref_role: string;
      doc_id: string;
      version_id: string;
      visible: boolean;
    }[]
  >();
  const pageOfClaim = new Map<string, string>();
  const textOfClaim = new Map<string, string>();
  const codesOfClaim = new Map<string, string[]>();
  for (const r of claimRefRows) {
    const cur = refsByClaim.get(r.claim_id) ?? [];
    cur.push({
      ref_role: r.ref_role,
      doc_id: r.doc_id,
      version_id: r.version_id,
      visible: docVerdict(r.doc_id, r.version_id),
    });
    refsByClaim.set(r.claim_id, cur);
    pageOfClaim.set(r.claim_id, r.page_id);
    textOfClaim.set(r.claim_id, r.text);
    codesOfClaim.set(r.claim_id, r.codes ?? []);
  }
  const claimVisible = new Map<string, boolean>();
  for (const [claimId, refs] of refsByClaim) {
    const required = refs.filter((r) => r.ref_role === "required");
    const need = required.length > 0 ? required : refs;
    claimVisible.set(claimId, need.length > 0 && need.every((r) => r.visible));
  }

  // 4. 页面聚合：active claim 总数（去重）+ 可见 claim 数 + 交集投影标题
  const pageTotalClaims = new Map<string, number>();
  const pageVisibleClaims = new Map<string, number>();
  const entityByPage = new Map<string, string | null>();
  const pageTypeByPage = new Map<string, string>();
  for (const r of rawRows) {
    if (!entityByPage.has(r.page_id))
      entityByPage.set(r.page_id, r.entity_name);
    if (!pageTypeByPage.has(r.page_id))
      pageTypeByPage.set(r.page_id, r.page_type);
  }
  for (const [claimId, pageId] of pageOfClaim) {
    pageTotalClaims.set(pageId, (pageTotalClaims.get(pageId) ?? 0) + 1);
    if (claimVisible.get(claimId)) {
      pageVisibleClaims.set(pageId, (pageVisibleClaims.get(pageId) ?? 0) + 1);
    }
  }
  const pages: VisibleWikiCorePage[] = [...pageTotalClaims.keys()]
    .map((pageId) => {
      const vis = pageVisibleClaims.get(pageId) ?? 0;
      const total = pageTotalClaims.get(pageId) ?? 0;
      const allVisible = vis >= total && total > 0;
      const entityName = allVisible ? (entityByPage.get(pageId) ?? null) : null;
      return {
        page_id: pageId,
        entity_name: entityName,
        title: entityName,
        page_type: pageTypeByPage.get(pageId) ?? "concept",
        visible_claims: vis,
      };
    })
    .filter((p) => p.visible_claims > 0);

  // 5. 可见 claim 明细（供关系推导；仅可见 claim 进入）
  const claims: VisibleWikiCoreClaim[] = [];
  for (const [claimId, visible] of claimVisible) {
    if (!visible) continue;
    const pageId = pageOfClaim.get(claimId);
    if (!pageId) continue;
    claims.push({
      claim_id: claimId,
      page_id: pageId,
      text: textOfClaim.get(claimId) ?? "",
      codes: codesOfClaim.get(claimId) ?? [],
    });
  }

  // 6. 文档节点与溯源边：只取该 ref 自身通过 docVerdict 的行
  const edgeCount = new Map<string, number>(); // `${doc}|${page}` → weight（可见 ref 行数）
  const docClaimCount = new Map<string, Set<string>>(); // doc → 可见 claim 集合
  const filenameByDoc = new Map<string, string | null>();
  for (const r of rawRows) {
    // 非空文件名优先（同 doc 多版本行时，null 不覆盖有值）
    if (r.filename) {
      filenameByDoc.set(r.doc_id, r.filename);
    } else if (!filenameByDoc.has(r.doc_id)) {
      filenameByDoc.set(r.doc_id, null);
    }
  }
  for (const [claimId, refs] of refsByClaim) {
    if (!claimVisible.get(claimId)) continue;
    const pageId = pageOfClaim.get(claimId);
    if (!pageId) continue;
    for (const ref of refs) {
      if (!ref.visible) continue;
      const key = `${ref.doc_id}|${pageId}`;
      edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
      const set = docClaimCount.get(ref.doc_id) ?? new Set<string>();
      set.add(claimId);
      docClaimCount.set(ref.doc_id, set);
    }
  }
  const docs: WikiGraphDocNode[] = [...docClaimCount.entries()].map(
    ([doc_id, claimIds]) => ({
      doc_id,
      filename: filenameByDoc.get(doc_id) ?? null,
      claim_count: claimIds.size,
    }),
  );
  const docPageEdges: WikiGraphEdge[] = [...edgeCount.entries()].map(
    ([key, weight]) => {
      const sep = key.indexOf("|");
      return {
        doc_id: key.slice(0, sep),
        page_id: key.slice(sep + 1),
        weight,
      };
    },
  );

  return { pages, claims, docs, docPageEdges };
}

/**
 * 二部图聚合：文档 →（经 wiki_claim_source_ref）→ claim → page。
 * PDP 过滤纪律（与 listPagesForUser/gateWikiClaims 同口径）：
 * - 文档节点：decide read 判定 allow 才出图（不可见文档整个消失，含其全部边）
 * - 页面节点：active claim 至少一条（其来源文档全部可见）才出图
 * - 标题：页面全部 active claim 可见才给 title/entity_name（交集投影）
 * 上限：文档按边数取 top N（防大租户全量渲染卡死），页面同取 top N。
 */
export async function getWikiGraphForUser(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  opts: { maxDocs?: number; maxPages?: number } = {},
): Promise<WikiGraphView> {
  const maxDocs = Math.min(opts.maxDocs ?? 40, 100);
  const maxPages = Math.min(opts.maxPages ?? 40, 100);
  const core = await collectVisibleWikiGraph(deps, principal);

  const docs = [...core.docs]
    .sort(
      (a, b) =>
        b.claim_count - a.claim_count || a.doc_id.localeCompare(b.doc_id),
    )
    .slice(0, maxDocs);
  const pages = [...core.pages]
    .sort(
      (a, b) =>
        b.visible_claims - a.visible_claims ||
        a.page_id.localeCompare(b.page_id),
    )
    .slice(0, maxPages)
    .map((p) => ({
      page_id: p.page_id,
      title: p.title,
      entity_name: p.entity_name,
      visible_claims: p.visible_claims,
    }));
  const pageIdsInGraph = new Set(pages.map((p) => p.page_id));
  const docIdsInGraph = new Set(docs.map((d) => d.doc_id));
  const edges = core.docPageEdges
    .filter((e) => pageIdsInGraph.has(e.page_id) && docIdsInGraph.has(e.doc_id))
    .sort(
      (a, b) =>
        a.doc_id.localeCompare(b.doc_id) || a.page_id.localeCompare(b.page_id),
    );
  return { docs, pages, edges };
}

/**
 * 知识关系图（用户侧只读）：节点 = 知识页（实体/概念/主题），边 = 页面间关系
 * （claim 文本提及 / 共享标识型编号，见 wikiRelations.ts）。
 * 安全口径与溯源图一致：页面标题交集投影；关系只在完全可见的页面之间推导，
 * 部分可见页面不出边；响应只含 id/类型/权重，不含 claim 文本与编号原文。
 * 上限按关系度数优先截取前 N 个页面，避免大租户全量渲染卡死。
 */
export async function getWikiKnowledgeGraphForUser(
  deps: WikiServiceDeps,
  principal: PrincipalContext,
  opts: { maxPages?: number } = {},
): Promise<WikiKnowledgeGraphView> {
  const maxPages = Math.min(Math.max(1, opts.maxPages ?? 60), 100);
  const core = await collectVisibleWikiGraph(deps, principal);
  if (core.pages.length === 0) return { nodes: [], edges: [] };
  const graph = buildWikiRelations(
    core.pages.map((p) => ({
      page_id: p.page_id,
      entity_name: p.entity_name,
      page_type: p.page_type,
      visible_claims: p.visible_claims,
    })),
    core.claims,
  );
  const selected = selectWikiRelationGraph(graph, maxPages);
  return {
    nodes: selected.nodes,
    edges: selected.edges as WikiKnowledgeGraphEdge[],
  };
}
