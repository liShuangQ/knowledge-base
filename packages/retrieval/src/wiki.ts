/**
 * Wiki claim 索引（设计 §6.3/§8.2，计划 Step 9.4）。
 * - 索引与返回单元**只能是 claim**：kb-wiki-claims 存 claim 文本 + 实体名 + 编号，
 *   永远不存页面全文（禁止「命中一个可见 claim 就返回聚合页面」）
 * - 前置过滤与 raw 同构：tenant / acl_tokens（必需来源 allow token 并集）/ state=active
 *   / 业务时效（来源有效窗口的保守合成：from=max(required.from)、to=min(required.to)）
 * - 并集只是**过召回**预过滤：精确可见性（全部必需来源 PDP allow + manifest 版本
 *   终审）在服务端代码逐 claim 裁决——与 raw 索引「预过滤 + 查询期终审」同构
 * - 失效即删：claim 过期/删除直接从索引移除（stale/conflict/deprecated 不参与
 *   事实回答）；draft 从不入索引
 * - claim 短文本走 BM25 + 编号精确匹配；不建向量（基线消融留给评测 Step 11）
 */
import type { OpenSearchClient, SearchHit } from "./opensearch.js";
import { extractCodes } from "./mapping.js";
import { principalTokens } from "./acl.js";

export const WIKI_CLAIMS_INDEX = "kb-wiki-claims";

/** Wiki 管线指纹：mapping/编译策略变更必须提升并重建（幂等键成分） */
export const WIKI_PIPELINE_VERSION = "wiki-v1";

export interface WikiClaimDoc {
  tenant_id: string;
  page_id: string;
  claim_id: string;
  page_version: number;
  entity_name: string;
  claim_text: string;
  codes: string[];
  acl_tokens: string[];
  security_domain: string;
  risk: "low" | "high";
  /** 必需来源定位（doc/version/chunk/block/page；回查 raw 与血缘渲染用） */
  source_refs: {
    doc_id: string;
    version_id: string;
    chunk_ids: string[];
    block_ids: string[];
    page: number | null;
  }[];
  effective_from: string | null;
  effective_to: string | null;
  state: "active";
}

export function buildWikiClaimMapping(): {
  settings: Record<string, unknown>;
  mappings: Record<string, unknown>;
} {
  return {
    settings: {
      index: { number_of_shards: 1, number_of_replicas: 0 },
    },
    mappings: {
      dynamic: "strict",
      properties: {
        tenant_id: { type: "keyword" },
        page_id: { type: "keyword" },
        claim_id: { type: "keyword" },
        page_version: { type: "long" },
        entity_name: {
          type: "text",
          analyzer: "smartcn",
          fields: { raw: { type: "keyword" } },
        },
        claim_text: { type: "text", analyzer: "smartcn" },
        codes: { type: "keyword" },
        acl_tokens: { type: "keyword" },
        security_domain: { type: "keyword" },
        risk: { type: "keyword" },
        effective_from: {
          type: "date",
          format: "strict_date_optional_time||epoch_millis",
        },
        effective_to: {
          type: "date",
          format: "strict_date_optional_time||epoch_millis",
        },
        state: { type: "keyword" },
        source_refs: { type: "object", enabled: false },
      },
    },
  };
}

/** 幂等确保索引存在（映射变更须提升 WIKI_PIPELINE_VERSION 并重建） */
export async function ensureWikiIndex(os: OpenSearchClient): Promise<void> {
  if (await os.indexExists(WIKI_CLAIMS_INDEX)) return;
  const { settings, mappings } = buildWikiClaimMapping();
  await os.createIndex(WIKI_CLAIMS_INDEX, { settings, mappings });
}

/** 发布 claim 文档（bulk + refresh）；空列表为 no-op */
export async function indexWikiClaims(
  os: OpenSearchClient,
  docs: WikiClaimDoc[],
): Promise<number> {
  if (docs.length === 0) return 0;
  await ensureWikiIndex(os);
  const ops: string[] = [];
  for (const d of docs) {
    ops.push(
      JSON.stringify({ index: { _index: WIKI_CLAIMS_INDEX, _id: d.claim_id } }),
      JSON.stringify(d),
    );
  }
  await os.bulk(ops);
  await os.refresh(WIKI_CLAIMS_INDEX);
  return docs.length;
}

/** 删除 claim 文档（失效即删；幂等） */
export async function deleteWikiClaims(
  os: OpenSearchClient,
  claimIds: string[],
): Promise<number> {
  if (claimIds.length === 0) return 0;
  if (!(await os.indexExists(WIKI_CLAIMS_INDEX))) return 0;
  const deleted = await os.deleteByQuery(WIKI_CLAIMS_INDEX, {
    bool: { filter: [{ terms: { claim_id: claimIds } }] },
  });
  await os.refresh(WIKI_CLAIMS_INDEX);
  return deleted;
}

export interface WikiRecallHit {
  claimId: string;
  pageId: string;
  entityId: string;
  text: string;
  score: number;
  rank: number;
  sourceRefs: WikiClaimDoc["source_refs"];
}

export interface WikiSearchInput {
  question: string;
  principal: {
    principal_id: string;
    group_ids: string[];
    tenant_id: string;
  };
  asOf?: Date;
  k?: number;
}

/**
 * Wiki claim BM25 召回（claim 文本 + 实体名 + 编号精确加权）。
 * 前置过滤：tenant / acl_tokens（并集过召回）/ state=active / 时效。
 * 只负责召回——精确权限与版本终审在服务端 gateWikiClaims。
 */
export async function searchWikiClaims(
  os: OpenSearchClient,
  input: WikiSearchInput,
): Promise<WikiRecallHit[]> {
  if (!(await os.indexExists(WIKI_CLAIMS_INDEX))) return [];
  const k = input.k ?? 20;
  const asOf = input.asOf ?? new Date();
  const codes = extractCodes(input.question);
  const should: Record<string, unknown>[] = [
    {
      multi_match: {
        query: input.question.replace(/\s+/g, " ").trim(),
        fields: ["claim_text^2", "entity_name^1.5"],
        type: "best_fields",
      },
    },
  ];
  if (codes.length > 0) {
    should.push({ terms: { codes, boost: 4 } });
  }
  const res = await os.search(WIKI_CLAIMS_INDEX, {
    size: k,
    query: {
      bool: {
        filter: [
          { term: { tenant_id: input.principal.tenant_id } },
          { terms: { acl_tokens: principalTokens(input.principal) } },
          { term: { state: "active" } },
          {
            bool: {
              must_not: [
                { range: { effective_from: { gt: asOf.toISOString() } } },
                { range: { effective_to: { lte: asOf.toISOString() } } },
              ],
            },
          },
        ],
        should,
        minimum_should_match: 1,
      },
    },
  });
  const hits = res.hits as SearchHit[];
  return hits.map((h, i) => {
    const s = h._source;
    return {
      claimId: String(s["claim_id"] ?? h._id),
      pageId: String(s["page_id"] ?? ""),
      entityId: String(s["entity_name"] ?? ""),
      text: String(s["claim_text"] ?? ""),
      score: h._score ?? 0,
      rank: i + 1,
      sourceRefs: (s["source_refs"] as WikiClaimDoc["source_refs"]) ?? [],
    };
  });
}

/** 全量重建入口：drop + recreate（管线版本变更 / 治理重建用） */
export async function recreateWikiIndex(os: OpenSearchClient): Promise<void> {
  if (await os.indexExists(WIKI_CLAIMS_INDEX)) {
    await os.deleteIndex(WIKI_CLAIMS_INDEX);
  }
  const { settings, mappings } = buildWikiClaimMapping();
  await os.createIndex(WIKI_CLAIMS_INDEX, { settings, mappings });
}
