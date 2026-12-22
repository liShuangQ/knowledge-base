/**
 * EvidencePack（设计 §7.4）：只包含已授权、可定位、可打开的证据。
 * - small-to-big：子块负责召回，父块提供完整语义（§4.5）
 * - 去重：同父块的多个子块命中合并为一条证据（按 chunk_hash 兜底）
 * - 多样性：单文档证据数上限，避免同一文档挤占全部上下文
 * - token 预算：证据正文总字符上限（估算），超限截断候选（不截断单条原文，
 *   保证引用摘录忠实）
 * - 冲突标记：同文档出现多版本证据（过渡期 current/fallback 并存）时标记，
 *   供生成与展示层进入冲突裁决
 * - evidence_id 由调用方（API 层）分配并持久化，本模块只产出结构
 */
import { randomUUID } from "node:crypto";
import type { OpenSearchClient } from "./opensearch.js";
import type { RecallCandidate } from "./search.js";

export interface EvidenceItem {
  evidence_id: string;
  tenant_id: string;
  doc_id: string;
  doc_title: string;
  version_id: string;
  chunk_id: string;
  parent_chunk_id: string | null;
  /** 证据正文（父块优先；子块原文兜底） */
  text: string;
  context_prefix: string;
  section_path: string;
  block_ids: string[];
  page: number | null;
  bbox: number[] | null;
  table_ref: Record<string, unknown> | null;
  chunk_hash: string | null;
  content_hash: string;
  authority_level: string | null;
  effective_from: string | null;
  effective_to: string | null;
  security_domain: string | null;
  /** 检索来源与排名信号（§7.4：融合排名、重排分数、授权代际由响应层补齐） */
  sources: ("bm25" | "vector")[];
  rrf_rank: number | null;
  rerank_score: number | null;
  /** 同文档存在多版本证据（过渡期），进入冲突裁决 */
  conflict: boolean;
}

export interface EvidencePackOptions {
  /** 证据条数上限（设计初始实验 8-15） */
  maxItems?: number;
  /** 单文档证据条数上限（多样性） */
  maxPerDoc?: number;
  /** 证据正文总字符预算 */
  charBudget?: number;
}

export const DEFAULT_EVIDENCE_OPTIONS: Required<EvidencePackOptions> = {
  maxItems: 12,
  maxPerDoc: 3,
  charBudget: 12_000,
};

export interface EvidencePack {
  items: EvidenceItem[];
  /** 因预算/多样性被裁掉的候选数（可观测，不含未授权候选——那在更早层被拒） */
  pruned: number;
}

function contentHashOf(
  tenantId: string,
  docId: string,
  versionId: string,
  chunkId: string,
  text: string,
): string {
  // 轻量确定性指纹：标识证据内容版本（真正原文 hash 由索引侧 chunk_hash 承担）
  const basis = `${tenantId}|${docId}|${versionId}|${chunkId}|${text.length}`;
  let h1 = 0x811c9dc5;
  for (let i = 0; i < basis.length; i++) {
    h1 ^= basis.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return `fnv1a:${h1.toString(16)}`;
}

/** 物理文档 _id 构造（与 indexer.chunkDocId 一致；此处独立实现避免循环依赖） */
function chunkDocId(
  tenantId: string,
  docId: string,
  versionId: string,
  chunkId: string,
): string {
  return `${tenantId}|${docId}|${versionId}|${chunkId}`;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/**
 * 构建证据包。输入应为**已通过 manifest 版本终审与 PDP 复核**的重排候选
 * （顺序即最终顺序）；父块经 mget 扩展，缺失父块时回退子块原文。
 */
export async function buildEvidencePack(
  os: OpenSearchClient,
  physicalIndex: string,
  tenantId: string,
  ranked: RecallCandidate[],
  rerankScores: (number | null)[],
  opts: EvidencePackOptions = {},
): Promise<EvidencePack> {
  const o = { ...DEFAULT_EVIDENCE_OPTIONS, ...opts };
  // 父块批量取回（一次 mget；无父块的候选跳过）
  const parentIds = [
    ...new Set(
      ranked
        .filter((c) => c.parentChunkId)
        .map((c) =>
          chunkDocId(tenantId, c.docId, c.versionId, c.parentChunkId!),
        ),
    ),
  ];
  const parents = await os.mget(physicalIndex, parentIds);
  const parentById = new Map<string, Record<string, unknown>>();
  parents.forEach((p) => {
    if (p) {
      const key = chunkDocId(
        String(p["tenant_id"] ?? ""),
        String(p["doc_id"] ?? ""),
        String(p["version_id"] ?? ""),
        String(p["chunk_id"] ?? ""),
      );
      parentById.set(key, p);
    }
  });

  const seenParent = new Set<string>();
  const seenHash = new Set<string>();
  const perDoc = new Map<string, number>();
  const picked: EvidenceItem[] = [];
  let budget = o.charBudget;
  let pruned = 0;
  let i = 0;

  for (; i < ranked.length && picked.length < o.maxItems; i++) {
    const c = ranked[i]!;
    const s = c.source;
    // 表格父块没有数据行：不作为证据（召回侧已排除，这里再兜底一次）
    if (str(s["role"]) === "parent" && str(s["kind"]) === "table") {
      pruned += 1;
      continue;
    }
    // 去重：同父块只保留首个命中（small-to-big 父块代表完整语义）
    // 表格行组例外：同一张表的多个行组各自承载不同数据行，不能按父块折叠
    const tableChild = str(s["kind"]) === "table_row_group";
    const parentKey =
      !tableChild && c.parentChunkId
        ? `${c.docId}|${c.versionId}|${c.parentChunkId}`
        : null;
    if (parentKey && seenParent.has(parentKey)) {
      pruned += 1;
      continue;
    }
    const hash = str(s["chunk_hash"]);
    if (hash && seenHash.has(`${c.docId}|${hash}`)) {
      pruned += 1;
      continue;
    }
    // 多样性：单文档上限
    const docCount = perDoc.get(c.docId) ?? 0;
    if (docCount >= o.maxPerDoc) {
      pruned += 1;
      continue;
    }
    // 父块扩展（缺失回退子块）
    const parent = c.parentChunkId
      ? parentById.get(
          chunkDocId(tenantId, c.docId, c.versionId, c.parentChunkId),
        )
      : undefined;
    // 表格行组子块自身已复述表头+行数据；父块只是表头/行数，不能用它覆盖子块
    const isTableChild = tableChild || str(parent?.["kind"]) === "table";
    const text = isTableChild
      ? (str(s["body"]) ?? "")
      : (str(parent?.["body"]) ?? str(s["body"]) ?? "");
    if (text.length === 0) {
      pruned += 1;
      continue;
    }
    // token 预算（估算 = 正文 + 上下文前缀）
    const prefix = str(s["context_prefix"]) ?? "";
    if (text.length + prefix.length > budget) {
      pruned += 1;
      continue; // 预算不足继续尝试更小的候选（按序）
    }
    budget -= text.length + prefix.length;
    if (parentKey) seenParent.add(parentKey);
    if (hash) seenHash.add(`${c.docId}|${hash}`);
    perDoc.set(c.docId, docCount + 1);
    const sources: ("bm25" | "vector")[] = [];
    if (c.bm25Score !== null) sources.push("bm25");
    if (c.vectorScore !== null) sources.push("vector");
    picked.push({
      evidence_id: `ev:${randomUUID()}`,
      tenant_id: tenantId,
      doc_id: c.docId,
      doc_title: str(s["doc_title"]) ?? c.docId,
      version_id: c.versionId,
      chunk_id:
        !isTableChild && parent?.["chunk_id"]
          ? String(parent["chunk_id"])
          : c.chunkId,
      parent_chunk_id: c.parentChunkId,
      text,
      context_prefix: prefix,
      section_path: str(s["section_path"]) ?? "",
      block_ids: ((isTableChild
        ? (s["block_ids"] as string[] | undefined)
        : ((parent?.["block_ids"] as string[] | undefined) ??
          (s["block_ids"] as string[] | undefined))) ?? []) as string[],
      page:
        (isTableChild
          ? (s["page"] as number | null | undefined)
          : ((s["page"] as number | null | undefined) ??
            (parent?.["page"] as number | null | undefined))) ?? null,
      bbox: ((s["bbox"] as number[] | null | undefined) ?? null) as
        number[] | null,
      table_ref: ((s["table_ref"] as
        Record<string, unknown> | null | undefined) ?? null) as Record<
        string,
        unknown
      > | null,
      chunk_hash: hash,
      content_hash: contentHashOf(
        tenantId,
        c.docId,
        c.versionId,
        c.chunkId,
        text,
      ),
      authority_level: str(s["authority_level"]),
      effective_from: str(s["effective_from"]),
      effective_to: str(s["effective_to"]),
      security_domain: str(s["security_domain"]),
      sources,
      rrf_rank: i,
      rerank_score: rerankScores[i] ?? null,
      conflict: false,
    });
  }
  // 未消费的候选（达到条数上限）计入裁剪
  pruned += ranked.length - i;
  // 冲突标记：同 doc 多版本并存（过渡期 current/fallback）
  const versionsByDoc = new Map<string, Set<string>>();
  for (const e of picked) {
    const set = versionsByDoc.get(e.doc_id) ?? new Set<string>();
    set.add(e.version_id);
    versionsByDoc.set(e.doc_id, set);
  }
  for (const e of picked) {
    if ((versionsByDoc.get(e.doc_id)?.size ?? 0) > 1) e.conflict = true;
  }
  return { items: picked, pruned };
}
