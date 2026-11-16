/**
 * 上下文前缀接口（设计 §4.5 Contextual Retrieval 的确定性基线）。
 * 前缀用于 BM25 与向量索引输入，减少「他/该制度/上述产品」式失联指代；
 * 前缀绝不替代原文证据（原文在 chunk.text，两者分栏存储）。
 * LLM 生成前缀是可选增强（可配置替换），本步提供确定性实现保证 CI 无外部模型依赖。
 */
import { CONTEXTUALIZER_VERSION } from "./pipelineVersion.js";

export interface ContextInput {
  docTitle: string;
  sectionPath: readonly string[];
  domain?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

export interface Contextualizer {
  readonly version: string;
  /** 生成 chunk 上下文前缀（纯函数语义：同输入必得同输出） */
  prefix(input: ContextInput): string;
}

function fmtDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** 确定性前缀：文档标题 › 章节路径 ›（业务域）（生效窗） */
export class DeterministicContextualizer implements Contextualizer {
  readonly version = CONTEXTUALIZER_VERSION;

  prefix(input: ContextInput): string {
    const parts: string[] = [input.docTitle.trim() || "未命名文档"];
    const path = input.sectionPath.filter((s) => s.trim().length > 0);
    if (path.length > 0) parts.push(path.join(" › "));
    const meta: string[] = [];
    if (input.domain) meta.push(`业务域:${input.domain}`);
    const from = fmtDate(input.effectiveFrom);
    const to = fmtDate(input.effectiveTo);
    if (from || to) {
      meta.push(`生效:${from ?? "始"}~${to ?? "今"}`);
    }
    if (meta.length > 0) parts.push(`（${meta.join("，")}）`);
    return parts.join(" ");
  }
}
