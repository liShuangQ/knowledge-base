/**
 * 回收站到期清除与手动清除（批次4 / ADR-0008 §4——第一版关闭，本次补齐）。
 *
 * 清除 = 现有删除闭环已做的一切**保持不变**（阻断、终态、墓碑、审计都在），
 * 加上物理清除：
 * 1. 原文件从对象存储删除（按登记的 storage_key）；
 * 2. 账本行清理：source_version（级联清 document_ir/raw_chunk/quality_review_item）、
 *    source_acl、graph_edge、wiki_claim_source_ref；query_visibility_manifest **保留并保持
 *    blocked**（终审门——留着它迟到任务与恢复流程才进不来）；source_document 保留
 *    （document_deletion/index_tombstone 对它 ON DELETE CASCADE，删了会连登记骨架和
 *    墓碑一起消失，违反「证明删过 + 阻止复活」）；
 * 3. document_deletion 置 purged（骨架保留：谁删的、何时清的——回收站列表可见「已彻底删除」）；
 * 4. 撤销台账记 document.purged（ADR-0010）——备份恢复的回放遇到 purged 事件时
 *    同样把账本行清掉（内容已物理删除，不得随快照复活）。
 *
 * 触发方式：
 * - 到期自动：runner tick 的时钟投递（每小时窗口入队 purge_due job，见 app.ts 调度投递）
 * - 手动立即：POST /admin/recycle/:docId/purge（kb-admin；管理员对敏感文档的即时处置）
 *
 * 前置条件（与 ADR-0008 一致）：处于删除状态（到期自动清除另要求已满保留期；
 * 手动清除豁免保留期——管理员显式处置，但同样要求文档处于删除状态，不能清除
 * 一篇「正常」文档，那是删除接口的事）。
 */
import type { Pool } from "pg";
import type { S3ObjectStore } from "../lib/objectStore.js";
import { writeSecurityAuditHard } from "./securityAudit.js";
import { appendRevocation } from "./revocationJournal.js";

export class PurgeError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "PurgeError";
  }
}

/** 到期登记（调度器投递用；上限防单轮过载） */
export interface DuePurgeEntry {
  tenant_id: string;
  doc_id: string;
}

/** 找出「删除状态 + 已到期」的登记（时钟投递每小时查一次；limit 防单轮过载） */
export async function findDuePurges(
  pool: Pool,
  limit: number,
): Promise<DuePurgeEntry[]> {
  const { rows } = await pool.query<{ tenant_id: string; doc_id: string }>(
    `SELECT tenant_id, doc_id FROM document_deletion
      WHERE status = 'deleted' AND due_at <= now()
      ORDER BY due_at ASC LIMIT $1`,
    [limit],
  );
  return rows;
}

export interface PurgeResult {
  doc_id: string;
  /** 物理删除的对象数（0 = 原文件已不在，视为已清除——幂等） */
  objects_deleted: number;
  /** 清掉的账本行数（不含级联） */
  ledger_rows_cleared: number;
}

/**
 * 清除一篇文档（幂等）：对象存储 → 账本行 → 登记置 purged → journal → 审计。
 * 到期自动与手动立即共用；自动传 requireRetentionElapsed=true（保留期未满 409），
 * 手动传 false（管理员显式处置，豁免保留期）。
 */
export async function purgeDocument(
  deps: { pool: Pool; objectStore: S3ObjectStore },
  input: {
    tenantId: string;
    docId: string;
    actor: string;
    requestId: string;
    /** 手动清除传 false（管理员显式处置，豁免保留期）；到期自动传 true */
    requireRetentionElapsed: boolean;
  },
): Promise<PurgeResult> {
  const { tenantId, docId } = input;
  const client = await deps.pool.connect();
  let objectsDeleted = 0;
  let ledgerRows = 0;
  try {
    await client.query("BEGIN");
    const reg = await client.query<{
      version_id: string;
      storage_key: string;
      content_hash: string;
      due_at: Date;
      status: string;
    }>(
      `SELECT version_id, storage_key, content_hash, due_at, status
         FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2
        ORDER BY deleted_at DESC LIMIT 1
        FOR UPDATE`,
      [tenantId, docId],
    );
    const entry = reg.rows[0];
    if (!entry) {
      throw new PurgeError(404, "回收站里没有这篇文档");
    }
    if (entry.status === "purged") {
      await client.query("COMMIT"); // 幂等：已清除，空操作
      return { doc_id: docId, objects_deleted: 0, ledger_rows_cleared: 0 };
    }
    if (entry.status !== "deleted") {
      throw new PurgeError(409, "文档已恢复，不能清除");
    }
    if (input.requireRetentionElapsed && entry.due_at.getTime() > Date.now()) {
      throw new PurgeError(409, "保留期未满，不能清除（到期自动清除未到时间）");
    }
    // 与 restoreDocument 同模式：锁 source_document 行，与删除接口（幂等重删）/
    // 治理视图的 manifest 更新交叉时避免双方各持一半锁的死锁窗口
    const docRow = await client.query(
      `SELECT 1 FROM source_document
        WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [tenantId, docId],
    );
    if (docRow.rowCount === 0) {
      // 登记在但骨架不在：数据不一致，fail closed（不允许清一个不存在的文档行）
      throw new PurgeError(409, "文档骨架不存在（数据不一致，请联系运维核查）");
    }

    // 1) 对象存储删原文件（失败不阻断账本清理：对象可能已被运维手工处理；
    //    残留对象成为孤儿不构成泄露——账本行已删，无人能再定位取它）。
    //    计数语义是「发起了删除」而非「对象确实存在过」——S3 DELETE 幂等，
    //    对象已不在也返回成功（前轮对象删除成功但事务回滚后重试的场景会虚高 1，
    //    对审计口径足够：记录的是处置动作）
    try {
      await deps.objectStore.delete(entry.storage_key);
      objectsDeleted = 1;
    } catch {
      objectsDeleted = 0;
    }

    // 2) 账本行清理。FK 顺序：先清引用 source_version 的表（无 FK 的三张要手动），
    //    再删 source_version（级联清 document_ir/raw_chunk/quality_review_item）
    const clear = async (sql: string) => {
      const r = await client.query(sql, [tenantId, docId]);
      const n = r.rowCount ?? 0;
      if (n > 0) ledgerRows += n;
      return n;
    };
    // graph_edge / wiki_claim_source_ref 无 FK 兜底（按 doc_id 直接清）
    await clear(`DELETE FROM graph_edge WHERE tenant_id = $1 AND doc_id = $2`);
    await clear(
      `DELETE FROM wiki_claim_source_ref WHERE tenant_id = $1 AND doc_id = $2`,
    );
    // 授权账本（source_acl_effective 是视图，随 source_acl 重建）
    await clear(`DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`);
    // source_version：删除（级联清 document_ir / raw_chunk / quality_review_item）
    await clear(
      `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
    );

    // 3) manifest 保留但保持 blocked（删除闭环的终审门；行还在、门关着——
    //    迟到的发布任务与恢复流程都会被它拦住；source_document 也保留，
    //    manifest 的 FK 指向它）
    await client.query(
      `UPDATE query_visibility_manifest
          SET blocked = true,
              block_reason = COALESCE(block_reason, 'purged'),
              current_version_id = NULL,
              fallback_version_id = NULL,
              updated_at = now()
        WHERE tenant_id = $1 AND doc_id = $2`,
      [tenantId, docId],
    );

    // 4) 登记置 purged（骨架保留：回收站列表可见「已彻底删除」与审计线索）
    const upd = await client.query(
      `UPDATE document_deletion SET status = 'purged', purged_at = now(), purged_by = $3
        WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
      [tenantId, docId, input.actor],
    );
    ledgerRows += upd.rowCount ?? 0;

    // 5) 撤销台账（ADR-0010）：清除后不可恢复——journal 记 purged，
    //    备份恢复的回放遇到 purged 事件时同样把行清掉（内容已物理删除）
    await appendRevocation(client, {
      event_type: "document.purged",
      tenant_id: tenantId,
      doc_id: docId,
      version_id: entry.version_id,
      content_hash: entry.content_hash,
      actor: input.actor,
    });

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  // 6) 审计（硬模式：清除是最高危的治理动作，审计必须落）
  await writeSecurityAuditHard(deps.pool, {
    tenant_id: tenantId,
    principal_id: input.actor,
    action: "document.purged",
    resource_type: "document",
    resource_id: docId,
    decision: "changed",
    reason: `objects=${objectsDeleted};manual=${!input.requireRetentionElapsed}`,
    request_id: input.requestId,
  });
  return {
    doc_id: docId,
    objects_deleted: objectsDeleted,
    ledger_rows_cleared: ledgerRows,
  };
}
