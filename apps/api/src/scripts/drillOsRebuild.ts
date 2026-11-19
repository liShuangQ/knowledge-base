/**
 * Step 12 恢复演练 · OpenSearch 重建验证。
 * 从「恢复出来的 PG 库」（--database）读 raw_chunk active 行，按备份的
 * mapping JSON 在临时索引 kb-drill-<ts> 里物理重建 chunk 文档，然后核对：
 *  - 重建文档数 == PG active chunk 数
 *  - 抽样 chunk_hash 与 PG 一致（字节级等价锚点）
 *  - smartcn 分词在重建索引上可用（中文检索能力恢复证明）
 * OS 是 PG 的派生索引：恢复语义 = mapping 可重放 + 数据可从 PG 全量重建。
 */
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { OpenSearchClient, extractCodes } from "@kb/retrieval";
import { loadEnvFile } from "../lib/env.js";

loadEnvFile();

const args = process.argv.slice(2);
function arg(name: string): string {
  const i = args.indexOf(`--${name}`);
  if (i === -1 || !args[i + 1]) {
    throw new Error(`缺少 --${name}`);
  }
  return args[i + 1]!;
}

const database = arg("database");
const mappingsPath = arg("mappings");
const osNode = (process.env["OPENSEARCH_NODE"] ?? "").replace(/\/$/, "");
if (!osNode) throw new Error("OPENSEARCH_NODE 未配置");
const drillIndex = `kb-drill-${Date.now()}`;

interface ChunkRow {
  tenant_id: string;
  doc_id: string;
  version_id: string;
  generation_id: string;
  chunk_id: string;
  parent_chunk_id: string | null;
  role: string;
  kind: string;
  text: string;
  context_prefix: string;
  index_text: string;
  acl_tokens: string[];
  chunk_hash: string;
  embedding: number[];
  embedding_model: string;
  section_path: string[];
  block_ids: string[];
  page: number | null;
  bbox: number[] | null;
  table_ref: Record<string, unknown> | null;
  provenance: string;
  effective_from: string | null;
  effective_to: string | null;
  authority_level: string;
  security_domain: string | null;
  language: string | null;
  doc_title: string | null;
  ir_hash: string | null;
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: database });
  const os = new OpenSearchClient(osNode);
  const { rows } = await pool.query<ChunkRow>(
    `SELECT c.tenant_id, c.doc_id, c.version_id, c.generation_id, c.chunk_id,
            c.parent_chunk_id, c.role, c.kind, c.text, c.context_prefix, c.index_text,
            c.acl_tokens, c.chunk_hash, c.embedding, c.embedding_model, c.section_path,
            c.block_ids, c.page, c.bbox, c.table_ref, c.provenance, c.effective_from,
            c.effective_to, c.authority_level, c.security_domain, c.language,
            v.original_filename AS doc_title, d.ir_hash
     FROM raw_chunk c
     JOIN source_version v ON v.tenant_id = c.tenant_id AND v.doc_id = c.doc_id
      AND v.version_id = c.version_id
     LEFT JOIN document_ir d ON d.tenant_id = c.tenant_id AND d.doc_id = c.doc_id
      AND d.version_id = c.version_id
     WHERE c.state = 'active'`,
  );
  console.log(`[drill-os] PG active chunks = ${rows.length}`);

  // mapping 从备份重放（字段类型与分析器恢复证明）
  const mappings = JSON.parse(readFileSync(mappingsPath, "utf8")) as Record<
    string,
    { mappings?: Record<string, unknown>; settings?: Record<string, unknown> }
  >;
  // 选「活跃代际」对应的物理索引 mapping：备份会带出全部历史代际索引
  // （mock/真实两种指纹维度不同），第一个命中的可能是退役 mock 索引
  const activeGen = await pool.query<{ physical_index: string }>(
    `SELECT physical_index FROM index_generation WHERE status = 'active' LIMIT 1`,
  );
  const activePhysical = activeGen.rows[0]?.physical_index ?? null;
  const sourceIndex =
    (activePhysical &&
      Object.keys(mappings).find((k) => k === activePhysical)) ||
    Object.keys(mappings).find((k) => k.includes("kb-chunks"));
  if (!sourceIndex) throw new Error("备份 mapping 中找不到 kb-chunks 索引");
  // settings 白名单重放：GET _settings 返回 {"index":{creation_date,uuid,
  // number_of_shards, analysis, knn...}} 嵌套对象；creation_date/uuid/version/
  // provided_name 为只读元数据，直接 PUT 会被拒——解开并只保留可重建项
  const rawSettings = (mappings[sourceIndex]!.settings ?? {}) as Record<
    string,
    unknown
  >;
  const inner =
    (rawSettings["index"] as Record<string, unknown> | undefined) ??
    rawSettings;
  const replayable: Record<string, unknown> = {};
  const skipPrefixes = [
    "index.creation_date",
    "index.uuid",
    "index.version",
    "index.provided_name",
    "creation_date",
    "uuid",
    "version",
    "provided_name",
    "number_of_shards",
    "number_of_replicas",
  ];
  for (const [k, v] of Object.entries(inner)) {
    const flat = k.startsWith("index.") ? k : `index.${k}`;
    if (skipPrefixes.some((p) => flat === p || flat.startsWith(`${p}.`)))
      continue;
    replayable[flat] = v;
  }
  await os.createIndex(drillIndex, {
    settings: {
      ...replayable,
      "index.number_of_shards": 1,
      "index.number_of_replicas": 0,
    },
    mappings: mappings[sourceIndex]!.mappings,
  });
  console.log(
    `[drill-os] 重建索引 ${drillIndex}（mapping 重放自 ${sourceIndex}）`,
  );

  const ops: string[] = [];
  for (const r of rows) {
    // _id 与 indexer.chunkDocId 同构：tenant|doc|version| + chunkId
    // （chunk_id 仅在 (doc,version) 内唯一，同 hash 的多文档会撞 id）
    ops.push(
      JSON.stringify({
        index: {
          _index: drillIndex,
          _id: `${r.tenant_id}|${r.doc_id}|${r.version_id}|${r.chunk_id}`,
        },
      }),
    );
    // 与 indexer.osDoc 同构：body=chunk 正文、codes=编号抽取、
    // section_path 以 " › " 拼接、state 直接写 active（raw_chunk 已是 active）
    ops.push(
      JSON.stringify({
        tenant_id: r.tenant_id,
        doc_id: r.doc_id,
        version_id: r.version_id,
        generation_id: r.generation_id,
        chunk_id: r.chunk_id,
        parent_chunk_id: r.parent_chunk_id,
        role: r.role,
        kind: r.kind,
        state: "active",
        acl_tokens: r.acl_tokens,
        security_domain: r.security_domain,
        authority_level: r.authority_level,
        language: r.language,
        provenance: r.provenance,
        block_ids: r.block_ids,
        chunk_hash: r.chunk_hash,
        ir_hash: r.ir_hash,
        effective_from: r.effective_from,
        effective_to: r.effective_to,
        page: r.page,
        doc_title: r.doc_title,
        section_path: r.section_path.join(" › "),
        body: r.text,
        context_prefix: r.context_prefix,
        codes: extractCodes(`${r.context_prefix}\n${r.text}`),
        embedding: r.embedding,
        bbox: r.bbox,
        table_ref: r.table_ref,
      }),
    );
  }
  for (let i = 0; i < ops.length; i += 2000) {
    await os.bulk(ops.slice(i, i + 2000));
  }
  await os.refresh(drillIndex);

  const count = await os.count(drillIndex);
  if (count !== rows.length) {
    throw new Error(`重建数量不符：OS ${count} ≠ PG ${rows.length}`);
  }
  console.log(`[drill-os] chunk 数一致：${count}`);

  const sampled = await os.search(drillIndex, {
    size: 20,
    query: { match_all: {} },
    _source: ["chunk_id", "chunk_hash"],
  });
  const byChunk = new Map(rows.map((r) => [r.chunk_id, r.chunk_hash]));
  for (const hit of sampled.hits) {
    const src = hit._source as { chunk_id: string; chunk_hash: string };
    const pgHash = byChunk.get(src["chunk_id"]);
    if (pgHash !== src["chunk_hash"]) {
      throw new Error(`chunk_hash 不一致: ${src["chunk_id"]}`);
    }
  }
  console.log(`[drill-os] 抽样 chunk_hash 一致（${sampled.hits.length} 条）`);

  // smartcn 分词能力恢复（本地 compose 的 OS 未开安全插件，直接 fetch）
  const analyzeRes = await fetch(`${osNode}/${drillIndex}/_analyze`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ analyzer: "smartcn", text: "差旅报销制度测试" }),
  });
  if (!analyzeRes.ok)
    throw new Error(`_analyze 失败: HTTP ${analyzeRes.status}`);
  const analyzed = (await analyzeRes.json()) as { tokens: { token: string }[] };
  if (analyzed.tokens.length < 2) throw new Error("smartcn 分词未恢复");
  console.log(
    `[drill-os] smartcn 分词 ${analyzed.tokens.length} 段 ✓（${analyzed.tokens.map((t) => t.token).join("/")}）`,
  );

  await os.deleteIndex(drillIndex);
  console.log("[drill-os] 临时索引已清理");
  await pool.end();
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
