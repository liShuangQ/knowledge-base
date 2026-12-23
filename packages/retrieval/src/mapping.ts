/**
 * OpenSearch chunk 索引 mapping（设计 §7.3 检索配置原则）。
 * - 词法字段分列：标题 / 章节路径 / 正文 / 上下文前缀 / 精确编号，中文分析器 smartcn
 * - 向量字段：knn_vector（维度来自索引代际 embedding 配置；模型变更必须新代际）
 * - 过滤字段：tenant、ACL token、security_domain、状态(staged/active/retired)、
 *   版本、时效、authority、index_generation —— 查询期三路前置过滤全部可下推
 * - 证据定位：page/bbox/table_ref/block_ids 存储但不索引（enabled:false，取回即用）
 */
import type { EmbeddingConfig } from "./pipelineVersion.js";

export interface ChunkMappingInput {
  embedding: EmbeddingConfig;
}

export function buildChunkMapping(input: ChunkMappingInput): {
  settings: Record<string, unknown>;
  mappings: Record<string, unknown>;
} {
  return {
    settings: {
      index: {
        knn: true,
        number_of_shards: 1,
        number_of_replicas: 0,
      },
    },
    mappings: {
      dynamic: "strict",
      properties: {
        tenant_id: { type: "keyword" },
        doc_id: { type: "keyword" },
        version_id: { type: "keyword" },
        chunk_id: { type: "keyword" },
        parent_chunk_id: { type: "keyword" },
        role: { type: "keyword" },
        kind: { type: "keyword" },
        state: { type: "keyword" },
        generation_id: { type: "keyword" },
        acl_tokens: { type: "keyword" },
        security_domain: { type: "keyword" },
        authority_level: { type: "keyword" },
        language: { type: "keyword" },
        provenance: { type: "keyword" },
        block_ids: { type: "keyword" },
        chunk_hash: { type: "keyword" },
        ir_hash: { type: "keyword" },
        effective_from: {
          type: "date",
          format: "strict_date_optional_time||epoch_millis",
        },
        effective_to: {
          type: "date",
          format: "strict_date_optional_time||epoch_millis",
        },
        page: { type: "integer" },
        doc_title: { type: "keyword" },
        section_path: {
          type: "text",
          analyzer: "smartcn",
          fields: { raw: { type: "keyword" } },
        },
        body: { type: "text", analyzer: "smartcn" },
        context_prefix: { type: "text", analyzer: "smartcn" },
        codes: { type: "keyword" },
        embedding: {
          type: "knn_vector",
          dimension: input.embedding.dimension,
          method: {
            name: "hnsw",
            // lucene 引擎仅支持 l2/innerproduct；嵌入一律 L2 归一化
            // （mock 与 openai 适配器均归一），单位向量上 l2 距离与余弦相似度排序等价
            space_type: "l2",
            engine: "lucene",
            parameters: { ef_construction: 128, m: 16 },
          },
        },
        bbox: { type: "object", enabled: false },
        table_ref: { type: "object", enabled: false },
      },
    },
  };
}

/**
 * 精确编号/型号 token：
 * - 含字母的数字串（A-1024、KB-2026-001 等）直接识别；
 * - 纯数字仅在明确的编号/错误码上下文中识别（如“错误码 404”“型号 12345”），
 *   避免把“100万元”“100%”“2026年”这类业务数值误当编号并触发 exact 路由。
 */
const CODE_CONTEXT =
  /(?:错误码|状态码|HTTP|error|code|编号|型号|料号|SKU|产品编号|设备型号|订单号|流水号|合同编号|发票号|工单号|版本号)[\s:：#-]*$/i;

export function extractCodes(text: string): string[] {
  const codes = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z0-9][A-Za-z0-9-]*\d[A-Za-z0-9-]*/g)) {
    const tok = m[0].replace(/^-+|-+$/g, "");
    if (tok.length < 3 || tok.length > 64) continue;
    const before = text.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0);
    if (!/[A-Za-z]/.test(tok) && !CODE_CONTEXT.test(before)) continue;
    codes.add(tok.toUpperCase());
  }
  return [...codes];
}
