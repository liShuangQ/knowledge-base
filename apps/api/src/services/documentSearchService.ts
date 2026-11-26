/**
 * 文档全文检索（产品化 P0-3）：按内容关键词找到文档。
 *
 * 复用问答链路的同一套安全结构，一道都不少：
 *   ① 检索前置过滤——租户 + 调用方的 ACL token + 只查 active 的 chunk（打分之前就把无权的文档排除）；
 *   ② manifest 终审——文档被阻断、或命中的那个版本已退出可见集，这篇文档不进结果；
 *   ③ PDP 复核——对每篇候选文档重新裁决（空间级拒绝等只靠 token 会漏）。
 * 三道门之后才去取文档元数据并套用列表筛选。管理员没有例外：问答链路里管理员的豁免只限元数据，
 * 「因为内容匹配而出现在结果里」同样是从内容推出来的信息，所以同样要过这三道门。
 *
 * 结果按相关度取前 MAX_DOCS 篇文档（一篇文档可能有多个 chunk 命中，按文档折叠取最高分），
 * 在这之内套用筛选并分页。超出这个范围的长尾不提供翻页——这是有意的上限，写进了接口说明。
 */
import type { Pool } from "pg";
import { decide, type PgPolicyStore, type PrincipalContext } from "@kb/policy";
import {
  getActiveGeneration,
  normalizeQuery,
  physicalIndexName,
  principalTokens,
  type OpenSearchClient,
} from "@kb/retrieval";
import { getManifest } from "@kb/retrieval";
import {
  listDocuments,
  type DocumentListFilter,
  type DocListItem,
} from "./governanceService.js";

export class DocumentSearchError extends Error {
  constructor(
    public readonly statusCode: 400 | 503,
    message: string,
  ) {
    super(message);
    this.name = "DocumentSearchError";
  }
}

/** 按相关度最多取多少篇文档（折叠后的篇数） */
export const SEARCH_MAX_DOCS = 200;
const FIELDS = ["doc_title^3", "section_path^2", "body", "context_prefix^1.5"];

export interface DocumentSearchResult {
  items: DocListItem[];
  total: number;
  /** 按全部关键词（AND）没有命中时，放宽为任一关键词（OR）再查一次；true 表示这一次是放宽后的结果 */
  relaxed: boolean;
}

export async function searchDocuments(
  deps: { pool: Pool; os: OpenSearchClient; store: PgPolicyStore },
  principal: PrincipalContext,
  input: {
    q: string;
    filter?: Omit<DocumentListFilter, "viewer" | "limit" | "offset" | "docIds">;
    limit: number;
    offset: number;
  },
): Promise<DocumentSearchResult> {
  const q = input.q.trim();
  if (q.length < 2) {
    throw new DocumentSearchError(400, "关键词至少 2 个字符");
  }
  const generation = await getActiveGeneration(deps.pool);
  if (!generation) {
    return { items: [], total: 0, relaxed: false };
  }
  const physical = physicalIndexName(generation.generation_id);
  const prefilter = [
    { term: { tenant_id: principal.tenant_id } },
    { terms: { acl_tokens: principalTokens(principal) } },
    { term: { state: "active" } },
  ];
  const run = async (operator: "and" | "or") => {
    try {
      return await deps.os.search(physical, {
        size: SEARCH_MAX_DOCS,
        track_total_hits: true,
        collapse: { field: "doc_id" },
        query: {
          bool: {
            filter: prefilter,
            must: [
              {
                // simple_query_string：只认关键词与少数符号，语法错误不会让整个请求失败，
                // 也不可能借查询语法指定字段或正则
                simple_query_string: {
                  query: normalizeQuery(q).normalized,
                  fields: FIELDS,
                  default_operator: operator,
                },
              },
            ],
          },
        },
        _source: ["doc_id", "version_id"],
      });
    } catch {
      // 检索引擎不可用时整体失败，不返回「没有结果」冒充——那会让用户以为文档不存在
      throw new DocumentSearchError(503, "检索服务暂时不可用，请稍后重试");
    }
  };

  let res = await run("and");
  let relaxed = false;
  if (res.hits.length === 0) {
    res = await run("or");
    relaxed = res.hits.length > 0;
  }

  // ② manifest 终审 + ③ PDP 复核，逐篇裁决
  const rank = new Map<string, number>();
  const candidates: { docId: string; versionId: string }[] = [];
  for (const hit of res.hits) {
    const docId = String(hit._source["doc_id"] ?? "");
    const versionId = String(hit._source["version_id"] ?? "");
    if (!docId || !versionId || rank.has(docId)) continue;
    rank.set(docId, rank.size);
    candidates.push({ docId, versionId });
  }
  const facts = await deps.store.resourceFactsBatch(
    principal.tenant_id,
    candidates.map((c) => c.docId),
  );
  const allowed: string[] = [];
  for (const c of candidates) {
    const m = await getManifest(deps.pool, principal.tenant_id, c.docId);
    const visible =
      !m?.blocked &&
      (m?.current_version_id === c.versionId ||
        m?.fallback_version_id === c.versionId);
    if (!visible) continue;
    const d = decide(
      principal,
      { tenant_id: principal.tenant_id, doc_id: c.docId },
      facts.get(c.docId) ?? { exists: false, tenant_active: false, rules: [] },
    );
    if (d.decision === "allow") allowed.push(c.docId);
  }
  if (allowed.length === 0) return { items: [], total: 0, relaxed };

  // 过了三道门的文档才去取元数据；再套用列表筛选（状态 / 业务域 / 空间 / 类型 / 日期）
  const [rows] = await listDocuments(deps.pool, principal.tenant_id, {
    ...input.filter,
    sort: input.filter?.sort ?? "updated_at",
    order: input.filter?.order ?? "desc",
    docIds: allowed,
    viewer: {
      principal_id: principal.principal_id,
      group_ids: principal.group_ids,
    },
    limit: SEARCH_MAX_DOCS,
  });
  const byRank = [...rows].sort(
    (a, b) => (rank.get(a.doc_id) ?? 0) - (rank.get(b.doc_id) ?? 0),
  );
  const offset = Math.max(0, input.offset);
  const limit = Math.max(1, Math.min(input.limit, SEARCH_MAX_DOCS));
  return {
    items: byRank.slice(offset, offset + limit),
    total: byRank.length,
    relaxed,
  };
}
