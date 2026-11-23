/**
 * OpenAI 兼容生成适配器（设计 §7.5 + 计划 Step 6.6，ADR-0004）。
 * - DeterministicMockGenerator：CI/缺省路径——抽取式 mock（从证据中选与问题
 *   重叠度最高的句子作 claim），只用于验证链路/引用/权限，不宣称语义质量
 * - OpenAICompatibleGenerator：POST {base}/v1/chat/completions（JSON 输出），
 *   真实 provider 经 GENERATION_* 环境变量配置；失败 fail closed（调用方拒答，
 *   不降级到拼凑答案）
 * - 生成只产出「结构化草稿」：claims + evidence_ids + coverage + 冲突/缺口建议；
 *   最终答案由 queryService 的确定性校验（verify.ts + PDP + manifest）渲染
 */
import { assertEgressAllowed, EgressDeniedError } from "@kb/policy";
import { tokenize } from "@kb/retrieval";
import { GENERATION_PIPELINE_VERSION } from "./generationVersion.js";

export interface DraftClaim {
  text: string;
  evidence_ids: string[];
}

export interface GenerationDraft {
  claims: DraftClaim[];
  coverage: "complete" | "partial" | "none";
  /** 模型自报值，仅作参考——不可直接信任（设计 §7.5），以代码校验为准 */
  self_reported_coverage: "complete" | "partial" | "none";
  conflicts: { description: string; evidence_ids: string[] }[];
  missing_evidence: string[];
  /** Step 11：usage 透传（真实 provider 填充；mock 无 → undefined）。
   *  仅用于评测/观测计量，不参与任何授权或答案校验 */
  usage?: { input_tokens: number; output_tokens: number };
}

export interface GenerationInput {
  question: string;
  evidences: {
    evidence_id: string;
    text: string;
    context_prefix: string;
    doc_title: string;
    section_path: string;
  }[];
}

export interface GenerationProvider {
  readonly model: string;
  generate(input: GenerationInput): Promise<GenerationDraft>;
}

export class GenerationError extends Error {}

// ---------------------------------------------------------------------------
// 确定性 mock（抽取式；同输入必得同输出）
// ---------------------------------------------------------------------------

/** 分句（中英标点） */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[。！？；!?;\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
}

function overlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const set = new Set(b);
  const hits = a.filter((t) => set.has(t)).length;
  return hits / Math.max(a.length, b.length);
}

function termsOf(text: string): string[] {
  // 复用 embedding 分词（CJK 单字/bigram + 拉丁词）：连续中文整串 token 无法与
  // 证据句子产生重叠，会导致 mock 生成器永远选不出 claim
  return [...new Set(tokenize(text))];
}

export class DeterministicMockGenerator implements GenerationProvider {
  readonly model = `deterministic-mock-v1(${GENERATION_PIPELINE_VERSION})`;

  async generate(input: GenerationInput): Promise<GenerationDraft> {
    const qTerms = termsOf(input.question);
    const claims: DraftClaim[] = [];
    for (const ev of input.evidences) {
      let best = { text: "", score: -1 };
      for (const s of sentences(`${ev.context_prefix}\n${ev.text}`)) {
        const score = overlap(qTerms, termsOf(s));
        if (score > best.score) {
          best = { text: s, score };
        }
      }
      // 只对与问题有词法重叠的句子成 claim（mock 的保守策略：宁缺勿错）
      if (best.score > 0 && best.text.length > 0) {
        claims.push({ text: best.text, evidence_ids: [ev.evidence_id] });
      }
    }
    const coverage = claims.length > 0 ? "complete" : "none";
    return {
      claims,
      coverage,
      self_reported_coverage: coverage,
      conflicts: [],
      missing_evidence:
        claims.length === 0 ? ["未找到与问题相关的证据句子"] : [],
    };
  }
}

// ---------------------------------------------------------------------------
// OpenAI 兼容 provider（真实模型经环境变量接入；JSON 输出）
// ---------------------------------------------------------------------------

export interface OpenAIGeneratorOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

const SYSTEM_PROMPT = `你是企业知识库的问答助手。只依据给定的证据回答，输出严格 JSON：
{"claims":[{"text":"...","evidence_ids":["ev:..."]}],"coverage":"complete|partial|none","conflicts":[{"description":"...","evidence_ids":["ev:..."]}],"missing_evidence":["..."]}
规则：
1. 每条 claim 必须携带支撑它的 evidence_id（只能使用输入中出现的 id）
2. 不得使用证据之外的知识；证据不足时 coverage 用 partial 或 none 并在 missing_evidence 说明缺口
3. 证据之间存在矛盾时写入 conflicts，不得自行裁决
4. 不输出 JSON 以外的任何内容`;

export class OpenAICompatibleGenerator implements GenerationProvider {
  readonly model: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: OpenAIGeneratorOptions) {
    this.model = opts.model;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  async generate(input: GenerationInput): Promise<GenerationDraft> {
    const user = [
      `问题：${input.question}`,
      "",
      "证据（evidence_id｜标题｜章节｜正文）：",
      ...input.evidences.map(
        (e) =>
          `${e.evidence_id}｜${e.doc_title}｜${e.section_path}\n${e.context_prefix}\n${e.text}`,
      ),
    ].join("\n");
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/v1/chat/completions`;
    // H2 出网白名单：user prompt 含证据全文，公网主机必须显式授权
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
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: user },
          ],
          temperature: 0,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof EgressDeniedError) throw err;
      throw new GenerationError(
        `生成端点不可达（fail closed）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      // H2 脱敏：provider 错误体不进异常消息（可能回显 prompt 片段）
      throw new GenerationError(
        `生成端点返回 ${res.status}（fail closed；响应体已丢弃）`,
      );
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new GenerationError("生成响应缺少 choices[0].message.content");
    }
    const draft = parseDraft(content, this.model);
    // Step 11：usage 透传（评测计量；prompt/completion 全为数字才采信）
    if (
      typeof json.usage?.prompt_tokens === "number" &&
      typeof json.usage?.completion_tokens === "number"
    ) {
      draft.usage = {
        input_tokens: json.usage.prompt_tokens,
        output_tokens: json.usage.completion_tokens,
      };
    }
    return draft;
  }
}

/** 解析并**收窄**模型输出（未知字段丢弃；非法结构 fail closed） */
export function parseDraft(content: string, model: string): GenerationDraft {
  let parsed: unknown;
  try {
    // 容错：部分实现会包 ```json 围栏
    const stripped = content
      .replace(/^```(?:json)?\s*/m, "")
      .replace(/\s*```$/m, "");
    parsed = JSON.parse(stripped);
  } catch {
    throw new GenerationError(`生成输出不是合法 JSON（fail closed）: ${model}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj["claims"])) {
    throw new GenerationError("生成输出缺少 claims 数组（fail closed）");
  }
  const claims: DraftClaim[] = [];
  for (const c of obj["claims"]) {
    if (!c || typeof c !== "object") continue;
    const text = (c as Record<string, unknown>)["text"];
    const ids = (c as Record<string, unknown>)["evidence_ids"];
    if (typeof text === "string" && text.trim() && Array.isArray(ids)) {
      const evidenceIds = ids.filter(
        (id): id is string => typeof id === "string",
      );
      claims.push({ text: text.trim(), evidence_ids: evidenceIds });
    }
  }
  const coverageRaw = obj["coverage"];
  const coverage =
    coverageRaw === "complete" ||
    coverageRaw === "partial" ||
    coverageRaw === "none"
      ? coverageRaw
      : claims.length > 0
        ? "partial"
        : "none";
  const conflicts: GenerationDraft["conflicts"] = [];
  if (Array.isArray(obj["conflicts"])) {
    for (const c of obj["conflicts"]) {
      if (!c || typeof c !== "object") continue;
      const desc = (c as Record<string, unknown>)["description"];
      const ids = (c as Record<string, unknown>)["evidence_ids"];
      if (typeof desc === "string" && desc.trim() && Array.isArray(ids)) {
        conflicts.push({
          description: desc.trim(),
          evidence_ids: ids.filter(
            (id): id is string => typeof id === "string",
          ),
        });
      }
    }
  }
  const missing = Array.isArray(obj["missing_evidence"])
    ? obj["missing_evidence"].filter((m): m is string => typeof m === "string")
    : [];
  return {
    claims,
    coverage,
    self_reported_coverage: coverage,
    conflicts,
    missing_evidence: missing,
  };
}

/** 按配置构造 provider；openai 配置不完整时抛错（fail closed，不静默换 mock） */
export function buildGenerator(config: {
  provider: string;
  model?: string;
}): GenerationProvider {
  if (config.provider === "mock") {
    return new DeterministicMockGenerator();
  }
  if (config.provider === "openai") {
    const baseUrl = process.env["GENERATION_BASE_URL"];
    const apiKey = process.env["GENERATION_API_KEY"];
    const model = config.model ?? process.env["GENERATION_MODEL"];
    if (!baseUrl || !apiKey || !model) {
      throw new GenerationError(
        "GENERATION_BASE_URL/GENERATION_API_KEY/GENERATION_MODEL 未配置（openai provider fail closed）",
      );
    }
    return new OpenAICompatibleGenerator({
      baseUrl,
      apiKey,
      model,
      // 思考模型（reasoning 计入 completion）需要更长超时；缺省 60s
      timeoutMs: Number(process.env["GENERATION_TIMEOUT_MS"]) || undefined,
    });
  }
  throw new GenerationError(`未知生成 provider: ${config.provider}`);
}

/** 环境驱动配置（缺省确定性 mock） */
export function generationConfigFromEnv(): {
  provider: string;
  model?: string;
} {
  const provider = process.env["GENERATION_PROVIDER"] ?? "mock";
  return { provider, model: process.env["GENERATION_MODEL"] };
}
