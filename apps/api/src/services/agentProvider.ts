/**
 * 确定性 mock Agent 网关（缺省路径；与 Step 6 DeterministicMockGenerator
 * 同基线：只验证链路/权限/引用，不宣称语义质量）。
 * 行为完全由 transcript 决定（可重放、无随机）：
 * 1) 第 1 次调用（transcript 只有 system+user）：提议 search_raw(问题)；
 * 2) 第 2 次调用（已有 search_raw 结果）：若工具面含 search_wiki，再提议
 *    search_wiki(问题)；否则直接终局；
 * 3) 终局（或被要求 tools=[] 降级）：从 transcript 的工具结果中抽取与问题
 *    有词法重叠的句子作 claims（引用其 evidence_id），输出严格 JSON。
 */
import { createHash } from "node:crypto";
import type { ModelCallRequest, ModelCallResponse } from "@kb/agent-harness";
import type { ModelGateway } from "@kb/agent-harness";
import { profileFromConfig } from "@kb/agent-harness";
import { tokenize } from "@kb/retrieval";

interface ToolResultItem {
  evidence_id: string;
  excerpt: string;
}

/** 从 transcript 的 tool 消息里抽取证据条目（evidence_id + 摘录） */
function collectEvidenceFromTranscript(
  transcript: ModelCallRequest["transcript"],
): ToolResultItem[] {
  const items: ToolResultItem[] = [];
  for (const m of transcript) {
    if (m.role !== "tool") continue;
    try {
      const parsed = JSON.parse(m.content) as {
        ok?: boolean;
        result?: { results?: { evidence_id?: string; excerpt?: string }[] };
      };
      for (const r of parsed.result?.results ?? []) {
        if (
          typeof r.evidence_id === "string" &&
          typeof r.excerpt === "string"
        ) {
          items.push({ evidence_id: r.evidence_id, excerpt: r.excerpt });
        }
      }
    } catch {
      // 非法 JSON 的工具结果直接忽略（harness 已回写结构化拒绝）
    }
  }
  return items;
}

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

/** 协议层 user 消息带“问题：”前缀；抽取时先剥离，避免“问题”二字误命中任意文档 */
function stripQuestionPrefix(text: string): string {
  return text.replace(/^\s*问题[：:]\s*/, "");
}

/**
 * 内容词：去掉单字 CJK，只保留 bigram 与拉丁词。
 * 单字（如“的/是/问/题”）几乎命中所有文档，会让 mock 把无关证据当答案。
 */
function contentTerms(text: string): string[] {
  return [...new Set(tokenize(text))].filter((t) => t.length >= 2);
}

function extractiveFinal(
  question: string,
  transcript: ModelCallRequest["transcript"],
): string {
  const qTerms = contentTerms(stripQuestionPrefix(question));
  const claims: { text: string; evidence_ids: string[] }[] = [];
  for (const ev of collectEvidenceFromTranscript(transcript)) {
    let best = { text: "", score: 0 };
    for (const s of sentences(ev.excerpt)) {
      const score = overlap(qTerms, contentTerms(s));
      if (score > best.score) best = { text: s, score };
    }
    if (best.score > 0) {
      claims.push({ text: best.text, evidence_ids: [ev.evidence_id] });
    }
  }
  return JSON.stringify({
    claims,
    coverage: claims.length > 0 ? "complete" : "none",
    conflicts: [],
    missing_evidence: claims.length === 0 ? ["未找到与问题相关的证据句子"] : [],
  });
}

export class DeterministicAgentProvider implements ModelGateway {
  readonly profile = profileFromConfig({
    provider: "deterministic-mock",
    model: "deterministic-agent-mock-v1",
  });

  private question = "";
  private calls = 0;

  async complete(req: ModelCallRequest): Promise<ModelCallResponse> {
    this.calls += 1;
    // 记住问题（第一次调用的 user 消息；后续调用 transcript 头部仍在）
    const userMsg = req.transcript.find((m) => m.role === "user");
    if (userMsg && userMsg.role === "user") {
      this.question = stripQuestionPrefix(userMsg.content);
    }

    const hasToolResults = req.transcript.some((m) => m.role === "tool");
    const toolNames = req.tools.map((t) => t.function.name);
    const hasSearchRaw = toolNames.includes("search_raw");
    const hasSearchWiki = toolNames.includes("search_wiki");
    const isFinalizeCall = req.tools.length === 0; // 降级终局（harness 禁工具）

    const usage = {
      inputTokens: Math.ceil(
        req.transcript.reduce((n, m) => n + JSON.stringify(m).length, 0) / 4,
      ),
      outputTokens: 24,
    };

    if (!isFinalizeCall && hasSearchRaw && !hasToolResults) {
      // 第 1 步：多步补证从原文检索开始
      return {
        content: null,
        toolCalls: [
          {
            id: `call_sr_${this.calls}_${hash(this.question).slice(0, 6)}`,
            type: "function",
            function: {
              name: "search_raw",
              arguments: JSON.stringify({ query: this.question, limit: 5 }),
            },
          },
        ],
        finishReason: "tool_calls",
        usage,
      };
    }

    if (!isFinalizeCall && hasSearchWiki && this.calls === 2) {
      // 第 2 步：有 Wiki 面时补一次 claim 检索（导航信号）
      return {
        content: null,
        toolCalls: [
          {
            id: `call_sw_${this.calls}_${hash(this.question).slice(0, 6)}`,
            type: "function",
            function: {
              name: "search_wiki",
              arguments: JSON.stringify({ query: this.question, limit: 5 }),
            },
          },
        ],
        finishReason: "tool_calls",
        usage,
      };
    }

    // 终局：抽取式（确定性；claims 只来自工具结果的证据）
    return {
      content: extractiveFinal(this.question, req.transcript),
      toolCalls: [],
      finishReason: "stop",
      usage,
    };
  }
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
