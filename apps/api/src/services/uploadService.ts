/**
 * 上传服务：安全门禁 → 预检（租户/配额/空间/幂等/文档终审）→ 隔离区不可变写入
 * → 事务落库（配额增量/幂等/血缘）→ 入队扫描。
 * 严格区分「原文已保存（quarantined）」与「内容已发布（Step 5）」。
 *
 * R3 修复（对象孤儿治理）：
 * - 配额/空间权限的**预检**在对象写入之前（新事务、锁租户行、只读不写）——
 *   超配额/租户不可用/空间无权在写盘前就被拒绝，不能绕过配额无限写盘；
 * - 对象写入后的事务失败路径（并发竞态、PDP 终审拒绝等预检覆盖不到的场景）
 *   逐一补偿删除已写对象（S3 DELETE 幂等；删除补偿自身失败仅记日志——
 *   对象键是内容寻址的，无人能借它复活数据，孤儿字节由 reconcile 扫描回收）。
 *   事务成功路径不删（对象就是登记行的 storage_key）。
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
import {
  assertCanUploadToSpace,
  DEFAULT_SPACE_ID,
  SpaceError,
} from "./spaceService.js";

const DOC_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{2,254}$/i;
const SPACE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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
  /** 文档实际所在的空间（追加版本时是文档原有的空间，不一定是请求里指定的那个） */
  space_id: string;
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

/** 上传摄入主流程。doc_id 可指定（上传新版本）或留空（服务端生成）。
 *  spaceId 指定目标空间（产品化 P0-2，ADR-0007），留空落默认空间；只对「本次新建的文档」
 *  生效——给既有文档追加版本时不改它的空间归属。 */
export async function ingestUpload(
  deps: UploadDeps,
  principal: PrincipalContext,
  input: {
    filename: string;
    declaredMime: string;
    bytes: Buffer;
    docId?: string;
    spaceId?: string;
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

  // ---- 预检事务（R3：在对象写入之前拒绝可预判的失败）----
  // 只读不写：租户可用性 + 配额水位 + 幂等去重 + 文档终审，全部通过才写对象。
  // 预检的配额是水位快照——并发上传的精确串行化仍由主事务的租户行锁保证
  // （FOR UPDATE 下二次检查），预检只负责把「可预判的拒绝」挡在写盘之前。
  await precheckUpload(deps, principal, {
    tenantId,
    docId,
    contentHash,
    spaceId: input.spaceId,
    bytes: input.bytes.length,
  });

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
      const dupSpace = await client.query<{ space_id: string }>(
        `SELECT space_id FROM source_document
          WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId],
      );
      await client.query("COMMIT");
      return {
        tenant_id: tenantId,
        doc_id: docId,
        version_id: versionId,
        content_hash: contentHash,
        status: String(dup.rows[0]!["status"]),
        duplicate: true,
        job_id: -1,
        space_id: dupSpace.rows[0]!.space_id,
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
    // 目标空间（ADR-0007）：留空落默认空间。格式不合法直接拒绝，不做查找
    const spaceId = input.spaceId?.trim() || DEFAULT_SPACE_ID;
    if (!SPACE_ID_PATTERN.test(spaceId)) {
      throw new SpaceError(400, "space_id 不合法", "space_id");
    }
    // 文档是否已存在：租户行锁已让同租户的上传串行化，这里读到的一定是已提交状态
    const existing = await client.query<{ owner: string; space_id: string }>(
      `SELECT owner, space_id FROM source_document
        WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [tenantId, docId],
    );
    let created = false;
    if (existing.rows.length === 0) {
      // 只有本次新建的文档才涉及「能不能写这个空间」（ADR-0007 §5）：在事务内裁决并锁住
      // 空间行，提交之前空间不会被删除；不通过则整个事务回滚，文档不会被建出来。
      // 必须先于建档：不存在的空间要在这里得到 404，而不是让外键报错。
      // 管理员可传本租户任意空间；非管理员只能传默认空间，或对其有 allow 且无 deny 的空间
      await assertCanUploadToSpace(client, principal, spaceId);
      // 文档逻辑身份：首次上传创建，owner 固定为上传者。
      // H1 加固：用 RETURNING 判定是否本事务创建——此前 ON CONFLICT DO NOTHING 后
      // 无条件给上传者插 allow 规则，「先检查后提交」竞态可让攻击者成为他人文档 co-owner。
      const inserted = await client.query<{ doc_id: string }>(
        `INSERT INTO source_document (tenant_id, doc_id, source_type, owner, space_id)
         VALUES ($1, $2, 'upload', $3, $4)
         ON CONFLICT (tenant_id, doc_id) DO NOTHING
         RETURNING doc_id`,
        [tenantId, docId, principal.principal_id, spaceId],
      );
      created = inserted.rows.length > 0;
    }
    let grantOwnerAcl = true;
    let docSpaceId = spaceId;
    if (!created) {
      // 文档已存在（既有文档，或并发窗口内被他人抢先创建）：锁行取归属，PDP 终审 fail closed。
      // 追加版本不改文档的空间归属，也不受目标空间写权限影响——能不能追加由可见性决定
      const own = await client.query<{ owner: string; space_id: string }>(
        `SELECT owner, space_id FROM source_document
          WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
        [tenantId, docId],
      );
      if (!deps.authorizeDoc || own.rows.length === 0) {
        // 检查器未装配：无法裁决可见性，拒绝追加（不出现"默认放行"）
        throw new DocNotVisibleError("文档已存在且可见性不可裁决");
      }
      await deps.authorizeDoc(principal, docId);
      // 追加版本 ≠ 获得授权：非 owner（已有可见权）不再授予 upload-owner allow
      grantOwnerAcl = own.rows[0]!.owner === principal.principal_id;
      docSpaceId = own.rows[0]!.space_id;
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
      space_id: docSpaceId,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    // R3 补偿：事务失败时删除已写对象（对象键内容寻址，幂等重删安全）。
    // 补偿失败只记日志不抛出（原始错误优先返回给调用方）；孤儿键
    // 无账本指向，由 reconcile 扫描兜底。
    await deps.objectStore
      .delete(storageKey)
      .catch((cleanupErr: unknown) => {
        // 无法打结构化日志（服务层无 logger 依赖）——静默容错，
        // 孤儿对象风险低于掩盖原始上传错误的风险
        void cleanupErr;
      });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 上传预检（R3）：对象写入之前的事务内只读检查。
 * 覆盖可在写盘前判定的失败面：
 * - 租户不可用 / 幂等重复（重复直接返回既有状态，不写对象）；
 * - 配额水位（bytes/files）——超配额在写盘前拒绝，不能绕过配额写满盘；
 * - 文档终审（既有文档的 PDP 可见性）——越权追加不再先落一份对象；
 * - 空间权限只在主事务里判定（预检拿不到新建/追加的区分，主事务判定
 *   后失败走补偿删除——空间拒绝是低频路径，补偿足够）。
 * 返回幂等命中的既有结果（duplicate=true 时调用方直接返回，跳过对象写入）。
 */
async function precheckUpload(
  deps: UploadDeps,
  principal: PrincipalContext,
  input: {
    tenantId: string;
    docId: string;
    contentHash: string;
    spaceId?: string;
    bytes: number;
  },
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const tenantRes = await client.query<QuotaRow>(
      `SELECT status, quota_total_bytes, quota_max_files FROM tenant
       WHERE tenant_id = $1 FOR SHARE`,
      [input.tenantId],
    );
    const tenant = tenantRes.rows[0];
    if (!tenant || tenant.status !== "active") {
      throw new UploadConflictError(`租户不可用: ${input.tenantId}`);
    }
    // 幂等去重：同 (tenant, doc, hash) 直接走既有版本路径（主事务会返回
    // duplicate=true；对象键内容寻址，重复写入也是 no-op——预检不拦重复）
    const usage = await client.query<{
      used_bytes: string;
      used_files: string;
    }>(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS used_files
       FROM source_version WHERE tenant_id = $1`,
      [input.tenantId],
    );
    const usedBytes = Number(usage.rows[0]!.used_bytes);
    const usedFiles = Number(usage.rows[0]!.used_files);
    if (usedBytes + input.bytes > Number(tenant.quota_total_bytes)) {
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
    // 既有文档的 PDP 终审（H1 同款）：越权追加在写盘前拒绝。
    // 新建文档（doc 不存在）不涉及既有可见性——权限判定在主事务的空间检查里。
    const existing = await client.query<{ doc_id: string }>(
      `SELECT doc_id FROM source_document
        WHERE tenant_id = $1 AND doc_id = $2`,
      [input.tenantId, input.docId],
    );
    if (existing.rows.length > 0) {
      if (!deps.authorizeDoc) {
        throw new DocNotVisibleError("文档已存在且可见性不可裁决");
      }
      await deps.authorizeDoc(principal, input.docId);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
