/**
 * 上传服务：安全门禁 → 内容寻址 → 隔离区不可变写入 → 事务落库（配额/幂等/血缘）
 * → 入队扫描。严格区分「原文已保存（quarantined）」与「内容已发布（Step 5）」。
 */
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { insertOutboxEvent, enqueueJob } from "../lib/queue.js";
import {
  FileGuardError,
  runFileGuards,
  type UploadLimits,
} from "../lib/fileGuards.js";
import { S3ObjectStore } from "../lib/objectStore.js";
import type { PrincipalContext } from "@kb/policy";

const DOC_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{2,254}$/i;

export class QuotaExceededError extends Error {
  constructor(
    public readonly which: "bytes" | "files",
    message: string,
  ) {
    super(message);
  }
}

export class UploadConflictError extends Error {}

export class DocNotVisibleError extends Error {}

export interface IngestResult {
  tenant_id: string;
  doc_id: string;
  version_id: string;
  content_hash: string;
  status: string;
  duplicate: boolean;
  job_id: number;
}

export interface UploadDeps {
  pool: Pool;
  objectStore: S3ObjectStore;
  limits: UploadLimits;
  /** H1 加固：对已存在且非本人所有的文档做 PDP 终审（不可见即 deny）。
   *  生产装配 documents 路由同款裁决；未装配时 fail closed 拒绝追加。 */
  authorizeDoc?: (principal: PrincipalContext, docId: string) => Promise<void>;
}

interface QuotaRow {
  status: string;
  quota_total_bytes: string;
  quota_max_files: number;
}

let bucketEnsured = false;
async function ensureBucketOnce(store: S3ObjectStore): Promise<void> {
  if (!bucketEnsured) {
    await store.ensureBucket();
    bucketEnsured = true;
  }
}

/** 上传摄入主流程。doc_id 可指定（上传新版本）或留空（服务端生成）。 */
export async function ingestUpload(
  deps: UploadDeps,
  principal: PrincipalContext,
  input: {
    filename: string;
    declaredMime: string;
    bytes: Buffer;
    docId?: string;
  },
): Promise<IngestResult> {
  const { limits } = deps;
  if (input.bytes.length === 0) {
    throw new FileGuardError("filename_invalid", "空文件不允许上传");
  }
  if (input.bytes.length > limits.maxUploadBytes) {
    throw new QuotaExceededError(
      "bytes",
      `文件超过单文件大小上限 ${limits.maxUploadBytes} 字节`,
    );
  }
  const guarded = runFileGuards({
    filename: input.filename,
    declaredMime: input.declaredMime,
    bytes: input.bytes,
    limits,
  });
  const contentHash = `sha256:${createHash("sha256").update(input.bytes).digest("hex")}`;
  const tenantId = principal.tenant_id;
  const docId = input.docId ?? `doc:upload-${randomUUID().slice(0, 12)}`;
  if (!DOC_ID_PATTERN.test(docId)) {
    throw new UploadConflictError(
      `doc_id 不合法（3-255 位，字母数字与 :._-）: ${docId}`,
    );
  }
  // 版本号由内容哈希派生：同内容重传（含任务重试重放）天然幂等
  const versionId = `ver:${contentHash.slice("sha256:".length, "sha256:".length + 24)}`;

  await ensureBucketOnce(deps.objectStore);
  const storageKey = S3ObjectStore.quarantineKey(
    tenantId,
    docId,
    versionId,
    contentHash,
  );
  await deps.objectStore.putImmutable(
    storageKey,
    input.bytes,
    guarded.declaredMime,
  );

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    // 租户行锁：配额检查与用量增量串行化，防并发超额
    const tenantRes = await client.query<QuotaRow>(
      `SELECT status, quota_total_bytes, quota_max_files FROM tenant
       WHERE tenant_id = $1 FOR UPDATE`,
      [tenantId],
    );
    const tenant = tenantRes.rows[0];
    if (!tenant || tenant.status !== "active") {
      throw new UploadConflictError(`租户不可用: ${tenantId}`);
    }
    // 幂等去重：同 (tenant, doc, hash) 直接返回既有版本（不新增、不重复计配额）
    const dup = await client.query(
      `SELECT id, status FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2 AND content_hash = $3`,
      [tenantId, docId, contentHash],
    );
    if (dup.rows.length > 0) {
      await client.query("COMMIT");
      return {
        tenant_id: tenantId,
        doc_id: docId,
        version_id: versionId,
        content_hash: contentHash,
        status: String(dup.rows[0]!["status"]),
        duplicate: true,
        job_id: -1,
      };
    }
    const usage = await client.query<{
      used_bytes: string;
      used_files: string;
    }>(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS used_files
       FROM source_version WHERE tenant_id = $1`,
      [tenantId],
    );
    const usedBytes = Number(usage.rows[0]!.used_bytes);
    const usedFiles = Number(usage.rows[0]!.used_files);
    if (usedBytes + input.bytes.length > Number(tenant.quota_total_bytes)) {
      throw new QuotaExceededError(
        "bytes",
        `租户存储配额不足（已用 ${usedBytes}/${tenant.quota_total_bytes} 字节）`,
      );
    }
    if (usedFiles + 1 > tenant.quota_max_files) {
      throw new QuotaExceededError(
        "files",
        `租户文件数配额不足（已用 ${usedFiles}/${tenant.quota_max_files}）`,
      );
    }
    // 文档逻辑身份：首次上传创建，owner 固定为上传者。
    // H1 加固：用 RETURNING 判定是否本事务创建——此前 ON CONFLICT DO NOTHING 后
    // 无条件给上传者插 allow 规则，「先检查后提交」竞态可让攻击者成为他人文档 co-owner。
    const created = await client.query<{ doc_id: string }>(
      `INSERT INTO source_document (tenant_id, doc_id, source_type, owner)
       VALUES ($1, $2, 'upload', $3)
       ON CONFLICT (tenant_id, doc_id) DO NOTHING
       RETURNING doc_id`,
      [tenantId, docId, principal.principal_id],
    );
    let grantOwnerAcl = true;
    if (created.rows.length === 0) {
      // 文档已存在（并发窗口内被他人创建或既有文档）：锁行取归属，PDP 终审 fail closed
      const own = await client.query<{ owner: string }>(
        `SELECT owner FROM source_document
         WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
        [tenantId, docId],
      );
      if (!deps.authorizeDoc) {
        // 检查器未装配：无法裁决可见性，拒绝追加（不出现"默认放行"）
        throw new DocNotVisibleError("文档已存在且可见性不可裁决");
      }
      await deps.authorizeDoc(principal, docId);
      // 追加版本 ≠ 获得授权：非 owner（已有可见权）不再授予 upload-owner allow
      grantOwnerAcl = own.rows[0]!.owner === principal.principal_id;
    }
    const prev = await client.query<{ version_id: string }>(
      `SELECT version_id FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2
       ORDER BY recorded_at DESC, id DESC LIMIT 1`,
      [tenantId, docId],
    );
    // 血缘指针只记录"取代谁"；旧版本状态不动（设计 §4.2：激活时才 superseded）
    await client.query(
      `INSERT INTO source_version
         (tenant_id, doc_id, version_id, content_hash, storage_key, status,
          original_filename, size_bytes, declared_mime, detected_family, extension,
          uploaded_by, scan_verdict, supersedes_version_id)
       VALUES ($1, $2, $3, $4, $5, 'uploaded', $6, $7, $8, $9, $10, $11, 'pending', $12)`,
      [
        tenantId,
        docId,
        versionId,
        contentHash,
        storageKey,
        guarded.filename,
        input.bytes.length,
        guarded.declaredMime,
        guarded.family,
        guarded.extension,
        principal.principal_id,
        prev.rows[0]?.version_id ?? null,
      ],
    );
    // 可见性栅栏行先建（current_version 留空；发布在 Step 5 激活）
    await client.query(
      `INSERT INTO query_visibility_manifest (tenant_id, doc_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [tenantId, docId],
    );
    // 上传者获得确定性 allow 规则（PDP 是唯一裁决，代码不绕过 ACL）；
    // H1 加固：仅文档创建者（或 owner 本人）授予——他人追加版本不再自动获得授权
    if (grantOwnerAcl) {
      await client.query(
        `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
         VALUES ($1, $2, 'user', $3, 'allow', 'upload-owner')
         ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
        [tenantId, docId, principal.principal_id],
      );
    }
    await insertOutboxEvent(client, {
      event_type: "version.uploaded",
      tenant_id: tenantId,
      aggregate_type: "source_version",
      aggregate_id: `${docId}/${versionId}`,
      payload: {
        doc_id: docId,
        version_id: versionId,
        content_hash: contentHash,
      },
    });
    const { job } = await enqueueJob(client, {
      tenant_id: tenantId,
      job_type: "scan_version",
      idempotency_key: `scan:${tenantId}:${docId}:${versionId}`,
      priority: 3,
      payload: { tenant_id: tenantId, doc_id: docId, version_id: versionId },
    });
    // 原文已落隔离区：进入 quarantined（扫描由队列异步执行）
    await client.query(
      `UPDATE source_version SET status = 'quarantined', updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [tenantId, docId, versionId],
    );
    await client.query("COMMIT");
    return {
      tenant_id: tenantId,
      doc_id: docId,
      version_id: versionId,
      content_hash: contentHash,
      status: "quarantined",
      duplicate: false,
      job_id: job.id,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
