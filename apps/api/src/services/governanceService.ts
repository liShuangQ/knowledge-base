/**
 * 文档治理服务（ADR-0004 Step 3 完整版）：
 * 文档/版本列表与状态机只读视图、业务域/权威级别/生效时间治理、租户配额。
 * 授权边界：列表对普通用户逐文档过 PDP；详情/版本视图 deny 即不可见；
 * 治理与配额变更仅 kb-admin（路由层 requireAdmin），普通用户不可提权。
 */
import type { Pool } from "pg";
import { ALLOWED_TRANSITIONS } from "../lib/stateMachine.js";
import type { DocumentVersionStatus } from "@kb/contracts";

export class GovernanceValidationError extends Error {}

export const AUTHORITY_LEVELS = [
  "normal",
  "official",
  "authoritative",
] as const;
export type AuthorityLevel = (typeof AUTHORITY_LEVELS)[number];

const MAX_PAGE_SIZE = 200;

export interface DocListItem {
  doc_id: string;
  domain: string | null;
  authority_level: string;
  owner: string | null;
  version_count: number;
  latest_version_id: string | null;
  latest_status: string | null;
  updated_at: string;
}

interface DocRow {
  doc_id: string;
  domain: string | null;
  authority_level: string;
  owner: string | null;
  version_count: string;
  latest_version_id: string | null;
  latest_status: string | null;
  updated_at: Date;
}

/** 文档列表（租户内）；返回 [items, total] */
export async function listDocuments(
  pool: Pool,
  tenantId: string,
  filter: {
    status?: string;
    domain?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<[DocListItem[], number]> {
  const clauses = ["d.tenant_id = $1"];
  const params: unknown[] = [tenantId];
  if (filter.status) {
    params.push(filter.status);
    clauses.push(`latest.status = $${params.length}`);
  }
  if (filter.domain) {
    params.push(filter.domain);
    clauses.push(`d.domain = $${params.length}`);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const total = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM source_document d
     LEFT JOIN LATERAL (
       SELECT version_id, status FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
       ORDER BY recorded_at DESC, id DESC LIMIT 1
     ) latest ON true
     ${where}`,
    params,
  );
  const limit = Math.min(filter.limit ?? 20, MAX_PAGE_SIZE);
  const offset = Math.max(filter.offset ?? 0, 0);
  params.push(limit);
  params.push(offset);
  const { rows } = await pool.query<DocRow>(
    `SELECT d.doc_id, d.domain, d.authority_level, d.owner,
            COALESCE(vc.n, 0) AS version_count,
            latest.version_id AS latest_version_id, latest.status AS latest_status,
            d.updated_at
     FROM source_document d
     LEFT JOIN LATERAL (
       SELECT version_id, status FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
       ORDER BY recorded_at DESC, id DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS n FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
     ) vc ON true
     ${where}
     ORDER BY d.updated_at DESC, d.doc_id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return [
    rows.map((r) => ({
      doc_id: r.doc_id,
      domain: r.domain,
      authority_level: r.authority_level,
      owner: r.owner,
      version_count: Number(r.version_count),
      latest_version_id: r.latest_version_id,
      latest_status: r.latest_status,
      updated_at: new Date(r.updated_at).toISOString(),
    })),
    Number(total.rows[0]?.n ?? 0),
  ];
}

export interface VersionView {
  version_id: string;
  status: DocumentVersionStatus;
  allowed_transitions: readonly DocumentVersionStatus[];
  terminal: boolean;
  content_hash: string;
  original_filename: string | null;
  size_bytes: number;
  declared_mime: string | null;
  detected_family: string | null;
  extension: string | null;
  uploaded_by: string | null;
  scan_engine: string | null;
  scan_verdict: string;
  scan_detail: string | null;
  effective_from: string | null;
  effective_to: string | null;
  recorded_at: string;
  retired_at: string | null;
  supersedes_version_id: string | null;
}

interface VersionRow {
  version_id: string;
  status: DocumentVersionStatus;
  content_hash: string;
  original_filename: string | null;
  size_bytes: string;
  declared_mime: string | null;
  detected_family: string | null;
  extension: string | null;
  uploaded_by: string | null;
  scan_engine: string | null;
  scan_verdict: string;
  scan_detail: string | null;
  effective_from: Date | null;
  effective_to: Date | null;
  recorded_at: Date;
  retired_at: Date | null;
  supersedes_version_id: string | null;
}

const VERSION_COLS = `version_id, status, content_hash, original_filename, size_bytes,
  declared_mime, detected_family, extension, uploaded_by, scan_engine, scan_verdict,
  scan_detail, effective_from, effective_to, recorded_at, retired_at,
  supersedes_version_id`;

function mapVersion(r: VersionRow): VersionView {
  return {
    version_id: r.version_id,
    status: r.status,
    allowed_transitions: ALLOWED_TRANSITIONS[r.status],
    terminal: ALLOWED_TRANSITIONS[r.status].length === 0,
    content_hash: r.content_hash,
    original_filename: r.original_filename,
    size_bytes: Number(r.size_bytes),
    declared_mime: r.declared_mime,
    detected_family: r.detected_family,
    extension: r.extension,
    uploaded_by: r.uploaded_by,
    scan_engine: r.scan_engine,
    scan_verdict: r.scan_verdict,
    scan_detail: r.scan_detail,
    effective_from: r.effective_from
      ? new Date(r.effective_from).toISOString()
      : null,
    effective_to: r.effective_to
      ? new Date(r.effective_to).toISOString()
      : null,
    recorded_at: new Date(r.recorded_at).toISOString(),
    retired_at: r.retired_at ? new Date(r.retired_at).toISOString() : null,
    supersedes_version_id: r.supersedes_version_id,
  };
}

export async function documentExists(
  pool: Pool,
  tenantId: string,
  docId: string,
): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface DocumentDetail {
  doc_id: string;
  domain: string | null;
  authority_level: string;
  owner: string | null;
  source_type: string;
  created_at: string;
  updated_at: string;
  versions: VersionView[];
  manifest: {
    current_version_id: string | null;
    fallback_version_id: string | null;
    fencing_token: number;
    blocked: boolean;
    block_reason: string | null;
  };
}

export async function getDocument(
  pool: Pool,
  tenantId: string,
  docId: string,
): Promise<DocumentDetail | null> {
  const doc = await pool.query<{
    doc_id: string;
    domain: string | null;
    authority_level: string;
    owner: string | null;
    source_type: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT doc_id, domain, authority_level, owner, source_type, created_at, updated_at
     FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
  if (doc.rows.length === 0) return null;
  const versions = await pool.query<VersionRow>(
    `SELECT ${VERSION_COLS} FROM source_version
     WHERE tenant_id = $1 AND doc_id = $2
     ORDER BY recorded_at DESC, id DESC`,
    [tenantId, docId],
  );
  const manifest = await pool.query<{
    current_version_id: string | null;
    fallback_version_id: string | null;
    fencing_token: string;
    blocked: boolean;
    block_reason: string | null;
  }>(
    `SELECT current_version_id, fallback_version_id, fencing_token, blocked, block_reason
     FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
  const m = manifest.rows[0];
  const d = doc.rows[0]!;
  return {
    doc_id: d.doc_id,
    domain: d.domain,
    authority_level: d.authority_level,
    owner: d.owner,
    source_type: d.source_type,
    created_at: new Date(d.created_at).toISOString(),
    updated_at: new Date(d.updated_at).toISOString(),
    versions: versions.rows.map(mapVersion),
    manifest: {
      current_version_id: m?.current_version_id ?? null,
      fallback_version_id: m?.fallback_version_id ?? null,
      fencing_token: Number(m?.fencing_token ?? 0),
      blocked: m?.blocked ?? false,
      block_reason: m?.block_reason ?? null,
    },
  };
}

export async function getVersion(
  pool: Pool,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<VersionView | null> {
  const r = await pool.query<VersionRow>(
    `SELECT ${VERSION_COLS} FROM source_version
     WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
    [tenantId, docId, versionId],
  );
  return r.rows[0] ? mapVersion(r.rows[0]) : null;
}

export interface GovernancePatch {
  domain?: string | null;
  authority_level?: AuthorityLevel;
  /** 生效时间窗作用于指定版本（缺省最新版本） */
  version_id?: string;
  effective_from?: string | null;
  effective_to?: string | null;
}

/** 治理字段更新（kb-admin）：域/权威级别在 doc 上，生效时间在 version 上 */
export async function updateGovernance(
  pool: Pool,
  tenantId: string,
  docId: string,
  patch: GovernancePatch,
): Promise<void> {
  if (
    !patch.domain &&
    !patch.authority_level &&
    !patch.effective_from &&
    !patch.effective_to
  ) {
    throw new GovernanceValidationError("至少提供一个治理字段");
  }
  if (patch.effective_from && Number.isNaN(Date.parse(patch.effective_from))) {
    throw new GovernanceValidationError("effective_from 不是合法 ISO 时间");
  }
  if (patch.effective_to && Number.isNaN(Date.parse(patch.effective_to))) {
    throw new GovernanceValidationError("effective_to 不是合法 ISO 时间");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const doc = await client.query(
      `SELECT 1 FROM source_document WHERE tenant_id = $1 AND doc_id = $2 FOR UPDATE`,
      [tenantId, docId],
    );
    if (doc.rowCount === 0) {
      throw new GovernanceValidationError(`文档不存在: ${docId}`);
    }
    if (patch.domain !== undefined) {
      await client.query(
        `UPDATE source_document SET domain = $3, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId, patch.domain],
      );
    }
    if (patch.authority_level !== undefined) {
      await client.query(
        `UPDATE source_document SET authority_level = $3, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId, patch.authority_level],
      );
    }
    if (
      patch.effective_from !== undefined ||
      patch.effective_to !== undefined
    ) {
      const target = patch.version_id
        ? patch.version_id
        : (
            await client.query<{ version_id: string }>(
              `SELECT version_id FROM source_version
               WHERE tenant_id = $1 AND doc_id = $2
               ORDER BY recorded_at DESC, id DESC LIMIT 1`,
              [tenantId, docId],
            )
          ).rows[0]?.version_id;
      if (!target) {
        throw new GovernanceValidationError(
          `文档尚无版本，无法设置生效时间: ${docId}`,
        );
      }
      await client.query(
        `UPDATE source_version SET
           effective_from = COALESCE($4, effective_from),
           effective_to = COALESCE($5, effective_to),
           updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [
          tenantId,
          docId,
          target,
          patch.effective_from !== undefined ? patch.effective_from : null,
          patch.effective_to !== undefined ? patch.effective_to : null,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export interface QuotaInfo {
  tenant_id: string;
  quota_total_bytes: number;
  quota_max_files: number;
  used_bytes: number;
  used_files: number;
}

export async function getQuota(
  pool: Pool,
  tenantId: string,
): Promise<QuotaInfo | null> {
  const t = await pool.query<{
    status: string;
    quota_total_bytes: string;
    quota_max_files: number;
  }>(
    `SELECT status, quota_total_bytes, quota_max_files FROM tenant WHERE tenant_id = $1`,
    [tenantId],
  );
  if (t.rows.length === 0) return null;
  const usage = await pool.query<{ used_bytes: string; used_files: string }>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS used_files
     FROM source_version WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = t.rows[0]!;
  return {
    tenant_id: tenantId,
    quota_total_bytes: Number(row.quota_total_bytes),
    quota_max_files: Number(row.quota_max_files),
    used_bytes: Number(usage.rows[0]!.used_bytes),
    used_files: Number(usage.rows[0]!.used_files),
  };
}

export async function setQuota(
  pool: Pool,
  tenantId: string,
  patch: { quota_total_bytes?: number; quota_max_files?: number },
): Promise<QuotaInfo> {
  if (
    patch.quota_total_bytes !== undefined &&
    (!Number.isInteger(patch.quota_total_bytes) || patch.quota_total_bytes < 1)
  ) {
    throw new GovernanceValidationError("quota_total_bytes 必须是正整数");
  }
  if (
    patch.quota_max_files !== undefined &&
    (!Number.isInteger(patch.quota_max_files) || patch.quota_max_files < 1)
  ) {
    throw new GovernanceValidationError("quota_max_files 必须是正整数");
  }
  const r = await pool.query(
    `UPDATE tenant SET
       quota_total_bytes = COALESCE($2, quota_total_bytes),
       quota_max_files = COALESCE($3, quota_max_files),
       updated_at = now()
     WHERE tenant_id = $1`,
    [tenantId, patch.quota_total_bytes ?? null, patch.quota_max_files ?? null],
  );
  if (r.rowCount === 0) {
    throw new GovernanceValidationError(`租户不存在: ${tenantId}`);
  }
  const info = await getQuota(pool, tenantId);
  return info!;
}
