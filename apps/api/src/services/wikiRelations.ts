/**
 * Wiki 知识关系图：页面 ↔ 页面关系的纯函数推导（便于单测，不触达 DB/权限）。
 *
 * 边界（与 getWikiGraphForUser 的权限纪律一致，fail closed）：
 * - 只有完全可见的知识页（entity_name/title 非空）参与关系推导；部分可见页
 *   （存在无权查看的 claim）不产生、也不接收任何关系——避免用不可见内容推断
 *   页面间关联；
 * - 节点仍是「可见页面」全集（含部分可见页，标题保持 null 交集投影）；
 * - 关系只回传 page_id / 关系类型 / 权重，不回传 claim 文本或编号原文。
 *
 * 关系来源：
 * 1) mentions：页面 A 的可见 claim 文本中提到页面 B 的实体名（忽略大小写与全半角，
 *    名称长度 ≥ 3；同一文本内最长匹配优先，避免「差旅报销」误配「差旅报销制度」）；
 * 2) shared_code：两个页面共享同一「标识型」精确编号（同时含字母与数字、长度 ≥ 5；
 *    500/800 这类纯数字金额不是编号，不参与关联）。
 */

export type WikiRelationKind = "mentions" | "shared_code";

export interface WikiRelationPageInput {
  page_id: string;
  /** 交集投影后的实体名（部分可见页面为 null） */
  entity_name: string | null;
  page_type: string;
  visible_claims: number;
}

export interface WikiRelationClaimInput {
  claim_id: string;
  page_id: string;
  text: string;
  codes: string[];
}

export interface WikiRelationNode {
  page_id: string;
  title: string | null;
  entity_name: string | null;
  page_type: string;
  visible_claims: number;
}

export interface WikiRelationEdge {
  source: string;
  target: string;
  relation: WikiRelationKind;
  weight: number;
}

export interface WikiRelationGraph {
  nodes: WikiRelationNode[];
  edges: WikiRelationEdge[];
}

const MIN_MENTION_NAME_LENGTH = 3;
const IDENTIFIER_CODE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9][A-Za-z0-9._-]{4,}$/;

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function isIdentifierCode(code: string): boolean {
  return IDENTIFIER_CODE.test(code.trim());
}

/**
 * 在 claim 文本中做「最长匹配优先」的页面名提及检测。
 * 返回本次文本命中的目标页面 id 集合（不含来源页面自身）。
 */
function matchMentionTargets(
  text: string,
  sourcePageId: string,
  names: { normalized: string; pageIds: string[] }[],
): string[] {
  let residual = text;
  const targets = new Set<string>();
  for (const entry of names) {
    if (!residual.includes(entry.normalized)) continue;
    for (const pageId of entry.pageIds) {
      if (pageId !== sourcePageId) targets.add(pageId);
    }
    // 占位符切断已匹配长名称，防止短名称重复命中其子串
    residual = residual.split(entry.normalized).join("\u0000");
  }
  return [...targets];
}

export function buildWikiRelations(
  pages: WikiRelationPageInput[],
  claims: WikiRelationClaimInput[],
): WikiRelationGraph {
  const nodes: WikiRelationNode[] = pages
    .map((p) => ({
      page_id: p.page_id,
      title: p.entity_name,
      entity_name: p.entity_name,
      page_type: p.page_type,
      visible_claims: p.visible_claims,
    }))
    .sort((a, b) => a.page_id.localeCompare(b.page_id));

  // 只有完全可见（entity_name 非空）的页面参与关系推导
  const fullyVisible = new Set(
    pages.filter((p) => p.entity_name !== null).map((p) => p.page_id),
  );
  const pageIdSet = new Set(pages.map((p) => p.page_id));

  // 名称 → 页面集合（同名页面在不同安全域可能并存，全部关联）
  const nameMap = new Map<string, string[]>();
  for (const p of pages) {
    if (p.entity_name === null) continue;
    const normalized = normalize(p.entity_name.trim());
    if (normalized.length < MIN_MENTION_NAME_LENGTH) continue;
    const ids = nameMap.get(normalized) ?? [];
    ids.push(p.page_id);
    nameMap.set(normalized, ids);
  }
  const names = [...nameMap.entries()]
    .map(([normalized, pageIds]) => ({ normalized, pageIds }))
    .sort(
      (a, b) =>
        b.normalized.length - a.normalized.length ||
        a.normalized.localeCompare(b.normalized),
    );

  const mentionCount = new Map<string, number>(); // `${source}|${target}` → 提及 claim 数
  const codePages = new Map<string, Set<string>>(); // 标识型编号 → 页面集合

  for (const claim of claims) {
    if (!fullyVisible.has(claim.page_id)) continue;
    if (!pageIdSet.has(claim.page_id)) continue;

    // 1) 提及关系
    const text = normalize(claim.text);
    for (const target of matchMentionTargets(text, claim.page_id, names)) {
      if (!fullyVisible.has(target)) continue;
      const key = `${claim.page_id}|${target}`;
      mentionCount.set(key, (mentionCount.get(key) ?? 0) + 1);
    }

    // 2) 共享标识型编号（按 claim 去重）
    for (const rawCode of claim.codes) {
      const code = rawCode.trim().toUpperCase();
      if (!isIdentifierCode(code)) continue;
      const set = codePages.get(code) ?? new Set<string>();
      set.add(claim.page_id);
      codePages.set(code, set);
    }
  }

  const edges: WikiRelationEdge[] = [];
  for (const [key, weight] of mentionCount) {
    const sep = key.indexOf("|");
    edges.push({
      source: key.slice(0, sep),
      target: key.slice(sep + 1),
      relation: "mentions",
      weight,
    });
  }
  const sharedCodeCount = new Map<string, number>(); // `${a}|${b}` → 共享编号数
  for (const pageIds of codePages.values()) {
    const sorted = [...pageIds].sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const key = `${sorted[i]}|${sorted[j]}`;
        sharedCodeCount.set(key, (sharedCodeCount.get(key) ?? 0) + 1);
      }
    }
  }
  for (const [key, weight] of sharedCodeCount) {
    const sep = key.indexOf("|");
    edges.push({
      source: key.slice(0, sep),
      target: key.slice(sep + 1),
      relation: "shared_code",
      weight,
    });
  }
  edges.sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target) ||
      a.relation.localeCompare(b.relation),
  );
  return { nodes, edges };
}

/**
 * 截取关系图子图：优先保留关系度数高的页面（其次可见 claim 多的），
 * 只保留两端都在节点集合中的边（无悬挂边）。
 */
export function selectWikiRelationGraph(
  graph: WikiRelationGraph,
  maxPages: number,
): WikiRelationGraph {
  const limit = Math.max(1, maxPages);
  if (graph.nodes.length <= limit) return graph;
  const degree = new Map<string, number>();
  for (const e of graph.edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + e.weight);
    degree.set(e.target, (degree.get(e.target) ?? 0) + e.weight);
  }
  const kept = new Set(
    [...graph.nodes]
      .sort(
        (a, b) =>
          (degree.get(b.page_id) ?? 0) - (degree.get(a.page_id) ?? 0) ||
          b.visible_claims - a.visible_claims ||
          a.page_id.localeCompare(b.page_id),
      )
      .slice(0, limit)
      .map((n) => n.page_id),
  );
  return {
    nodes: graph.nodes
      .filter((n) => kept.has(n.page_id))
      .sort((a, b) => a.page_id.localeCompare(b.page_id)),
    edges: graph.edges.filter((e) => kept.has(e.source) && kept.has(e.target)),
  };
}
