/**
 * Step 13（可选实验）：GraphRAG 图层——抽取、血缘、ACL 继承与受控 Local Search。
 * 边界（与迁移 018_graph 注释一致）：
 * - 图是可重建派生视图（删表重建不丢知识）；本模块**不接入默认 /query**，
 *   仅作为评测消融（eval-graph）与对照实验的专用路径；
 * - 抽取器与 Wiki 编译器同基线：确定性抽取缺省；真实 LLM 经 GRAPH_* env
 *   可选接入，配置不完整 fail closed（不静默降级、不冒充）；
 * - ACL 继承 = 查询期精确门（与 gateWikiClaims 同语义）：边可见 ⟺ 其唯一来源
 *   (doc,version) 过 PDP 且 ∈ manifest current/fallback；实体可见 ⟺ 至少一条
 *   可见边提到它（实体名本身可能是受限内容，绝不单独投影）；
 * - Local Search：k 跳上限 2、每跳扩展上限、visited 集合防环；只沿可见边游走；
 *   不做社区摘要/全局遍历（跨安全域聚合的安全边界）。
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  assertEgressAllowed,
  decide,
  type PgPolicyStore,
  type PrincipalContext,
} from "@kb/policy";
import {
  extractCodes,
  getActiveGeneration,
  getManifest,
  physicalIndexName,
  type OpenSearchClient,
  type RecallCandidate,
} from "@kb/retrieval";
import type { IrBlock } from "@kb/retrieval";

// ---------------------------------------------------------------------------
// 数据形状
// ---------------------------------------------------------------------------

export interface GraphEdgeRow {
  tenant_id: string;
  edge_hash: string;
  src_entity: string;
  dst_entity: string;
  relation: string;
  confidence: number;
  doc_id: string;
  version_id: string;
  block_id: string;
}

export interface GraphEntityRow {
  tenant_id: string;
  entity_id: string;
  canonical_name: string;
  entity_type: string;
  aliases: string[];
  extractor: string;
}

export interface CompileGraphResult {
  entities: number;
  edges: number;
  extractor: string;
}

export interface GraphServiceDeps {
  pool: Pool;
  store: PgPolicyStore;
}

export class GraphCompileError extends Error {}

// ---------------------------------------------------------------------------
// 抽取器：确定性缺省 + 可选真实 LLM（GRAPH_* env）
// ---------------------------------------------------------------------------

export interface ExtractedFact {
  subject: { name: string; type: "document" | "code" | "concept" };
  object: { name: string; type: "code" | "concept" };
  relation: string;
}

export interface GraphExtractProvider {
  readonly name: string;
  extract(input: {
    docTitle: string;
    blocks: IrBlock[];
  }): Promise<ExtractedFact[]>;
}

export const GRAPH_EXTRACTOR_VERSION = "deterministic-graph-v1";

/**
 * 确定性抽取：文档实体（标题）—mentions→ 编号实体（KB-x、E-2xxx、BP-xxxx 等），
 * 同块内共现的编号实体之间连 co_occurs_with。证据 = 抽取所依据的块。
 */
export class DeterministicGraphExtractor implements GraphExtractProvider {
  readonly name = GRAPH_EXTRACTOR_VERSION;

  async extract(input: {
    docTitle: string;
    blocks: IrBlock[];
  }): Promise<ExtractedFact[]> {
    const facts: ExtractedFact[] = [];
    for (const b of input.blocks) {
      const codes = extractCodes(b.text);
      for (const code of codes) {
        facts.push({
          subject: { name: input.docTitle, type: "document" },
          object: { name: code, type: "code" },
          relation: "mentions",
        });
      }
      for (let i = 0; i < codes.length; i++) {
        for (let j = i + 1; j < codes.length; j++) {
          facts.push({
            subject: { name: codes[i]!, type: "code" },
            object: { name: codes[j]!, type: "code" },
            relation: "co_occurs_with",
          });
        }
      }
    }
    return facts;
  }
}

/** OpenAI 兼容 LLM 抽取（可选；配置不完整 fail closed） */
export class OpenAICompatibleGraphExtractor implements GraphExtractProvider {
  readonly name: string;

  constructor(
    private readonly opts: {
      baseUrl: string;
      apiKey: string;
      model: string;
      timeoutMs: number;
    },
  ) {
    this.name = this.opts.model;
  }

  async extract(input: {
    docTitle: string;
    blocks: IrBlock[];
  }): Promise<ExtractedFact[]> {
    const body = input.blocks
      .map((b, i) => `#${i} [${b.block_id}] ${b.text}`)
      .join("\n")
      .slice(0, 60_000);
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
              content: `从企业制度文档块中抽取实体关系三元组。输出严格 JSON：{"facts":[{"subject":{"name":"...","type":"document|code|concept"},"object":{"name":"...","type":"code|concept"},"relation":"mentions|applies_to|encoded_as|..."}]}。只使用输入中出现的名称，不虚构。`,
            },
            { role: "user", content: `文档标题：${input.docTitle}\n\n${body}` },
          ],
          temperature: 0,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      },
    );
    if (!res.ok) {
      // H2 脱敏：provider 错误体不进异常消息
      throw new GraphCompileError(
        `图抽取端点返回 ${res.status}（fail closed；响应体已丢弃）`,
      );
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new GraphCompileError("图抽取响应缺少 content（fail closed）");
    }
    const stripped = content
      .replace(/^```(?:json)?\s*/m, "")
      .replace(/\s*```$/m, "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      throw new GraphCompileError("图抽取输出不是合法 JSON（fail closed）");
    }
    const factsRaw = (parsed as { facts?: unknown }).facts;
    if (!Array.isArray(factsRaw)) return [];
    const facts: ExtractedFact[] = [];
    for (const f of factsRaw) {
      const o = f as Record<string, unknown>;
      const s = o["subject"] as Record<string, unknown> | undefined;
      const ob = o["object"] as Record<string, unknown> | undefined;
      const rel = o["relation"];
      if (
        s &&
        ob &&
        typeof s["name"] === "string" &&
        typeof ob["name"] === "string" &&
        typeof rel === "string" &&
        s["name"] &&
        ob["name"] &&
        rel
      ) {
        facts.push({
          subject: {
            name: s["name"],
            type:
              s["type"] === "document"
                ? "document"
                : s["type"] === "code"
                  ? "code"
                  : "concept",
          },
          object: {
            name: ob["name"],
            type: ob["type"] === "code" ? "code" : "concept",
          },
          relation: rel,
        });
      }
    }
    return facts;
  }
}

export function buildGraphExtractorFromEnv(): GraphExtractProvider {
  const provider = process.env["GRAPH_PROVIDER"] ?? "mock";
  if (provider === "mock") return new DeterministicGraphExtractor();
  if (provider === "openai") {
    const baseUrl = process.env["GRAPH_BASE_URL"];
    const apiKey = process.env["GRAPH_API_KEY"];
    const model = process.env["GRAPH_MODEL"];
    if (!baseUrl || !apiKey || !model) {
      throw new GraphCompileError(
        "GRAPH_PROVIDER=openai 需要 GRAPH_BASE_URL/GRAPH_API_KEY/GRAPH_MODEL（fail closed）",
      );
    }
    return new OpenAICompatibleGraphExtractor({
      baseUrl,
      apiKey,
      model,
      timeoutMs: Number(process.env["GRAPH_TIMEOUT_MS"]) || 120_000,
    });
  }
  throw new GraphCompileError(`未知图抽取 provider: ${provider}`);
}

// ---------------------------------------------------------------------------
// 实体归一与幂等写入
// ---------------------------------------------------------------------------

function entityIdOf(name: string): string {
  const slug = name
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[^A-Z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `ent:${slug || "unknown"}`;
}

interface ResolvedBlock {
  blockId: string;
  text: string;
}

/** 编译一个版本的图（幂等：edge_hash 主键 + ON CONFLICT DO NOTHING） */
export async function compileGraphVersion(
  deps: GraphServiceDeps,
  extractor: GraphExtractProvider,
  input: { tenantId: string; docId: string; versionId: string },
): Promise<CompileGraphResult> {
  // 语料从 document_ir 读（图是派生视图；version 必须已解析）
  const { rows } = await deps.pool.query<{
    original_filename: string | null;
    blocks: IrBlock[];
  }>(
    `SELECT v.original_filename, d.ir->'blocks' AS blocks
     FROM source_version v
     JOIN document_ir d ON d.tenant_id = v.tenant_id AND d.doc_id = v.doc_id
      AND d.version_id = v.version_id
     WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3`,
    [input.tenantId, input.docId, input.versionId],
  );
  const row = rows[0];
  if (!row) {
    throw new GraphCompileError(
      `版本不存在，拒绝编译图: ${input.docId}/${input.versionId}`,
    );
  }
  const docTitle = row.original_filename ?? input.docId;

  // 事实落库：实体 upsert + 边幂等插入；边的 block 来源必须真实存在
  const validBlocks = new Set(row.blocks.map((b) => b.block_id));
  const facts = await extractor.extract({ docTitle, blocks: row.blocks });
  const entities = new Map<string, GraphEntityRow>();
  const edges = new Map<string, GraphEdgeRow>();
  const blockByText = new Map<string, ResolvedBlock>();
  for (const b of row.blocks)
    blockByText.set(b.text, { blockId: b.block_id, text: b.text });

  // 确定性抽取按整块产出事实——为每条事实找包含其名称的块作为来源
  const locateBlock = (names: string[]): string | null => {
    for (const [text, rb] of blockByText) {
      if (
        names.every(
          (n) =>
            text.includes(n) || text.toUpperCase().includes(n.toUpperCase()),
        )
      ) {
        return rb.blockId;
      }
    }
    return null;
  };

  for (const f of facts) {
    // document 主体的事实：主体就是本文档，块定位只需 object 名称出现；
    // 其余主体（code↔code 共现等）：两个名称都须在同一块出现
    const blockId =
      f.subject.type === "document"
        ? locateBlock([f.object.name])
        : locateBlock([f.subject.name, f.object.name]);
    if (!blockId || !validBlocks.has(blockId)) continue; // 血缘完整性：拒绝悬空来源
    for (const node of [f.subject, f.object]) {
      const eid = entityIdOf(node.name);
      if (!entities.has(eid)) {
        entities.set(eid, {
          tenant_id: input.tenantId,
          entity_id: eid,
          canonical_name:
            node.type === "code" ? node.name.toUpperCase() : node.name,
          entity_type: node.type,
          aliases: [],
          extractor: extractor.name,
        });
      }
    }
    const src = entityIdOf(f.subject.name);
    const dst = entityIdOf(f.object.name);
    if (src === dst) continue;
    const hash = createHash("sha256")
      .update(
        [
          input.tenantId,
          src,
          dst,
          f.relation,
          input.docId,
          input.versionId,
          blockId,
        ].join("|"),
      )
      .digest("hex");
    if (!edges.has(hash)) {
      edges.set(hash, {
        tenant_id: input.tenantId,
        edge_hash: hash,
        src_entity: src,
        dst_entity: dst,
        relation: f.relation,
        confidence: 1,
        doc_id: input.docId,
        version_id: input.versionId,
        block_id: blockId,
      });
    }
  }

  for (const e of entities.values()) {
    await deps.pool.query(
      `INSERT INTO graph_entity (tenant_id, entity_id, canonical_name, entity_type, aliases, extractor)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id, entity_id) DO UPDATE
         SET aliases = array(SELECT DISTINCT unnest(graph_entity.aliases || EXCLUDED.aliases))`,
      [
        e.tenant_id,
        e.entity_id,
        e.canonical_name,
        e.entity_type,
        e.aliases,
        e.extractor,
      ],
    );
  }
  for (const e of edges.values()) {
    await deps.pool.query(
      `INSERT INTO graph_edge (tenant_id, edge_hash, src_entity, dst_entity, relation,
          confidence, doc_id, version_id, block_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (tenant_id, edge_hash) DO NOTHING`,
      [
        e.tenant_id,
        e.edge_hash,
        e.src_entity,
        e.dst_entity,
        e.relation,
        e.confidence,
        e.doc_id,
        e.version_id,
        e.block_id,
      ],
    );
  }
  return {
    entities: entities.size,
    edges: edges.size,
    extractor: extractor.name,
  };
}

/** 清理一个租户的图（评测/测试自清理用；生产属重建流程） */
export async function purgeGraphForDocs(
  pool: Pool,
  tenantId: string,
  docIds: string[],
): Promise<void> {
  if (docIds.length === 0) return;
  await pool.query(
    `DELETE FROM graph_edge WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  // 孤立实体（无边引用）一并清理，防残留泄露文档存在性
  await pool.query(
    `DELETE FROM graph_entity g WHERE g.tenant_id = $1
     AND NOT EXISTS (
       SELECT 1 FROM graph_edge e
       WHERE e.tenant_id = $1 AND (e.src_entity = g.entity_id OR e.dst_entity = g.entity_id))`,
    [tenantId],
  );
}

// ---------------------------------------------------------------------------
// 查询期 ACL 继承 + 受控 Local Search
// ---------------------------------------------------------------------------

export interface VisibleEdge extends GraphEdgeRow {
  src_name: string;
  dst_name: string;
}

export interface LocalSearchResult {
  /** 参与答案的证据候选（含图回查的原文 chunk；后续仍过 manifest/PDP/重排） */
  candidates: RecallCandidate[];
  /** 可见边（脱敏后的导航信息；含来源定位） */
  edges: VisibleEdge[];
  seedEntities: string[];
  hops: number;
}

export interface LocalSearchOptions {
  maxHops?: number; // 缺省 2（计划冻结上限）
  maxPerHop?: number; // 每跳扩展实体上限（缺省 8）
  maxEdges?: number; // 结果边上限（缺省 24）
}

/** 种子实体：问题中的编号/名称与 graph_entity 匹配（确定性） */
async function seedEntitiesFor(
  pool: Pool,
  tenantId: string,
  question: string,
): Promise<string[]> {
  const codes = extractCodes(question).map((c) => c.toUpperCase());
  if (codes.length === 0) return [];
  const { rows } = await pool.query<{ entity_id: string }>(
    `SELECT entity_id FROM graph_entity
     WHERE tenant_id = $1 AND entity_type = 'code' AND canonical_name = ANY($2)`,
    [tenantId, codes],
  );
  return rows.map((r) => r.entity_id);
}

/** 边可见性：唯一来源过 PDP + manifest current/fallback（与 gateWikiClaims 同语义） */
async function gateEdges(
  deps: GraphServiceDeps,
  principal: PrincipalContext,
  edges: GraphEdgeRow[],
): Promise<GraphEdgeRow[]> {
  const cache = new Map<string, boolean>();
  const docVisible = async (
    docId: string,
    versionId: string,
  ): Promise<boolean> => {
    const key = `${docId}|${versionId}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const facts = await deps.store.resourceFacts(principal.tenant_id, docId);
    const decision = decide(
      principal,
      { tenant_id: principal.tenant_id, doc_id: docId, action: "read" },
      facts,
    );
    const m = await getManifest(deps.pool, principal.tenant_id, docId);
    const ok =
      decision.decision === "allow" &&
      Boolean(
        m &&
        !m.blocked &&
        (m.current_version_id === versionId ||
          m.fallback_version_id === versionId),
      );
    cache.set(key, ok);
    return ok;
  };
  const visible: GraphEdgeRow[] = [];
  for (const e of edges) {
    if (await docVisible(e.doc_id, e.version_id)) visible.push(e);
  }
  return visible;
}

/**
 * 受控 Local Search：种子（问题中的编号实体）出发，k 跳 BFS 只沿可见边扩展。
 * 返回的 candidates 是边的来源块对应的 OS chunk（RecallCandidate 形状），
 * 交回查询链路后仍会过 manifest/PDP/重排/证据包/引用校验——图不豁免任何门。
 */
export async function localSearch(
  deps: GraphServiceDeps & { os: OpenSearchClient },
  principal: PrincipalContext,
  question: string,
  opts: LocalSearchOptions = {},
): Promise<LocalSearchResult> {
  const maxHops = Math.min(opts.maxHops ?? 2, 2); // 计划冻结：k 跳上限 2
  const maxPerHop = opts.maxPerHop ?? 8;
  const maxEdges = opts.maxEdges ?? 24;
  const seeds = await seedEntitiesFor(deps.pool, principal.tenant_id, question);
  if (seeds.length === 0) {
    return { candidates: [], edges: [], seedEntities: [], hops: 0 };
  }

  const visited = new Set<string>(seeds);
  let frontier = [...seeds];
  const collectedEdges: GraphEdgeRow[] = [];
  let hops = 0;
  for (let h = 0; h < maxHops && frontier.length > 0; h++) {
    hops = h + 1;
    const { rows } = await deps.pool.query<GraphEdgeRow>(
      `SELECT tenant_id, edge_hash, src_entity, dst_entity, relation, confidence,
              doc_id, version_id, block_id
       FROM graph_edge
       WHERE tenant_id = $1 AND (src_entity = ANY($2) OR dst_entity = ANY($2))
       ORDER BY edge_hash`,
      [principal.tenant_id, frontier],
    );
    const visible = await gateEdges(deps, principal, rows);
    // 环防护：只向未访问节点扩展；每跳限量
    const next: string[] = [];
    for (const e of visible) {
      if (collectedEdges.length >= maxEdges) break;
      collectedEdges.push(e);
      for (const n of [e.src_entity, e.dst_entity]) {
        if (!visited.has(n) && next.length < maxPerHop) {
          visited.add(n);
          next.push(n);
        }
      }
    }
    frontier = next;
  }

  // 实体可见 = 至少一条可见边提到它；名称映射（脱敏导航用）
  const nameRows = await deps.pool.query<{
    entity_id: string;
    canonical_name: string;
  }>(
    `SELECT entity_id, canonical_name FROM graph_entity WHERE tenant_id = $1 AND entity_id = ANY($2)`,
    [principal.tenant_id, [...visited]],
  );
  const names = new Map(
    nameRows.rows.map((r) => [r.entity_id, r.canonical_name]),
  );

  // 边的来源块 → chunk 候选（raw_chunk 定位 chunk_id，OS mget 取 _source）
  const visibleEdges: VisibleEdge[] = collectedEdges.map((e) => ({
    ...e,
    src_name: names.get(e.src_entity) ?? "",
    dst_name: names.get(e.dst_entity) ?? "",
  }));
  const chunkRows = await deps.pool.query<{ chunk_id: string }>(
    `SELECT DISTINCT r.chunk_id FROM raw_chunk r,
       jsonb_to_recordset($2::jsonb) AS e(doc_id text, version_id text, block_id text)
     WHERE r.tenant_id = $1 AND r.state = 'active'
       AND r.doc_id = e.doc_id AND r.version_id = e.version_id
       AND r.block_ids @> ARRAY[e.block_id]`,
    [
      principal.tenant_id,
      JSON.stringify(
        visibleEdges.map((e) => ({
          doc_id: e.doc_id,
          version_id: e.version_id,
          block_id: e.block_id,
        })),
      ),
    ],
  );
  const candidates: RecallCandidate[] = [];
  if (chunkRows.rows.length > 0) {
    // active 代际物理索引：复用查询链路的代际解析（graph 只在评测路径被调用）
    const gen = await getActiveGeneration(deps.pool);
    if (gen) {
      const sources = await deps.os.mget(
        physicalIndexName(gen.generation_id),
        chunkRows.rows.map((r) => r.chunk_id),
      );
      for (const src of sources) {
        if (!src || src["state"] !== "active") continue;
        candidates.push({
          docId: String(src["doc_id"] ?? ""),
          versionId: String(src["version_id"] ?? ""),
          chunkId: String(src["chunk_id"] ?? ""),
          parentChunkId: (src["parent_chunk_id"] as string | null) ?? null,
          bm25Score: null,
          vectorScore: null,
          rrfScore: 0, // 中性分：排序交由后续重排
          source: src,
        });
      }
    }
  }
  // 种子集合同样遵守「实体可见 ⟺ 有可见边」：无可见边则整组置空，
  // 且只保留真正出现在可见边端点上的种子（防 seed 列表泄露受限实体存在性）
  const endpointSet = new Set(
    visibleEdges.flatMap((e) => [e.src_entity, e.dst_entity]),
  );
  const visibleSeeds = seeds.filter((s) => endpointSet.has(s));
  return { candidates, edges: visibleEdges, seedEntities: visibleSeeds, hops };
}

/** 图消融配置的候选增强钩子（仅 eval runner/测试注入；默认链路不装配）。
 * 签名与 QueryServiceDeps.augmentCandidates 一致：principal 由查询链路传入。 */
export function graphCandidateAugment(
  deps: GraphServiceDeps & { os: OpenSearchClient },
): (
  principal: PrincipalContext,
  question: string,
) => Promise<RecallCandidate[]> {
  return async (principal, question) => {
    const r = await localSearch(deps, principal, question, {});
    return r.candidates;
  };
}
