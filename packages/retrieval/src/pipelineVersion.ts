/**
 * 索引管线版本与代际指纹（设计 §4.5/§5）。
 * chunker / contextualizer / embedding 任一语义变更必须递增对应版本，
 * 指纹随之变化 → 新索引代际（不与旧向量空间混查）。
 */
import { createHash } from "node:crypto";

export const INDEX_PIPELINE_VERSION = "5.0.0";
export const CHUNKER_VERSION = "1.0.0";
export const CONTEXTUALIZER_VERSION = "1.0.0";
export const MAPPING_VERSION = "1.0.0";
/** 检索/重排管线版本（Step 6；排序语义变更必须递增并同步 pre-baseline 防退化基线） */
export const RETRIEVAL_PIPELINE_VERSION = "6.1.0";
export const RERANK_PIPELINE_VERSION = "1.1.0";

export interface EmbeddingConfig {
  provider: "mock" | "openai";
  model: string;
  dimension: number;
}

export interface IndexPipeline {
  index_pipeline_version: string;
  chunker: string;
  contextualizer: string;
  embedding: EmbeddingConfig;
  /** OpenSearch mapping 语义版（字段/分析器变更时递增） */
  mapping_version: string;
}

/** 规范指纹：键排序 JSON 的 sha256 前 16 位（确定性，跨进程一致） */
export function pipelineFingerprint(pipeline: IndexPipeline): string {
  const canonical = JSON.stringify(sortKeys(pipeline));
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}
