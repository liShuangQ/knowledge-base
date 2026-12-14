/**
 * 撤销台账（ADR-0010）：删除/清除/身份栅栏的撤销类事件，与主操作同事务写入。
 *
 * 目的：备份是整库快照，恢复会把「已删除文档的阻断、回收站登记、身份栅栏」
 * 全部回滚到备份时刻——已删内容对曾被撤权的主体重新可见、被禁用用户的旧
 * token 重新有效。journal 让恢复流程能重放这些撤销（幂等：栅栏取 max、
 * 阻断/栅栏标记重复执行无害），维持「删除即最终」的安全口径。
 *
 * document.purged（批次4 / ADR-0008 §4）：清除事件的回放是物理清理——
 * 原文件与账本行在清除事务里已删，快照回灌的行同样要清掉。
 *
 * 只记 id、时间戳、内容哈希与栅栏值——不含原文（与安全审计同边界）。
 */
import type { Pool } from "pg";
import type { Querier } from "../lib/queue.js";

export type RevocationEventType =
  "document.deleted" | "document.purged" | "identity.fenced";

export interface RevocationEntry {
  event_type: RevocationEventType;
  tenant_id: string;
  actor: string;
  doc_id?: string | null;
  version_id?: string | null;
  content_hash?: string | null;
  principal_id?: string | null;
  token_not_before?: number | null;
}

/** 与主操作同事务写入撤销台账（client 为事务内客户端；失败即随主操作回滚） */
export async function appendRevocation(
  client: Querier,
  entry: RevocationEntry,
): Promise<void> {
  await client.query(
    `INSERT INTO revocation_journal
       (event_type, tenant_id, doc_id, version_id, content_hash,
        principal_id, token_not_before, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      entry.event_type,
      entry.tenant_id,
      entry.doc_id ?? null,
      entry.version_id ?? null,
      entry.content_hash ?? null,
      entry.principal_id ?? null,
      entry.token_not_before ?? null,
      entry.actor,
    ],
  );
}

export interface ReplayResult {
  replayed_events: number;
  replayed_until: string | null;
  /** document.purged 事件篇数（批次4：物理清除重放） */
  purged_replayed: number;
}

/**
 * 撤销回放（恢复流程调用）：重放「备份时刻之后」的全部撤销事件。
 *
 * - document.deleted：manifest 置 blocked + fencing_token+1（幂等）；
 *   回收站登记若被快照回滚则补登（ON CONFLICT 保留既有 due_at 语义：重复回放不动）。
 * - document.purged（批次4）：物理清除——对象存储原文件与账本行已删，
 *   快照回滚会把行灌回来，回放同样把 source_version（级联 ir/chunk/quality）、
 *   source_acl、graph_edge、wiki_claim_source_ref 清掉，登记置 purged、
 *   manifest 置 blocked；**不补登记新 due_at**（内容已不在，恢复无意义）。
 *   登记骨架被快照回滚成 deleted 时也统一置 purged（回放后状态即最终口径）。
 * - identity.fenced：每个 (tenant, principal) 取 journal 里最大 token_not_before，
 *   仅当高于恢复库当前栅栏时落（栅栏只升不降——回放不得放宽）。
 *
 * 备份时刻之前的撤销已包含在快照内，重放无害但会空转；按 backupMetaTs 过滤
 * 是为了省事与可读，正确性不依赖它（幂等兜底）。
 */
export async function replayRevocations(
  pool: Pool,
  backupMetaTs: Date,
  restoredBy: string,
): Promise<ReplayResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 1) 文档撤销：按 doc 去重取最新一条事件（删除后又有新事件的场景只有
    //    「删除→恢复→再删除/清除」，最新事件即当前语义）
    const docs = await client.query<{
      tenant_id: string;
      doc_id: string;
      version_id: string | null;
      content_hash: string | null;
      event_type: "document.deleted" | "document.purged";
      event_at: Date;
    }>(
      `SELECT DISTINCT ON (tenant_id, doc_id)
         tenant_id, doc_id, version_id, content_hash, event_type, event_at
       FROM revocation_journal
       WHERE event_type IN ('document.deleted','document.purged')
         AND event_at > $1
       ORDER BY tenant_id, doc_id, event_at DESC`,
      [backupMetaTs],
    );
    let purgedCount = 0;
    for (const d of docs.rows) {
      if (d.event_type === "document.purged") {
        // 物理清除重放（批次4）：账本行已随清除事务删掉，快照可能把它们灌回来——
        // 与 purgeDocument 同一套行清理（幂等：行不在时空操作）
        await client.query(
          `DELETE FROM graph_edge WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        await client.query(
          `DELETE FROM wiki_claim_source_ref WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        await client.query(
          `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        await client.query(
          `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        await client.query(
          `UPDATE query_visibility_manifest
              SET blocked = true,
                  block_reason = COALESCE(block_reason, 'purged'),
                  current_version_id = NULL, fallback_version_id = NULL,
                  updated_at = now()
            WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        // 登记统一置 purged（骨架可能在快照里还是 deleted 态；置 purged 即终态口径）
        await client.query(
          `UPDATE document_deletion
              SET status = 'purged',
                  purged_at = COALESCE(purged_at, now()),
                  purged_by = COALESCE(purged_by, 'restore-replay')
            WHERE tenant_id = $1 AND doc_id = $2`,
          [d.tenant_id, d.doc_id],
        );
        purgedCount++;
        continue;
      }
      await client.query(
        `UPDATE query_visibility_manifest
           SET blocked = true,
               fencing_token = fencing_token + 1,
               updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [d.tenant_id, d.doc_id],
      );
      // 回收站登记被快照回滚时补登（默认 30 天保留期；重复回放不动既有行）。
      // version_id 缺失（幂等补录的 journal 行）时从恢复库现查最新版本定位
      const located = d.version_id
        ? { version_id: d.version_id, content_hash: d.content_hash }
        : ((
            await client.query<{
              version_id: string;
              content_hash: string | null;
            }>(
              `SELECT version_id, content_hash FROM source_version
                WHERE tenant_id = $1 AND doc_id = $2
                ORDER BY recorded_at DESC, id DESC LIMIT 1`,
              [d.tenant_id, d.doc_id],
            )
          ).rows[0] ?? null);
      if (located) {
        await client.query(
          `INSERT INTO document_deletion
             (tenant_id, doc_id, version_id, storage_key, content_hash,
              size_bytes, deleted_by, reason, due_at, status)
           SELECT $1, $2, $3, COALESCE(v.storage_key, ''), COALESCE(v.content_hash, $4),
                  COALESCE(v.size_bytes, 0), 'restore-replay', '备份恢复撤销回放（ADR-0010）',
                  now() + make_interval(days => COALESCE(t.recycle_retention_days, 30)), 'deleted'
             FROM source_version v
             LEFT JOIN tenant t ON t.tenant_id = $1
             WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3
           ON CONFLICT (tenant_id, doc_id) WHERE status = 'deleted' DO NOTHING`,
          [d.tenant_id, d.doc_id, located.version_id, located.content_hash],
        );
      }
    }
    // 2) 身份栅栏：取每主体最大 tnb，仅高于当前值时落（只升不降）
    const fences = await client.query<{
      tenant_id: string;
      principal_id: string;
      tnb: string;
    }>(
      `SELECT tenant_id, principal_id, MAX(token_not_before) AS tnb
       FROM revocation_journal
       WHERE event_type = 'identity.fenced' AND event_at > $1
       GROUP BY tenant_id, principal_id`,
      [backupMetaTs],
    );
    for (const f of fences.rows) {
      await client.query(
        `INSERT INTO principal_authz_state
           (tenant_id, principal_id, authz_generation, token_not_before, last_seen_at)
         VALUES ($1, $2, 1, $3, now())
         ON CONFLICT (tenant_id, principal_id)
         DO UPDATE SET
           token_not_before =
             CASE
               WHEN principal_authz_state.token_not_before IS NULL
                 OR principal_authz_state.token_not_before < EXCLUDED.token_not_before
               THEN EXCLUDED.token_not_before
               ELSE principal_authz_state.token_not_before
             END,
           last_seen_at = now()`,
        [f.tenant_id, f.principal_id, Number(f.tnb)],
      );
    }
    const latest = await client.query<{ max: Date | null }>(
      `SELECT MAX(event_at) AS max FROM revocation_journal WHERE event_at > $1`,
      [backupMetaTs],
    );
    const replayed_events = docs.rows.length + fences.rows.length;
    await client.query(
      `INSERT INTO revocation_replay
         (backup_meta_ts, replayed_until, replayed_events, restored_by)
       VALUES ($1, $2, $3, $4)`,
      [
        backupMetaTs,
        latest.rows[0]?.max ?? backupMetaTs,
        replayed_events,
        restoredBy,
      ],
    );
    await client.query("COMMIT");
    return {
      replayed_events,
      replayed_until: latest.rows[0]?.max?.toISOString() ?? null,
      /** 批次4：其中物理清除重放的篇数（deleted 补登记之外的部分） */
      purged_replayed: purgedCount,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
