/**
 * 索引服务（Step 5）：任务/事件与 @kb/retrieval 编排器的桥。
 * - outbox：version.parsed / version.quality_review_decided(approve) → 入队 index_version
 * - job：index_version / apply_tombstone / reindex_doc_acl / rebuild_index
 * - 治理：删除文档（栅栏+tombstone）、撤版（current 回退或阻断）
 * 日志只输出 id/状态/计数，不输出块文本与原文（硬规则 8）。
 */
import type { Pool, PoolClient } from "pg";
import {
  AclMissingError,
  OpenSearchClient,
  PipelineChangedError,
  applyTombstone,
  buildEmbedder,
  indexVersion,
  rebuildGeneration,
  reindexDocAcl,
  resolvePipeline,
  INDEX_PIPELINE_VERSION,
  blockDocument,
  ManifestBlockedError,
  StaleFencingTokenError,
  VersionStateError,
  type EmbeddingProvider,
} from "@kb/retrieval";
import type { JobRecord, OutboxRecord } from "../lib/queue.js";
import { enqueueJob, insertOutboxEvent } from "../lib/queue.js";
import { appendRevocation } from "./revocationJournal.js";

export interface IndexServiceDeps {
  pool: Pool;
  os: OpenSearchClient;
  embedder: EmbeddingProvider;
}

export function buildOsClientFromEnv(): OpenSearchClient {
  return new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
}

export function buildEmbedderFromEnv(): EmbeddingProvider {
  return buildEmbedder(resolvePipeline().embedding);
}

/** 生产装配（env 驱动；缺省确定性 mock，真实 provider 经 env 接入） */
export function buildIndexServiceDeps(pool: Pool): IndexServiceDeps {
  return {
    pool,
    os: buildOsClientFromEnv(),
    embedder: buildEmbedderFromEnv(),
  };
}

// ---------------------------------------------------------------------------
// job handlers
// ---------------------------------------------------------------------------

export async function runIndexVersionJob(
  deps: IndexServiceDeps,
  job: JobRecord,
): Promise<void> {
  const p = (job.payload ?? {}) as Record<string, string | undefined>;
  if (!p["tenant_id"] || !p["doc_id"] || !p["version_id"]) {
    throw new Error(`index_version payload 缺少定位字段: job ${job.id}`);
  }
  const result = await indexVersion(deps, {
    tenantId: p["tenant_id"],
    docId: p["doc_id"],
    versionId: p["version_id"],
  });
  // AclMissing 属确定性失败：重试无意义，任务记成功并留 failed 原因在版本上？
  // ——不：保持显式失败语义，由下面 filter 决定
  void result;
}

/**
 * AclMissingError / VersionStateError 属确定性失败（重试无意义）：
 * 让任务成功完成但记录告警事件，避免死信堆积；其余错误（OS 不可达、栅栏竞态）
 * 按普通失败走重试/退避。
 */
export async function runIndexVersionJobSafe(
  deps: IndexServiceDeps,
  job: JobRecord,
): Promise<void> {
  try {
    await runIndexVersionJob(deps, job);
  } catch (err) {
    if (
      err instanceof AclMissingError ||
      err instanceof VersionStateError ||
      err instanceof PipelineChangedError
    ) {
      await insertOutboxEvent(deps.pool, {
        event_type: "index_version.rejected",
        tenant_id: job.tenant_id,
        aggregate_type: "job",
        aggregate_id: String(job.id),
        payload: {
          job_id: job.id,
          doc_id: (job.payload as Record<string, string>)["doc_id"],
          version_id: (job.payload as Record<string, string>)["version_id"],
          reason: err.message.slice(0, 500),
        },
        priority: 4,
      }).catch(() => undefined);
      return; // 确定性失败：不重试
    }
    throw err;
  }
}

export async function runApplyTombstoneJob(
  deps: IndexServiceDeps,
  job: JobRecord,
): Promise<void> {
  const p = (job.payload ?? {}) as Record<string, number | undefined>;
  if (!p["tombstone_id"])
    throw new Error(`apply_tombstone payload 缺少 tombstone_id`);
  await applyTombstone(deps, Number(p["tombstone_id"]));
}

export async function runReindexDocAclJob(
  deps: IndexServiceDeps,
  job: JobRecord,
): Promise<void> {
  const p = (job.payload ?? {}) as Record<string, string | undefined>;
  if (!p["tenant_id"] || !p["doc_id"]) {
    throw new Error(`reindex_doc_acl payload 缺少定位字段`);
  }
  await reindexDocAcl(deps, { tenantId: p["tenant_id"], docId: p["doc_id"] });
}

export async function runRebuildIndexJob(
  deps: IndexServiceDeps,
  job: JobRecord,
): Promise<void> {
  const p = (job.payload ?? {}) as Record<string, boolean | undefined>;
  await rebuildGeneration(deps, { force: p["force"] === true });
}

// ---------------------------------------------------------------------------
// outbox handlers（事务事件 → 索引任务）
// ---------------------------------------------------------------------------

export async function handleVersionParsed(
  deps: IndexServiceDeps,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string>;
  if (p["quality"] && p["quality"] !== "passed") return; // 复核/失败版本不索引
  if (!p["doc_id"] || !p["version_id"]) return; // 契约不符：忽略（不伪造索引）
  await enqueueIndexJob(deps, event.tenant_id, p["doc_id"], p["version_id"]);
}

export async function handleQualityReviewDecided(
  deps: IndexServiceDeps,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string>;
  if (p["decision"] !== "approve") return;
  if (!p["doc_id"] || !p["version_id"]) return;
  await enqueueIndexJob(deps, event.tenant_id, p["doc_id"], p["version_id"]);
}

export async function handleAclReplaced(
  deps: IndexServiceDeps,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string>;
  await enqueueJob(deps.pool, {
    tenant_id: event.tenant_id,
    job_type: "reindex_doc_acl",
    idempotency_key: `acl:${event.tenant_id}/${p["doc_id"]}:${new Date()
      .toISOString()
      .slice(0, 14)}`,
    priority: 3,
    payload: { tenant_id: event.tenant_id, doc_id: p["doc_id"] },
  });
}

async function enqueueIndexJob(
  deps: IndexServiceDeps,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<void> {
  if (!docId || !versionId) return;
  await enqueueJob(deps.pool, {
    tenant_id: tenantId,
    job_type: "index_version",
    idempotency_key: `index:${docId}/${versionId}:${INDEX_PIPELINE_VERSION}`,
    priority: 3,
    payload: { tenant_id: tenantId, doc_id: docId, version_id: versionId },
  });
}

// ---------------------------------------------------------------------------
// 治理：删除 / 撤版（先栅栏后清理；同事务落 tombstone 与任务）
// ---------------------------------------------------------------------------

export class GovernanceIndexError extends Error {}

/**
 * 回收站的删除登记（ADR-0008）：与删除闭环同事务写入，记下原文件位置与保留期到期时间，
 * 供回收站列表与恢复使用。同一篇文档同时至多一条「回收站中」的登记（部分唯一索引），
 * 重复删除 / 并发删除用 ON CONFLICT DO NOTHING 吸收。
 * currentRow 为 null（补登记路径：引入回收站之前删除的文档）时，取该文档最新版本的原文件位置。
 */
async function ensureDeletionRegistry(
  client: PoolClient,
  input: { tenantId: string; docId: string; reason: string; actor: string },
  currentRow: {
    version_id: string;
    storage_key: string;
    content_hash: string;
    original_filename: string | null;
    size_bytes: number | string;
  } | null,
): Promise<void> {
  const retention = await client.query<{ recycle_retention_days: number }>(
    `SELECT recycle_retention_days FROM tenant WHERE tenant_id = $1`,
    [input.tenantId],
  );
  const days = Math.max(
    1,
    Number(retention.rows[0]?.recycle_retention_days ?? 30),
  );
  let snapshot = currentRow;
  if (!snapshot) {
    const fallback = await client.query<{
      version_id: string;
      storage_key: string;
      content_hash: string;
      original_filename: string | null;
      size_bytes: number | string;
    }>(
      `SELECT version_id, storage_key, content_hash, original_filename, size_bytes
         FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2
        ORDER BY recorded_at DESC, id DESC LIMIT 1`,
      [input.tenantId, input.docId],
    );
    snapshot = fallback.rows[0] ?? null;
  }
  if (!snapshot) return; // 没有任何版本（理论上删除前必有），不登记
  await client.query(
    `INSERT INTO document_deletion
       (tenant_id, doc_id, version_id, storage_key, content_hash,
        original_filename, size_bytes, deleted_by, reason, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(days => $10))
     ON CONFLICT (tenant_id, doc_id) WHERE status = 'deleted' DO NOTHING`,
    [
      input.tenantId,
      input.docId,
      snapshot.version_id,
      snapshot.storage_key,
      snapshot.content_hash,
      snapshot.original_filename,
      Number(snapshot.size_bytes) || 0,
      input.actor,
      input.reason.slice(0, 200),
      days,
    ],
  );
}

/** 删除文档：manifest 阻断 + token++ + 全版本终态化 + tombstone（物理清理异步） */
export async function deleteDocument(
  deps: IndexServiceDeps,
  input: { tenantId: string; docId: string; reason: string; actor: string },
): Promise<{ fencingToken: number; tombstoneId: number; versions: number }> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const doc = await client.query<{ current_version_id: string | null }>(
      `SELECT current_version_id FROM source_document
      WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [input.tenantId, input.docId],
    );
    if (doc.rowCount === 0) {
      throw new GovernanceIndexError(`文档不存在: ${input.docId}`);
    }
    // 已经删过的文档：整文档墓碑已经在（落地中或已落地），这次是空操作。
    // 不这样做的话，每重复删一次就再多一条墓碑任务和一批 Wiki 失效任务——
    // 批量清理历史残留时会把任务队列塞满，后面新上传的文档要排在它们后面。
    // 唯一要做的是补登记：引入回收站之前删除的文档没有 document_deletion 行，
    // 再删一次（幂等）把它们补进回收站，管理员才有恢复入口
    const existing = await client.query<{
      id: number;
      fencing_token: number | string;
    }>(
      `SELECT t.id, COALESCE(m.fencing_token, 0) AS fencing_token
         FROM index_tombstone t
         LEFT JOIN query_visibility_manifest m
           ON m.tenant_id = t.tenant_id AND m.doc_id = t.doc_id
        WHERE t.tenant_id = $1 AND t.doc_id = $2 AND t.scope = 'document'
        ORDER BY t.id DESC LIMIT 1`,
      [input.tenantId, input.docId],
    );
    if (existing.rows.length > 0) {
      await ensureDeletionRegistry(client, input, null);
      // ADR-0010：幂等重删也补 journal——首次删除的事务若在 journal 落盘前失败，
      // 重删是唯一的补录机会（追加-only 表，ON CONFLICT 语义由查询侧保证）
      await appendRevocation(client, {
        event_type: "document.deleted",
        tenant_id: input.tenantId,
        doc_id: input.docId,
        version_id: null,
        content_hash: null,
        actor: input.actor,
      });
      await client.query("COMMIT");
      return {
        fencingToken: Number(existing.rows[0]!.fencing_token),
        tombstoneId: existing.rows[0]!.id,
        versions: 0,
      };
    }
    // 删除时的当前版本：登记里记下它的原文件位置，恢复时按它取回
    const current = doc.rows[0]!.current_version_id
      ? await client.query<{
          version_id: string;
          storage_key: string;
          content_hash: string;
          original_filename: string | null;
          size_bytes: number | string;
        }>(
          `SELECT version_id, storage_key, content_hash, original_filename, size_bytes
             FROM source_version
            WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
          [input.tenantId, input.docId, doc.rows[0]!.current_version_id],
        )
      : { rows: [] as [] };
    const currentRow = current.rows[0];
    const { fencingToken } = await blockDocument(
      client,
      input.tenantId,
      input.docId,
      `deleted: ${input.reason}`.slice(0, 200),
    );
    // published → blocked → tombstoned（两次合法转换）；其余非终态版本留在原状态，
    // 但 manifest 已阻断：任何后续发布/激活任务都会 fail closed
    await client.query(
      `UPDATE source_version SET status = 'blocked', updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND status = 'published'`,
      [input.tenantId, input.docId],
    );
    const v = await client.query<{ id: string }>(
      `UPDATE source_version SET status = 'tombstoned', retired_at = now(),
              updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND status = 'blocked'
       RETURNING id`,
      [input.tenantId, input.docId],
    );
    await client.query(
      `UPDATE source_document SET current_version_id = NULL, updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2`,
      [input.tenantId, input.docId],
    );
    const tombstone = await client.query<{ id: number }>(
      `SELECT id FROM index_tombstone
       WHERE tenant_id = $1 AND doc_id = $2 AND applied_at IS NULL
       ORDER BY id DESC LIMIT 1`,
      [input.tenantId, input.docId],
    );
    const tombstoneId = tombstone.rows[0]!.id;
    await enqueueJob(client, {
      tenant_id: input.tenantId,
      job_type: "apply_tombstone",
      idempotency_key: `tomb:${input.tenantId}/${input.docId}:doc:${tombstoneId}`,
      priority: 1,
      payload: {
        tombstone_id: tombstoneId,
        tenant_id: input.tenantId,
        doc_id: input.docId,
      },
    });
    await insertOutboxEvent(client, {
      event_type: "document.tombstoned",
      tenant_id: input.tenantId,
      aggregate_type: "source_document",
      aggregate_id: input.docId,
      payload: {
        doc_id: input.docId,
        reason: input.reason.slice(0, 200),
        actor: input.actor,
        fencing_token: fencingToken,
      },
      priority: 2,
    });
    await ensureDeletionRegistry(client, input, currentRow ?? null);
    // ADR-0010：撤销台账——与删除同事务落一条 journal，供备份恢复后重放（幂等），
    // 防止快照把「已删除」状态回滚成可见。版本定位优先取删除时的当前版本；
    // 上传后未发布即删（current 为空）则取该 doc 任意最新版本行——保证回放时
    // 能补齐回收站登记（登记需要 version_id/storage_key/content_hash）
    const journalRow = currentRow
      ? currentRow
      : ((
          await client.query<{
            version_id: string;
            storage_key: string;
            content_hash: string;
          }>(
            `SELECT version_id, storage_key, content_hash FROM source_version
              WHERE tenant_id = $1 AND doc_id = $2
              ORDER BY recorded_at DESC, id DESC LIMIT 1`,
            [input.tenantId, input.docId],
          )
        ).rows[0] ?? null);
    await appendRevocation(client, {
      event_type: "document.deleted",
      tenant_id: input.tenantId,
      doc_id: input.docId,
      version_id: journalRow?.version_id ?? null,
      content_hash: journalRow?.content_hash ?? null,
      actor: input.actor,
    });
    await client.query("COMMIT");
    return {
      fencingToken,
      tombstoneId,
      versions: v.rows.length,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 撤版：当前版本退出查询。有 fallback → current 回退到 fallback（旧版恢复可见）；
 * 无 fallback → manifest 阻断（该文档不可见）。版本 published→blocked，tombstone
 * 只清该版本 chunk。迟到 index 任务被栅栏拒绝，不得复活。
 */
export async function retireVersion(
  deps: IndexServiceDeps,
  input: {
    tenantId: string;
    docId: string;
    versionId: string;
    reason: string;
    actor: string;
  },
): Promise<{ mode: "fallback" | "blocked"; fencingToken: number }> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const v = await client.query<{ status: string }>(
      `SELECT status FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3 FOR UPDATE`,
      [input.tenantId, input.docId, input.versionId],
    );
    if (v.rows.length === 0) {
      throw new GovernanceIndexError(
        `版本不存在: ${input.docId}/${input.versionId}`,
      );
    }
    if (v.rows[0]!.status !== "published") {
      throw new GovernanceIndexError(
        `仅 published 版本可撤版（当前 ${v.rows[0]!.status}）`,
      );
    }
    const m = await client.query<{
      current_version_id: string | null;
      fallback_version_id: string | null;
      fencing_token: string;
    }>(
      `SELECT current_version_id, fallback_version_id, fencing_token
       FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [input.tenantId, input.docId],
    );
    const manifest = m.rows[0];
    if (!manifest || manifest.current_version_id !== input.versionId) {
      throw new GovernanceIndexError(
        `版本不是当前可见版本（current=${manifest?.current_version_id ?? "无"}），不能撤版`,
      );
    }
    let mode: "fallback" | "blocked";
    if (manifest.fallback_version_id) {
      mode = "fallback";
      await client.query(
        `UPDATE query_visibility_manifest
         SET current_version_id = $3, fallback_version_id = NULL,
             fencing_token = fencing_token + 1, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [input.tenantId, input.docId, manifest.fallback_version_id],
      );
      await client.query(
        `UPDATE source_document SET current_version_id = $3, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [input.tenantId, input.docId, manifest.fallback_version_id],
      );
    } else {
      mode = "blocked";
      await blockDocument(
        client,
        input.tenantId,
        input.docId,
        `version_retired: ${input.reason}`.slice(0, 200),
        { versionId: input.versionId },
      );
      await client.query(
        `UPDATE query_visibility_manifest SET current_version_id = NULL,
             updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [input.tenantId, input.docId],
      );
      await client.query(
        `UPDATE source_document SET current_version_id = NULL, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [input.tenantId, input.docId],
      );
    }
    await client.query(
      `UPDATE source_version SET status = 'blocked', retired_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [input.tenantId, input.docId, input.versionId],
    );
    const tombstone = await client.query<{ id: number }>(
      `SELECT id FROM index_tombstone
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3 AND applied_at IS NULL
       ORDER BY id DESC LIMIT 1`,
      [input.tenantId, input.docId, input.versionId],
    );
    if (tombstone.rows[0]) {
      await enqueueJob(client, {
        tenant_id: input.tenantId,
        job_type: "apply_tombstone",
        idempotency_key: `tomb:${input.tenantId}/${input.docId}:${input.versionId}:${tombstone.rows[0]!.id}`,
        priority: 1,
        payload: {
          tombstone_id: tombstone.rows[0]!.id,
          tenant_id: input.tenantId,
          doc_id: input.docId,
        },
      });
    }
    await insertOutboxEvent(client, {
      event_type: "version.retired",
      tenant_id: input.tenantId,
      aggregate_type: "source_version",
      aggregate_id: `${input.docId}/${input.versionId}`,
      payload: {
        doc_id: input.docId,
        version_id: input.versionId,
        mode,
        reason: input.reason.slice(0, 200),
        actor: input.actor,
      },
      priority: 2,
    });
    await client.query("COMMIT");
    return { mode, fencingToken: Number(manifest.fencing_token) + 1 };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export {
  AclMissingError,
  ManifestBlockedError,
  StaleFencingTokenError,
  VersionStateError,
};
