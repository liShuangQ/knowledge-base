/**
 * 隔离扫描服务（ClamAV 真实引擎，绝不假扫描）：
 * quarantined → scanning → (clean → parsing | infected → rejected)；
 * clamd 不可用/出错：scan_verdict=unavailable，状态留在 scanning（fail closed，
 * 永不进入 parsing），任务抛错由队列按退避重试，超限进死信等待人工处置。
 */
import type { Pool, PoolClient } from "pg";
import {
  ClamdUnavailableError,
  clamdScan,
  type ClamdConfig,
} from "../lib/clamd.js";
import type { S3ObjectStore } from "../lib/objectStore.js";
import { enqueueJob, insertOutboxEvent } from "../lib/queue.js";
import type { JobRecord } from "../lib/queue.js";
import {
  PARSE_PIPELINE_VERSION,
  type DocumentVersionStatus,
} from "@kb/contracts";

export interface ScanDeps {
  pool: Pool;
  objectStore: S3ObjectStore;
  clamav: ClamdConfig;
}

interface VersionRow {
  status: DocumentVersionStatus;
  storage_key: string;
  scan_verdict: string;
}

async function loadVersionForUpdate(
  tx: PoolClient,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<VersionRow | null> {
  const { rows } = await tx.query<VersionRow>(
    `SELECT status, storage_key, scan_verdict FROM source_version
     WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3
     FOR UPDATE`,
    [tenantId, docId, versionId],
  );
  return rows[0] ?? null;
}

/** scan_version 任务处理器（幂等：已 rejected/parsing 直接成功跳过） */
export async function runScanJob(
  deps: ScanDeps,
  job: JobRecord,
): Promise<void> {
  const payload = (job.payload ?? {}) as {
    tenant_id?: string;
    doc_id?: string;
    version_id?: string;
  };
  const { tenant_id, doc_id, version_id } = payload;
  if (!tenant_id || !doc_id || !version_id) {
    throw new Error(
      `scan 任务 payload 缺少定位字段: ${JSON.stringify(payload)}`,
    );
  }

  // 阶段 1：锁版本行并推进到 scanning（uploaded 中断残留也在此归位）
  const tx1 = await deps.pool.connect();
  let storageKey: string;
  try {
    await tx1.query("BEGIN");
    const row = await loadVersionForUpdate(tx1, tenant_id, doc_id, version_id);
    if (!row)
      throw new Error(`版本不存在: ${tenant_id}/${doc_id}/${version_id}`);
    if (row.status === "rejected" || row.status === "parsing") {
      await tx1.query("COMMIT");
      return; // 已裁决，幂等重放
    }
    if (row.status === "uploaded") {
      await tx1.query(
        `UPDATE source_version SET status = 'quarantined', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenant_id, doc_id, version_id],
      );
    }
    if (row.status === "quarantined" || row.status === "uploaded") {
      await tx1.query(
        `UPDATE source_version SET status = 'scanning', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenant_id, doc_id, version_id],
      );
    } else if (row.status !== "scanning") {
      // 其他状态（如已 blocked/failed）不允许由扫描任务推进
      await tx1.query("COMMIT");
      return;
    }
    const current = await loadVersionForUpdate(
      tx1,
      tenant_id,
      doc_id,
      version_id,
    );
    storageKey = current!.storage_key;
    await tx1.query("COMMIT");
  } catch (err) {
    await tx1.query("ROLLBACK");
    throw err;
  } finally {
    tx1.release();
  }

  // 阶段 2：网络扫描（事务外；引擎不可用抛 ClamdUnavailableError）
  const bytes = await deps.objectStore.get(storageKey);
  const result = await clamdScan(deps.clamav, bytes);

  // 阶段 3：按裁决推进状态（infected → rejected；clean → parsing）
  const tx2 = await deps.pool.connect();
  try {
    await tx2.query("BEGIN");
    const row = await loadVersionForUpdate(tx2, tenant_id, doc_id, version_id);
    if (!row || row.status !== "scanning") {
      // 并发下已被他人裁决/状态变更：幂等跳过
      await tx2.query("COMMIT");
      return;
    }
    if (result.verdict === "infected") {
      await tx2.query(
        `UPDATE source_version
         SET status = 'rejected', scan_verdict = 'infected',
             scan_engine = 'clamav/clamd', scan_detail = $4, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenant_id, doc_id, version_id, `signature=${result.signature}`],
      );
      await insertOutboxEvent(tx2, {
        event_type: "version.scan_rejected",
        tenant_id,
        aggregate_type: "source_version",
        aggregate_id: `${doc_id}/${version_id}`,
        payload: { doc_id, version_id, signature: result.signature },
        priority: 2,
      });
    } else {
      await tx2.query(
        `UPDATE source_version
         SET status = 'parsing', scan_verdict = 'clean',
             scan_engine = 'clamav/clamd', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenant_id, doc_id, version_id],
      );
      // Step 4：扫描通过即调度解析（同事务入队 = 事务型任务写入）。
      // 幂等键含解析管线版本：解析器语义变更后旧键不复用，重跑会生成新任务。
      await enqueueJob(tx2, {
        tenant_id,
        job_type: "parse_version",
        idempotency_key: `parse:${doc_id}:${version_id}:${PARSE_PIPELINE_VERSION}`,
        priority: 4,
        payload: { tenant_id, doc_id, version_id },
      });
      await insertOutboxEvent(tx2, {
        event_type: "version.scan_clean",
        tenant_id,
        aggregate_type: "source_version",
        aggregate_id: `${doc_id}/${version_id}`,
        payload: { doc_id, version_id },
        priority: 3,
      });
    }
    await tx2.query("COMMIT");
  } catch (err) {
    await tx2.query("ROLLBACK");
    throw err;
  } finally {
    tx2.release();
  }
}

/** clamd 不可用时的版本侧记录（fail closed：状态留 scanning，verdict=unavailable） */
export async function recordScanUnavailable(
  deps: ScanDeps,
  input: {
    tenant_id: string;
    doc_id: string;
    version_id: string;
    detail: string;
  },
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const row = await loadVersionForUpdate(
      client,
      input.tenant_id,
      input.doc_id,
      input.version_id,
    );
    if (row && row.status === "scanning") {
      await client.query(
        `UPDATE source_version
         SET scan_verdict = 'unavailable', scan_detail = $4, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [
          input.tenant_id,
          input.doc_id,
          input.version_id,
          input.detail.slice(0, 500),
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    // 出错必须回滚：把带着中止事务的连接还回池会污染后续使用者
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export { ClamdUnavailableError };
