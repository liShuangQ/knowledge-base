/**
 * 文档治理服务（ADR-0004 Step 3 完整版）：
 * 文档/版本列表与状态机只读视图、业务域/权威级别/生效时间治理、租户配额。
 * 授权边界：列表对普通用户逐文档过 PDP；详情/版本视图 deny 即不可见；
 * 治理与配额变更仅 kb-admin（路由层 requireAdmin），普通用户不可提权。
 */
import type { Pool } from "pg";
import { ALLOWED_TRANSITIONS } from "../lib/stateMachine.js";
import type { DocumentVersionStatus } from "@kb/contracts";
import { writeSecurityAuditInTx } from "./securityAudit.js";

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
  /** 最新版本原始文件名（Step 7 复核反馈：列表保留用户可识别的文件名） */
  latest_filename: string | null;
  /** 所属空间及其名称（产品化 P0-2，ADR-0007）。空间名随文档带出：文档本身可见时才返回 */
  space_id: string;
  space_name: string;
  /** 最新版本的实测文件家族与大小（产品化 P0-3：按类型筛选、排序） */
  latest_family: string | null;
  latest_size: number | null;
  /** 标签与自定义元数据（产品化 P0-3） */
  tags: string[];
  meta: Record<string, string>;
  updated_at: string;
}

export type DocumentSort = "updated_at" | "filename";

/** 列表只看某个调用方能访问的文档时传入（普通用户）；管理员不传 */
export interface DocumentViewer {
  principal_id: string;
  group_ids: string[];
}

export interface DocumentListFilter {
  status?: string;
  domain?: string;
  /** 搜索：doc_id 或最新版本原始文件名的子串（ILIKE；通配符转义） */
  q?: string;
  /** 只看某个空间（产品化 P0-2）；留空 = 全部空间 */
  spaceId?: string;
  /** 只看带某个标签的文档（产品化 P0-3；精确匹配） */
  tag?: string;
  /** 按最新版本的实测文件家族筛选（text / pdf / zip / image / ole） */
  family?: string;
  /** 更新时间区间（YYYY-MM-DD，含两端） */
  updatedFrom?: string;
  updatedTo?: string;
  sort?: DocumentSort;
  order?: "asc" | "desc";
  viewer?: DocumentViewer;
  /** 只在这些文档里取（全文检索：先定位文档，再套用其余筛选与排序） */
  docIds?: string[];
  limit?: number;
  offset?: number;
}

interface DocRow {
  doc_id: string;
  domain: string | null;
  space_id: string;
  space_name: string;
  authority_level: string;
  owner: string | null;
  version_count: string;
  latest_version_id: string | null;
  latest_status: string | null;
  latest_filename: string | null;
  latest_family: string | null;
  latest_size: string | null;
  tags: string[];
  meta: Record<string, string>;
  updated_at: Date;
}

/**
 * 文档列表（租户内）；返回 [items, total]。
 *
 * 普通用户传 viewer：SQL 先按有效规则把候选缩到「有一条适用的允许、且没有适用的拒绝」的文档，
 * 再排除已被可见性栅栏阻断的。这里的适用判定与 PDP 的 isApplicable 是同一套（用户 / 组 / 租户三类主体），
 * 但只是检索期的缩小范围——路由层对返回的每一行仍然逐篇过 PDP，裁决权不在这里。
 * 管理员不传 viewer：看本租户全量（含已阻断的文档，治理视图需要）。
 */
export async function listDocuments(
  pool: Pool,
  tenantId: string,
  filter: DocumentListFilter = {},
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
  if (filter.q) {
    params.push(`%${filter.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    clauses.push(
      `(d.doc_id ILIKE $${params.length} OR latest.original_filename ILIKE $${params.length})`,
    );
  }
  if (filter.spaceId) {
    params.push(filter.spaceId);
    clauses.push(`d.space_id = $${params.length}`);
  }
  if (filter.tag) {
    params.push(filter.tag);
    clauses.push(`d.tags @> ARRAY[$${params.length}]::text[]`);
  }
  if (filter.family) {
    params.push(filter.family);
    clauses.push(`latest.detected_family = $${params.length}`);
  }
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  if (filter.updatedFrom) {
    if (!DAY.test(filter.updatedFrom)) {
      throw new GovernanceValidationError("updated_from 须为 YYYY-MM-DD");
    }
    params.push(filter.updatedFrom);
    clauses.push(`d.updated_at >= $${params.length}::date`);
  }
  if (filter.updatedTo) {
    if (!DAY.test(filter.updatedTo)) {
      throw new GovernanceValidationError("updated_to 须为 YYYY-MM-DD");
    }
    params.push(filter.updatedTo);
    // 止日当天整夜都算在内：右端取次日零点（开区间）
    clauses.push(`d.updated_at < $${params.length}::date + 1`);
  }
  if (filter.docIds) {
    params.push(filter.docIds);
    clauses.push(`d.doc_id = ANY($${params.length}::text[])`);
  }
  if (filter.viewer) {
    // 适用的规则 = 用户本人 / 所在的任一用户组 / 本租户全体（与 PDP 的 isApplicable 一致）
    params.push(filter.viewer.principal_id, filter.viewer.group_ids);
    const applicable = `((e.principal_type = 'user' AND e.principal_id = $${params.length - 1})
       OR (e.principal_type = 'group' AND e.principal_id = ANY($${params.length}::text[]))
       OR (e.principal_type = 'tenant' AND e.principal_id = d.tenant_id))`;
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM query_visibility_manifest m
                    WHERE m.tenant_id = d.tenant_id AND m.doc_id = d.doc_id AND m.blocked)`,
    );
    clauses.push(
      `EXISTS (SELECT 1 FROM source_acl_effective e
                WHERE e.tenant_id = d.tenant_id AND e.doc_id = d.doc_id
                  AND e.effect = 'allow' AND ${applicable})`,
    );
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM source_acl_effective e
                    WHERE e.tenant_id = d.tenant_id AND e.doc_id = d.doc_id
                      AND e.effect = 'deny' AND ${applicable})`,
    );
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const total = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM source_document d
     LEFT JOIN LATERAL (
       SELECT version_id, status, original_filename, detected_family FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
       ORDER BY recorded_at DESC, id DESC LIMIT 1
     ) latest ON true
     ${where}`,
    params,
  );
  // 排序：更新时间（缺省，新的在前）或文件名；末位一律用 doc_id 定序，保证翻页稳定不重不漏
  const desc = (filter.order ?? "desc") === "desc";
  const dir = desc ? "DESC" : "ASC";
  if (
    filter.order !== undefined &&
    filter.order !== "asc" &&
    filter.order !== "desc"
  ) {
    throw new GovernanceValidationError("order 须为 asc 或 desc");
  }
  const orderBy =
    filter.sort === "filename"
      ? `ORDER BY latest.original_filename ${dir} NULLS LAST, d.doc_id ${dir}`
      : `ORDER BY d.updated_at ${dir}, d.doc_id ${dir}`;
  const limit = Math.min(filter.limit ?? 20, MAX_PAGE_SIZE);
  const offset = Math.max(filter.offset ?? 0, 0);
  params.push(limit);
  params.push(offset);
  const { rows } = await pool.query<DocRow>(
    `SELECT d.doc_id, d.domain, d.authority_level, d.owner,
            COALESCE(vc.n, 0) AS version_count,
            latest.version_id AS latest_version_id, latest.status AS latest_status,
            latest.original_filename AS latest_filename,
            d.space_id, sp.name AS space_name,
            latest.detected_family AS latest_family, latest.size_bytes AS latest_size,
            d.tags, d.meta,
            d.updated_at
     FROM source_document d
     LEFT JOIN space sp ON sp.tenant_id = d.tenant_id AND sp.space_id = d.space_id
     LEFT JOIN LATERAL (
       SELECT version_id, status, original_filename, detected_family, size_bytes
       FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
       ORDER BY recorded_at DESC, id DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS n FROM source_version v
       WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
     ) vc ON true
     ${where}
     ${orderBy}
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
      latest_filename: r.latest_filename,
      space_id: r.space_id,
      space_name: r.space_name,
      latest_family: r.latest_family,
      latest_size: r.latest_size === null ? null : Number(r.latest_size),
      tags: r.tags ?? [],
      meta: r.meta ?? {},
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
  parser_name: string | null;
  parser_version: string | null;
  ir_hash: string | null;
  parse_error: string | null;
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
  parser_name: string | null;
  parser_version: string | null;
  ir_hash: string | null;
  parse_error: string | null;
  effective_from: Date | null;
  effective_to: Date | null;
  recorded_at: Date;
  retired_at: Date | null;
  supersedes_version_id: string | null;
}

const VERSION_COLS = `version_id, status, content_hash, original_filename, size_bytes,
  declared_mime, detected_family, extension, uploaded_by, scan_engine, scan_verdict,
  scan_detail, parser_name, parser_version, ir_hash, parse_error,
  effective_from, effective_to, recorded_at, retired_at,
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
    parser_name: r.parser_name,
    parser_version: r.parser_version,
    ir_hash: r.ir_hash,
    parse_error: r.parse_error,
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
  /** 所属空间及其名称（产品化 P0-2） */
  space_id: string;
  space_name: string;
  /** 标签与自定义元数据（产品化 P0-3） */
  tags: string[];
  meta: Record<string, string>;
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
    space_id: string;
    space_name: string;
    tags: string[];
    meta: Record<string, string>;
    source_type: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT d.doc_id, d.domain, d.authority_level, d.owner, d.source_type,
            d.created_at, d.updated_at, d.space_id, sp.name AS space_name, d.tags, d.meta
     FROM source_document d
     LEFT JOIN space sp ON sp.tenant_id = d.tenant_id AND sp.space_id = d.space_id
     WHERE d.tenant_id = $1 AND d.doc_id = $2`,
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
    space_id: d.space_id,
    space_name: d.space_name,
    tags: d.tags ?? [],
    meta: d.meta ?? {},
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
    patch.domain === undefined &&
    patch.authority_level === undefined &&
    patch.effective_from === undefined &&
    patch.effective_to === undefined
  ) {
    throw new GovernanceValidationError("至少提供一个治理字段");
  }
  // R9：空字符串不是合法时间（Date.parse("")=NaN，但空串是 falsy 曾绕过校验
  // 直达 TIMESTAMPTZ 报 500）；显式拒绝为 400
  if (patch.effective_from !== undefined && patch.effective_from !== null) {
    if (
      patch.effective_from === "" ||
      Number.isNaN(Date.parse(patch.effective_from))
    ) {
      throw new GovernanceValidationError("effective_from 不是合法 ISO 时间");
    }
  }
  if (patch.effective_to !== undefined && patch.effective_to !== null) {
    if (
      patch.effective_to === "" ||
      Number.isNaN(Date.parse(patch.effective_to))
    ) {
      throw new GovernanceValidationError("effective_to 不是合法 ISO 时间");
    }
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
      // R9：三态语义——undefined（未提供）不动列；null（显式清空）置 NULL；
      // 字符串（设置）写入。此前 COALESCE($4, effective_from) 把 null 当
      // 「保留旧值」，清空操作永远不生效
      const setFrom = patch.effective_from !== undefined;
      const setTo = patch.effective_to !== undefined;
      await client.query(
        `UPDATE source_version SET
           effective_from = CASE WHEN $4 THEN $5::timestamptz ELSE effective_from END,
           effective_to = CASE WHEN $6 THEN $7::timestamptz ELSE effective_to END,
           updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [
          tenantId,
          docId,
          target,
          setFrom,
          setFrom ? patch.effective_from : null,
          setTo,
          setTo ? patch.effective_to : null,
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
  /** 回收站保留期（天）；到期清除第一版未实现，保留期只用于回收站展示与提示 */
  recycle_retention_days: number;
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
    recycle_retention_days: number;
  }>(
    `SELECT status, quota_total_bytes, quota_max_files, recycle_retention_days
       FROM tenant WHERE tenant_id = $1`,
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
    recycle_retention_days: row.recycle_retention_days,
    used_bytes: Number(usage.rows[0]!.used_bytes),
    used_files: Number(usage.rows[0]!.used_files),
  };
}

export async function setQuota(
  pool: Pool,
  tenantId: string,
  patch: {
    quota_total_bytes?: number;
    quota_max_files?: number;
    recycle_retention_days?: number;
  },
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
  if (
    patch.recycle_retention_days !== undefined &&
    (!Number.isInteger(patch.recycle_retention_days) ||
      patch.recycle_retention_days < 1)
  ) {
    throw new GovernanceValidationError(
      "recycle_retention_days 必须是正整数（天）",
    );
  }
  const r = await pool.query(
    `UPDATE tenant SET
       quota_total_bytes = COALESCE($2, quota_total_bytes),
       quota_max_files = COALESCE($3, quota_max_files),
       recycle_retention_days = COALESCE($4, recycle_retention_days),
       updated_at = now()
     WHERE tenant_id = $1`,
    [
      tenantId,
      patch.quota_total_bytes ?? null,
      patch.quota_max_files ?? null,
      patch.recycle_retention_days ?? null,
    ],
  );
  if (r.rowCount === 0) {
    throw new GovernanceValidationError(`租户不存在: ${tenantId}`);
  }
  const info = await getQuota(pool, tenantId);
  return info!;
}

// ---- P1-13：租户管理控制台（kb-platform，ADR-0009 全局数据口径） ----

export interface TenantListItem {
  tenant_id: string;
  name: string;
  status: string;
  quota_total_bytes: number;
  quota_max_files: number;
  used_bytes: number;
  used_files: number;
  created_at: string;
}

/** 租户列表 + 用量汇总（单查询聚合，平台视角跨租户）
 *  排序：有业务数据的租户在前（used_files desc），零数据的沉底——
 *  测试残留租户（t-* 系列零文件）不会刷屏真实租户视图 */
export async function listTenantsForPlatform(
  pool: Pool,
): Promise<TenantListItem[]> {
  const { rows } = await pool.query<{
    tenant_id: string;
    name: string;
    status: string;
    quota_total_bytes: string;
    quota_max_files: number;
    used_bytes: string;
    used_files: string;
    created_at: Date;
  }>(
    `SELECT t.tenant_id, t.name, t.status, t.quota_total_bytes, t.quota_max_files,
            COALESCE(u.used_bytes, 0) AS used_bytes,
            COALESCE(u.used_files, 0) AS used_files,
            t.created_at
       FROM tenant t
       LEFT JOIN (
         SELECT tenant_id, SUM(size_bytes) AS used_bytes, COUNT(*) AS used_files
         FROM source_version GROUP BY tenant_id
       ) u ON u.tenant_id = t.tenant_id
      ORDER BY COALESCE(u.used_files, 0) DESC, t.created_at ASC`,
  );
  return rows.map((r) => ({
    tenant_id: r.tenant_id,
    name: r.name,
    status: r.status,
    quota_total_bytes: Number(r.quota_total_bytes),
    quota_max_files: Number(r.quota_max_files),
    used_bytes: Number(r.used_bytes),
    used_files: Number(r.used_files),
    created_at: new Date(r.created_at).toISOString(),
  }));
}

/**
 * 租户禁用/启用（kb-platform）。
 * 禁用语义沿 resolvePrincipal 的既有检查：非 active 租户的所有认证请求
 * 直接 403（TenantUnavailableError）——已有 token 即刻失效，无需逐 token 吊销。
 */
export async function setTenantStatus(
  pool: Pool,
  tenantId: string,
  status: "active" | "disabled",
): Promise<TenantListItem | null> {
  const { rows } = await pool.query<{ tenant_id: string }>(
    `UPDATE tenant SET status = $2, updated_at = now()
      WHERE tenant_id = $1 RETURNING tenant_id`,
    [tenantId, status],
  );
  if (rows.length === 0) return null;
  const list = await listTenantsForPlatform(pool);
  return list.find((t) => t.tenant_id === tenantId) ?? null;
}

// ---- Step 4：质量复核队列（低置信度/关键对象待人工复核；kb-admin 裁决） ----

export type QualityReviewStatus = "pending" | "approved" | "rejected";

export interface QualityReviewItemView {
  id: number;
  doc_id: string;
  version_id: string;
  reasons: { code: string; detail?: string; block_id?: string }[];
  metrics: Record<string, number>;
  status: QualityReviewStatus;
  note: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

interface ReviewRow {
  id: number;
  doc_id: string;
  version_id: string;
  reasons: unknown;
  metrics: unknown;
  status: QualityReviewStatus;
  note: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
}

export async function listQualityReviewItems(
  pool: Pool,
  tenantId: string,
  opts: { status?: QualityReviewStatus; limit?: number } = {},
): Promise<QualityReviewItemView[]> {
  const { rows } = await pool.query<ReviewRow>(
    `SELECT id, doc_id, version_id, reasons, metrics, status, note,
            decided_by, decided_at, created_at
     FROM quality_review_item
     WHERE tenant_id = $1 AND status = COALESCE($2, status)
     ORDER BY created_at ASC
     LIMIT $3`,
    [tenantId, opts.status ?? null, Math.min(opts.limit ?? 100, MAX_PAGE_SIZE)],
  );
  return rows.map(mapReviewRow);
}

function mapReviewRow(r: ReviewRow): QualityReviewItemView {
  return {
    id: r.id,
    doc_id: r.doc_id,
    version_id: r.version_id,
    reasons: (r.reasons as QualityReviewItemView["reasons"]) ?? [],
    metrics: (r.metrics as Record<string, number>) ?? {},
    status: r.status,
    note: r.note,
    decided_by: r.decided_by,
    decided_at: r.decided_at ? new Date(r.decided_at).toISOString() : null,
    created_at: new Date(r.created_at).toISOString(),
  };
}

/**
 * 复核裁决：approve → quality_review 变 quality_checked（允许进入索引）；
 * reject → failed（无法可靠解析，fail closed）。同一事务内完成版本推进、
 * 条目落账与 outbox 事件；非法状态由状态机校验与数据库触发器双重拒绝。
 */
export async function decideQualityReview(
  pool: Pool,
  input: {
    tenantId: string;
    itemId: number;
    decision: "approve" | "reject";
    note?: string;
    decidedBy: string;
    requestId?: string;
  },
): Promise<QualityReviewItemView> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const item = (
      await client.query<ReviewRow & { version_status: DocumentVersionStatus }>(
        `SELECT r.id, r.doc_id, r.version_id, r.reasons, r.metrics, r.status,
                r.note, r.decided_by, r.decided_at, r.created_at,
                v.status AS version_status
         FROM quality_review_item r
         JOIN source_version v
           ON v.tenant_id = r.tenant_id AND v.doc_id = r.doc_id
          AND v.version_id = r.version_id
         WHERE r.tenant_id = $1 AND r.id = $2
         FOR UPDATE OF r, v`,
        [input.tenantId, input.itemId],
      )
    ).rows[0];
    if (!item) {
      throw new GovernanceValidationError("复核条目不存在");
    }
    if (item.status !== "pending") {
      throw new GovernanceValidationError(
        `复核条目已裁决（${item.status}），不得重复裁决`,
      );
    }
    if (item.version_status !== "quality_review") {
      throw new GovernanceValidationError(
        `版本当前状态 ${item.version_status} 不在 quality_review，不能裁决`,
      );
    }
    const target: DocumentVersionStatus =
      input.decision === "approve" ? "quality_checked" : "failed";
    await client.query(
      `UPDATE source_version
       SET status = $4,
           parse_error = CASE WHEN $4 = 'failed'
                              THEN COALESCE(parse_error, '') ||
                                   '复核驳回: ' || COALESCE($5, '低置信度内容人工驳回')
                              ELSE parse_error END,
           updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [
        input.tenantId,
        item.doc_id,
        item.version_id,
        target,
        input.note ?? null,
      ],
    );
    const updated = (
      await client.query<ReviewRow>(
        `UPDATE quality_review_item
         SET status = $2, note = COALESCE($3, note), decided_by = $4,
             decided_at = now()
         WHERE tenant_id = $1 AND id = $5
         RETURNING id, doc_id, version_id, reasons, metrics, status, note,
                   decided_by, decided_at, created_at`,
        [
          input.tenantId,
          input.decision === "approve" ? "approved" : "rejected",
          input.note ?? null,
          input.decidedBy,
          input.itemId,
        ],
      )
    ).rows[0]!;
    await client.query(
      `INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type, aggregate_id, payload, priority)
       VALUES (gen_random_uuid()::text, $1, 'version.quality_review_decided',
               'source_version', $2, $3::jsonb, 3)`,
      [
        input.tenantId,
        `${item.doc_id}/${item.version_id}`,
        JSON.stringify({
          doc_id: item.doc_id,
          version_id: item.version_id,
          decision: input.decision,
          item_id: input.itemId,
        }),
      ],
    );
    // R7 补（2026-12-17）：裁决决定版本能否进入索引与发布面——治理动作
    // 必须审计（事务模式：审计写失败则裁决一并回滚，「成功响应 = 审计已落」）
    await writeSecurityAuditInTx(client, {
      tenant_id: input.tenantId,
      principal_id: input.decidedBy,
      action: "quality.review.decided",
      resource_type: "source_version",
      resource_id: `${item.doc_id}/${item.version_id}`,
      decision: "changed",
      reason: `decision=${input.decision};item=${input.itemId}`,
      request_id: input.requestId ?? null,
    });
    await client.query("COMMIT");
    return mapReviewRow(updated);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
