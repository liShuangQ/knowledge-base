/**
 * 索引代际管理（设计 §4.6/§5 index_generation）。
 * - 同指纹代际可复用：active 代际直接承接单文档增量索引
 * - 蓝绿重建：新物理索引 building → 全量构建 → ready 校验 → 激活（manifest 翻转 +
 *   别名切换，先挂新再摘旧，查询按 manifest 代际过滤 → 无空窗）
 * - 激活与 manifest 翻转同事务；别名只做运维路由，不承担正确性（§4.6.1）
 */
import type { Pool, PoolClient } from "pg";
import {
  CHUNKER_VERSION,
  CONTEXTUALIZER_VERSION,
  INDEX_PIPELINE_VERSION,
  MAPPING_VERSION,
  pipelineFingerprint,
  type EmbeddingConfig,
  type IndexPipeline,
} from "./pipelineVersion.js";
import { MOCK_EMBEDDING_DIM, MOCK_EMBEDDING_MODEL } from "./embedding.js";
import type { OpenSearchClient } from "./opensearch.js";
import { physicalIndexName } from "./opensearch.js";
import { buildChunkMapping } from "./mapping.js";

export const ALIAS_READ = "kb-chunks-read";
export const ALIAS_WRITE = "kb-chunks-write";

export interface GenerationRow {
  generation_id: string;
  pipeline: IndexPipeline;
  fingerprint: string;
  status: "building" | "ready" | "active" | "retired";
  physical_index: string;
  stats: { docs?: number; chunks?: number };
}

/** 环境驱动管线配置（缺省确定性 mock；真实 provider 经 env 接入，缺失 fail closed） */
export function resolvePipeline(): IndexPipeline {
  const provider = (process.env["EMBEDDING_PROVIDER"] ?? "mock") as
    "mock" | "openai";
  const embedding: EmbeddingConfig =
    provider === "openai"
      ? {
          provider,
          model: process.env["EMBEDDING_MODEL"] ?? "",
          dimension: Number(process.env["EMBEDDING_DIM"] ?? 0),
        }
      : {
          provider,
          model: MOCK_EMBEDDING_MODEL,
          dimension: MOCK_EMBEDDING_DIM,
        };
  if (provider === "openai") {
    if (
      !embedding.model ||
      !Number.isInteger(embedding.dimension) ||
      embedding.dimension <= 0
    ) {
      throw new Error(
        "EMBEDDING_PROVIDER=openai 需要 EMBEDDING_MODEL 与正整数 EMBEDDING_DIM（fail closed）",
      );
    }
  }
  return {
    index_pipeline_version: INDEX_PIPELINE_VERSION,
    chunker: CHUNKER_VERSION,
    contextualizer: CONTEXTUALIZER_VERSION,
    embedding,
    mapping_version: MAPPING_VERSION,
  };
}

interface GenRow {
  generation_id: string;
  pipeline: IndexPipeline;
  fingerprint: string;
  status: GenerationRow["status"];
  physical_index: string;
  stats: { docs?: number; chunks?: number };
}

function mapGen(r: GenRow): GenerationRow {
  return {
    generation_id: r.generation_id,
    pipeline: r.pipeline,
    fingerprint: r.fingerprint,
    status: r.status,
    physical_index: r.physical_index,
    stats: r.stats ?? {},
  };
}

export async function getActiveGeneration(
  q: Pool | PoolClient,
): Promise<GenerationRow | null> {
  const { rows } = await q.query<GenRow>(
    `SELECT generation_id, pipeline, fingerprint, status, physical_index, stats
     FROM index_generation WHERE status = 'active'
     ORDER BY activated_at DESC LIMIT 1`,
  );
  return rows[0] ? mapGen(rows[0]) : null;
}

/**
 * 确保存在同指纹的 active 代际：命中即复用。
 * - 系统尚无任何 active 代际（首次启用）：新建并激活空代际（正确，尚无可见内容）
 * - 存在 active 但指纹不同（管线已变更）：fail closed 抛错——激活空新代际会把全部
 *   manifest 指到空索引；必须先走 rebuildGeneration 全量蓝绿重建
 */
export class PipelineChangedError extends Error {}

export async function ensureActiveGeneration(
  pool: Pool,
  os: OpenSearchClient,
  pipeline: IndexPipeline,
): Promise<GenerationRow> {
  // 并发任务（如重启后积压事件同时触发多个 index job）必须串行决策：
  // 会话级 advisory lock 覆盖「检查→创建→激活」全程，防止重复建代际与
  // 反复全局提升 manifest token
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727007)");
    const existing = await getActiveGeneration(client);
    if (existing) {
      if (existing.fingerprint !== pipelineFingerprint(pipeline)) {
        throw new PipelineChangedError(
          `索引管线指纹已变更（active=${existing.fingerprint}，当前=${pipelineFingerprint(pipeline)}）；` +
            `单文档索引拒绝写入旧向量空间，请执行蓝绿重建（rebuild_index）`,
        );
      }
      return existing;
    }
    // 防空窗守卫：库中已有已发布版本（或账本 chunk）时，激活空新代际会把全部
    // manifest 指到空索引 → 必须走 rebuildGeneration 全量蓝绿重建（fail closed）
    const residual = await client.query<{ published: string; chunks: string }>(
      `SELECT (SELECT COUNT(*) FROM source_version WHERE status = 'published') AS published,
              (SELECT COUNT(*) FROM raw_chunk WHERE state = 'active') AS chunks`,
    );
    const r = residual.rows[0];
    if (Number(r?.published ?? 0) > 0 || Number(r?.chunks ?? 0) > 0) {
      throw new PipelineChangedError(
        "无 active 索引代际但库中仍有已发布内容：拒绝激活空代际（防空窗），请执行 rebuild_index",
      );
    }
    const created = await createGeneration(pool, os, pipeline);
    await activateGeneration(pool, os, created.generation_id);
    const g = await getActiveGeneration(pool);
    if (!g) throw new Error("激活后读取不到 active 代际（不应发生）");
    return g;
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(727007)")
      .catch(() => undefined);
    client.release();
  }
}

/** 建新代际（building）+ 创建物理索引（advisory lock 序号防并发重号） */
export async function createGeneration(
  pool: Pool,
  os: OpenSearchClient,
  pipeline: IndexPipeline,
): Promise<GenerationRow> {
  const fingerprint = pipelineFingerprint(pipeline);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(727005)");
    // 序号取 MAX+1 而非 COUNT+1：building 残留被清理后会留下序号空洞，
    // COUNT+1 会与现存 id 撞主键（Step 10 真实嵌入切换期实测踩坑）。
    // H2 修正：按主键前缀（generation_id LIKE 'gen:<fp>:%'）而非
    // fingerprint 列过滤——主键由 id 全串构成，fingerprint 列与 id 指纹段
    // 错位的历史脏行会让按列过滤的 MAX 少算，重建时撞主键（实测复现）
    const { rows } = await client.query<{ n: string }>(
      `SELECT COALESCE(MAX((regexp_match(generation_id, ':([0-9]+)$'))[1]::int), 0) AS n
       FROM index_generation WHERE generation_id LIKE 'gen:' || $1 || ':%'`,
      [fingerprint],
    );
    const seq = Number(rows[0]?.n ?? 0) + 1;
    const generationId = `gen:${fingerprint}:${seq}`;
    const physical = physicalIndexName(generationId);
    await client.query(
      `INSERT INTO index_generation (generation_id, pipeline, fingerprint, status,
                                     physical_index, alias_read, alias_write)
       VALUES ($1, $2, $3, 'building', $4, $5, $6)`,
      [
        generationId,
        JSON.stringify(pipeline),
        fingerprint,
        physical,
        ALIAS_READ,
        ALIAS_WRITE,
      ],
    );
    await client.query("COMMIT");
    await os.createIndex(
      physical,
      buildChunkMapping({ embedding: pipeline.embedding }),
    );
    return {
      generation_id: generationId,
      pipeline,
      fingerprint,
      status: "building",
      physical_index: physical,
      stats: {},
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 激活代际（全局指针翻转）：building/ready → active，旧 active → retired；
 * 全部 manifest 的 active_index_generation 原子翻到新代际；别名先挂新再摘旧。
 * 调用前提：新代际内容已构建并通过校验（rebuildGeneration 内做）。
 */
export async function activateGeneration(
  pool: Pool,
  os: OpenSearchClient,
  generationId: string,
): Promise<void> {
  const client = await pool.connect();
  let previous: string | null = null;
  let physical: string | null = null;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(727006)");
    const cur = await client.query<{ physical_index: string; status: string }>(
      `SELECT physical_index, status FROM index_generation
       WHERE generation_id = $1 FOR UPDATE`,
      [generationId],
    );
    const row = cur.rows[0];
    if (!row) throw new Error(`代际不存在: ${generationId}`);
    if (row.status !== "building" && row.status !== "ready") {
      throw new Error(`代际 ${generationId} 状态 ${row.status} 不可激活`);
    }
    physical = row.physical_index;
    const old = await client.query<{ physical_index: string }>(
      `SELECT physical_index FROM index_generation
       WHERE status = 'active' AND generation_id <> $1 FOR UPDATE`,
      [generationId],
    );
    previous = old.rows[0]?.physical_index ?? null;
    // 1) 别名先挂新（双挂窗口：旧 manifest 查旧代际、新 manifest 查新代际，均命中）
    await os.aliasAdd(ALIAS_READ, physical);
    await os.aliasAdd(ALIAS_WRITE, physical);
    // 2) DB 原子翻转：状态 + manifest 代际指针 + chunk 状态（同事务）
    if (previous) {
      await client.query(
        `UPDATE index_generation SET status = 'retired', retired_at = now()
         WHERE status = 'active' AND generation_id <> $1`,
        [generationId],
      );
    }
    await client.query(
      `UPDATE index_generation
       SET status = 'active', activated_at = now(), ready_at = COALESCE(ready_at, now())
       WHERE generation_id = $1`,
      [generationId],
    );
    await client.query(
      `UPDATE query_visibility_manifest SET active_index_generation = $1,
          fencing_token = fencing_token + 1, updated_at = now()`,
      [generationId],
    );
    await client.query(
      `UPDATE raw_chunk SET state = 'active', updated_at = now()
       WHERE generation_id = $1 AND state = 'staged'`,
      [generationId],
    );
    await client.query(
      `UPDATE raw_chunk SET state = 'retired', updated_at = now()
       WHERE generation_id <> $1 AND state = 'active'
         AND generation_id IN (SELECT generation_id FROM index_generation WHERE status = 'retired')`,
      [generationId],
    );
    await client.query(
      `INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type, aggregate_id, payload, priority)
       VALUES (gen_random_uuid()::text, 'system', 'index_generation.activated',
               'index_generation', $1, $2::jsonb, 3)`,
      [
        generationId,
        JSON.stringify({
          generation_id: generationId,
          previous_index: previous,
        }),
      ],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  // 3) 摘旧：DB 翻转完成后旧索引退出别名（此前双挂保证无空窗）
  if (previous && physical) {
    await os.aliasRemove(ALIAS_READ, previous);
    await os.aliasRemove(ALIAS_WRITE, previous);
  }
}
