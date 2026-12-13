/**
 * 回收站（产品化 P0-3 / ADR-0008）：删除登记的列表与恢复。
 *
 * 删除本身走既有闭环（indexService.deleteDocument：阻断栅栏 + 版本终态化 + 整文档墓碑，
 * 内容立即不可见），并把「原文件在哪、谁删的、保留期到何时」登记进 document_deletion（同事务）。
 * 本服务负责两件事：
 * - 列表：回收站里有什么、何时到期（kb-admin）；
 * - 恢复：取回原文件，作为**一个新版本**重新走扫描 → 解析 → 质检 → 索引 → 发布。
 *   不翻转终态版本、不复用旧 chunk、不复活旧引用与已失效反馈——恢复不是「回到过去」，是重新发布。
 *
 * 安全要点：只有 kb-admin 能看、能恢复（路由层 requireAdmin）；恢复事务里解除删除时竖起的
 * 阻断栅栏（blocked=false + 栅栏令牌 +1，迟到的旧任务仍然失效）；旧版本保持 tombstoned。
 * 到期清除（硬删除）第一版不实现：原文件一直保留，行为与引入本服务之前一致。
 */
import type { Pool } from "pg";
import { S3ObjectStore } from "../lib/objectStore.js";
import { enqueueJob, insertOutboxEvent } from "../lib/queue.js";
import { writeSecurityAuditHard } from "./securityAudit.js";

export class RecycleError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "RecycleError";
  }
}

export interface RecycleItem {
  doc_id: string;
  original_filename: string | null;
  space_name: string | null;
  deleted_by: string;
  reason: string | null;
  deleted_at: string;
  due_at: string;
  /** 到期清除第一版未实现；到期之后仍可恢复，界面据此提示 */
  overdue: boolean;
  status: "deleted" | "restored";
  restored_at: string | null;
  restored_by: string | null;
}

interface RegistryRow {
  doc_id: string;
  version_id: string;
  storage_key: string;
  content_hash: string;
  original_filename: string | null;
  size_bytes: number | string;
  deleted_by: string;
  reason: string | null;
  deleted_at: Date;
  due_at: Date;
  status: "deleted" | "restored";
  restored_at: Date | null;
  restored_by: string | null;
  latest_filename: string | null;
  space_name: string | null;
  blocked: boolean;
}

/** 回收站列表（租户内）；返回 [items, total]。含已恢复的历史记录（状态徽标区分） */
export async function listRecycleBin(
  pool: Pool,
  tenantId: string,
  filter: { q?: string; limit?: number; offset?: number } = {},
): Promise<[RecycleItem[], number]> {
  const clauses = ["r.tenant_id = $1"];
  const params: unknown[] = [tenantId];
  if (filter.q) {
    params.push(`%${filter.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    clauses.push(
      `(r.doc_id ILIKE $${params.length} OR r.original_filename ILIKE $${params.length} OR latest.original_filename ILIKE $${params.length})`,
    );
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const limit = Math.min(filter.limit ?? 20, 200);
  const offset = Math.max(filter.offset ?? 0, 0);
  const { rows } = await pool.query<RegistryRow>(
    `SELECT r.doc_id, r.version_id, r.storage_key, r.content_hash,
            r.original_filename, r.size_bytes, r.deleted_by, r.reason,
            r.deleted_at, r.due_at, r.status, r.restored_at, r.restored_by,
            latest.original_filename AS latest_filename, sp.name AS space_name,
            COALESCE(m.blocked, false) AS blocked
       FROM document_deletion r
       JOIN source_document d ON d.tenant_id = r.tenant_id AND d.doc_id = r.doc_id
       LEFT JOIN space sp ON sp.tenant_id = d.tenant_id AND sp.space_id = d.space_id
       LEFT JOIN query_visibility_manifest m
         ON m.tenant_id = r.tenant_id AND m.doc_id = r.doc_id
       LEFT JOIN LATERAL (
         SELECT original_filename FROM source_version v
          WHERE v.tenant_id = r.tenant_id AND v.doc_id = r.doc_id
          ORDER BY recorded_at DESC, id DESC LIMIT 1
       ) latest ON true
      ${where}
      ORDER BY r.deleted_at DESC, r.doc_id
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const total = await pool.query<{ n: string }>(
    `SELECT count(*) AS n
       FROM document_deletion r
       JOIN source_document d ON d.tenant_id = r.tenant_id AND d.doc_id = r.doc_id
       LEFT JOIN LATERAL (
         SELECT original_filename FROM source_version v
          WHERE v.tenant_id = r.tenant_id AND v.doc_id = r.doc_id
          ORDER BY recorded_at DESC, id DESC LIMIT 1
       ) latest ON true
      ${where}`,
    params,
  );
  return [
    rows.map((r) => ({
      doc_id: r.doc_id,
      original_filename: r.latest_filename ?? r.original_filename,
      space_name: r.space_name,
      deleted_by: r.deleted_by,
      reason: r.reason,
      deleted_at: r.deleted_at.toISOString(),
      due_at: r.due_at.toISOString(),
      overdue: r.status === "deleted" && r.due_at.getTime() <= Date.now(),
      status: r.status,
      restored_at: r.restored_at ? r.restored_at.toISOString() : null,
      restored_by: r.restored_by,
    })),
    Number(total.rows[0]?.n ?? 0),
  ];
}

export interface RestoreResult {
  doc_id: string;
  /** 恢复产生的新版本；内容与删除前一致，但走完整的发布管线 */
  version_id: string;
  job_id: number;
}

/**
 * 恢复一篇文档：取回删除时登记的原文件，落一个新版本并入队扫描——之后与普通上传一样
 * 经扫描、解析、质检、索引发布。恢复事务里解除删除时的阻断栅栏（blocked=false + 令牌 +1）。
 */
export async function restoreDocument(
  deps: { pool: Pool; objectStore: S3ObjectStore },
  input: {
    tenantId: string;
    docId: string;
    actor: string;
    requestId: string;
  },
): Promise<RestoreResult> {
  const { tenantId, docId } = input;
  const client = await deps.pool.connect();
  let newVersionId = "";
  let jobId = -1;
  try {
    await client.query("BEGIN");
    const reg = await client.query<RegistryRow>(
      `SELECT r.doc_id, r.version_id, r.storage_key, r.content_hash,
              r.original_filename, r.size_bytes, r.deleted_by, r.reason,
              r.deleted_at, r.due_at, r.status, r.restored_at, r.restored_by
         FROM document_deletion r
        WHERE r.tenant_id = $1 AND r.doc_id = $2
        ORDER BY r.deleted_at DESC
        LIMIT 1
        FOR UPDATE OF r`,
      [tenantId, docId],
    );
    const entry = reg.rows[0];
    if (!entry) {
      throw new RecycleError(404, "回收站里没有这篇文档");
    }
    if (entry.status !== "deleted") {
      throw new RecycleError(409, "这篇文档已经恢复过，无需再次恢复");
    }
    const doc = await client.query(
      `SELECT 1 FROM source_document
        WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [tenantId, docId],
    );
    if (doc.rowCount === 0) {
      throw new RecycleError(404, "文档不存在");
    }

    // 原文先取回（不可变写入，删除不会动它）；取不到就是数据不一致，fail closed
    let bytes: Buffer;
    try {
      bytes = await deps.objectStore.get(entry.storage_key);
    } catch {
      throw new RecycleError(
        409,
        "原文件已不存在，无法恢复（请联系运维核查对象存储）",
      );
    }

    // 新版本 ID：内容哈希与前次上传相同，但同 (文档, 版本) 只能有一行——追加恢复序号
    const base = entry.content_hash.slice(
      "sha256:".length,
      "sha256:".length + 24,
    );
    const ordinal = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id LIKE $3`,
      [tenantId, docId, `ver:${base}%`],
    );
    newVersionId = `ver:${base}-r${Number(ordinal.rows[0]!.n) + 1}`;
    const taken = await client.query(
      `SELECT 1 FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [tenantId, docId, newVersionId],
    );
    if (taken.rowCount !== 0) {
      // 序号被占（理论上不会：序号按现存行数推导）；再顺延一位，恢复是显式管理动作，不追求幂等键
      newVersionId = `ver:${base}-r${Number(ordinal.rows[0]!.n) + 2}-${Date.now().toString(36)}`;
    }
    const old = await client.query<{
      declared_mime: string | null;
      detected_family: string | null;
      extension: string | null;
      original_filename: string | null;
    }>(
      `SELECT declared_mime, detected_family, extension, original_filename
         FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [tenantId, docId, entry.version_id],
    );
    const meta = old.rows[0] ?? {
      declared_mime: null,
      detected_family: null,
      extension: null,
      original_filename: entry.original_filename,
    };

    const storageKey = S3ObjectStore.quarantineKey(
      tenantId,
      docId,
      newVersionId,
      entry.content_hash,
    );
    await deps.objectStore.putImmutable(
      storageKey,
      bytes,
      meta.declared_mime ?? "application/octet-stream",
    );

    // 解除删除栅栏：blocked=false + 令牌 +1，并且清掉 current/fallback——
    // 它们指向的旧版本已 tombstoned、chunk 已物理清除，保留指针会让窗口期内的旧证据引用
    // 通过 manifest 终审（正是「复活旧引用」）。恢复的内容要等新版本走完管线发布后才可见
    await client.query(
      `UPDATE query_visibility_manifest
          SET blocked = false, block_reason = NULL,
              current_version_id = NULL, fallback_version_id = NULL,
              fencing_token = fencing_token + 1, updated_at = now()
        WHERE tenant_id = $1 AND doc_id = $2`,
      [tenantId, docId],
    );
    await client.query(
      `INSERT INTO source_version
         (tenant_id, doc_id, version_id, content_hash, storage_key, status,
          original_filename, size_bytes, declared_mime, detected_family, extension,
          uploaded_by, scan_verdict, supersedes_version_id)
       VALUES ($1, $2, $3, $4, $5, 'uploaded', $6, $7, $8, $9, $10, $11, 'pending', $12)`,
      [
        tenantId,
        docId,
        newVersionId,
        entry.content_hash,
        storageKey,
        meta.original_filename ?? entry.original_filename,
        Number(entry.size_bytes) || 0,
        meta.declared_mime,
        meta.detected_family,
        meta.extension,
        input.actor,
        entry.version_id,
      ],
    );
    await client.query(
      `UPDATE source_version SET status = 'quarantined', updated_at = now()
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [tenantId, docId, newVersionId],
    );
    await insertOutboxEvent(client, {
      event_type: "version.uploaded",
      tenant_id: tenantId,
      aggregate_type: "source_version",
      aggregate_id: `${docId}/${newVersionId}`,
      payload: {
        doc_id: docId,
        version_id: newVersionId,
        content_hash: entry.content_hash,
      },
    });
    const { job } = await enqueueJob(client, {
      tenant_id: tenantId,
      job_type: "scan_version",
      idempotency_key: `scan:${tenantId}:${docId}:${newVersionId}`,
      priority: 3,
      payload: { tenant_id: tenantId, doc_id: docId, version_id: newVersionId },
    });
    jobId = job.id;
    await client.query(
      `UPDATE document_deletion
          SET status = 'restored', restored_at = now(), restored_by = $3
        WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
      [tenantId, docId, input.actor],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await writeSecurityAuditHard(deps.pool, {
    tenant_id: tenantId,
    principal_id: input.actor,
    action: "document.restored",
    resource_type: "document",
    resource_id: docId,
    decision: "changed",
    reason: `version=${newVersionId}`,
    request_id: input.requestId,
  });
  return {
    doc_id: docId,
    version_id: newVersionId,
    job_id: jobId,
  };
}
