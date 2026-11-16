/**
 * QueryVisibilityManifest：查询可见性与迟到任务裁决的唯一依据（设计 §4.6.1）。
 * - manifest 在数据库事务内变更；查询/激活/清理必须显式携带 fencing token 复核
 * - 删除/撤权：同事务写 blocked + 提升 token + 落 tombstone；迟到任务在执行前
 *   重新检查（assertActivatable），token 过期只能失败，不能复活旧内容
 * - 本模块只做数据存取与纯裁决；编排（分阶段激活）在 indexer.ts
 */
import type { Pool, PoolClient } from "pg";

export interface ManifestRow {
  tenant_id: string;
  doc_id: string;
  active_index_generation: string | null;
  current_version_id: string | null;
  fallback_version_id: string | null;
  fencing_token: number;
  blocked: boolean;
  block_reason: string | null;
}

export class ManifestBlockedError extends Error {
  constructor(readonly manifest: ManifestRow) {
    super(
      `文档可见性已阻断（fail closed）: ${manifest.doc_id} 原因=${manifest.block_reason ?? "未注明"} token=${manifest.fencing_token}`,
    );
  }
}

export class StaleFencingTokenError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(
      `fencing token 过期（迟到任务不得复活旧内容）: 任务=${expected} 当前=${actual}`,
    );
  }
}

interface ManifestRawRow {
  tenant_id: string;
  doc_id: string;
  active_index_generation: string | null;
  current_version_id: string | null;
  fallback_version_id: string | null;
  /** pg bigint 以字符串返回，统一转 number（否则 +1 变字符串拼接） */
  fencing_token: string | number;
  blocked: boolean;
  block_reason: string | null;
}

function mapManifest(r: ManifestRawRow): ManifestRow {
  return { ...r, fencing_token: Number(r.fencing_token) };
}

export async function getManifest(
  q: Pool | PoolClient,
  tenantId: string,
  docId: string,
): Promise<ManifestRow | null> {
  const { rows } = await q.query(
    `SELECT tenant_id, doc_id, active_index_generation, current_version_id,
            fallback_version_id, fencing_token, blocked, block_reason
     FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
  return rows[0] ? mapManifest(rows[0] as ManifestRawRow) : null;
}

export async function lockManifest(
  client: PoolClient,
  tenantId: string,
  docId: string,
): Promise<ManifestRow | null> {
  const { rows } = await client.query(
    `SELECT tenant_id, doc_id, active_index_generation, current_version_id,
            fallback_version_id, fencing_token, blocked, block_reason
     FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2
     FOR UPDATE`,
    [tenantId, docId],
  );
  return rows[0] ? mapManifest(rows[0] as ManifestRawRow) : null;
}

/** 纯裁决：发布/激活/清理类动作执行前的栅栏检查（fail closed） */
export function assertActivatable(
  manifest: ManifestRow | null,
  expect: { fencingToken?: number },
): void {
  if (!manifest) {
    throw new ManifestBlockedError({
      tenant_id: "",
      doc_id: "",
      active_index_generation: null,
      current_version_id: null,
      fallback_version_id: null,
      fencing_token: 0,
      blocked: true,
      block_reason: "manifest 不存在（未初始化或已删除）",
    });
  }
  if (manifest.blocked) {
    throw new ManifestBlockedError(manifest);
  }
  if (
    expect.fencingToken !== undefined &&
    manifest.fencing_token !== expect.fencingToken
  ) {
    throw new StaleFencingTokenError(
      expect.fencingToken,
      manifest.fencing_token,
    );
  }
}

/**
 * 单文档 current/fallback 切换（§4.6.1 步骤 2 的 manifest 事务）：
 * current=new、fallback=旧 current、token+1。调用方持锁（lockManifest）同事务。
 */
export async function switchCurrentVersion(
  client: PoolClient,
  tenantId: string,
  docId: string,
  newVersionId: string,
  generationId: string,
): Promise<{ token: number; previousCurrent: string | null }> {
  const m = await lockManifest(client, tenantId, docId);
  if (!m) {
    await client.query(
      `INSERT INTO query_visibility_manifest
         (tenant_id, doc_id, active_index_generation, current_version_id,
          fallback_version_id, fencing_token, blocked)
       VALUES ($1, $2, $3, $4, NULL, 1, false)
       ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
      [tenantId, docId, generationId, newVersionId],
    );
    const fresh = await lockManifest(client, tenantId, docId);
    return { token: fresh!.fencing_token, previousCurrent: null };
  }
  // 同版本重入（崩溃恢复）时保留既有 fallback，避免丢失过渡期旧版本指针
  const previousCurrent =
    m.current_version_id === newVersionId
      ? m.fallback_version_id
      : m.current_version_id;
  await client.query(
    `UPDATE query_visibility_manifest
     SET current_version_id = $3, fallback_version_id = $4,
         active_index_generation = $5,
         fencing_token = fencing_token + 1, updated_at = now()
     WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId, newVersionId, previousCurrent, generationId],
  );
  return { token: m.fencing_token + 1, previousCurrent };
}

/** 新版本确认可用后清除 fallback（token 必须仍是切换时的值） */
export async function confirmActivation(
  client: PoolClient,
  tenantId: string,
  docId: string,
  expectToken: number,
): Promise<void> {
  const m = await lockManifest(client, tenantId, docId);
  if (!m) throw new Error(`manifest 不存在: ${docId}`);
  if (m.blocked) throw new ManifestBlockedError(m);
  if (m.fencing_token !== expectToken) {
    throw new StaleFencingTokenError(expectToken, m.fencing_token);
  }
  await client.query(
    `UPDATE query_visibility_manifest
     SET fallback_version_id = NULL, updated_at = now()
     WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId],
  );
}

/**
 * 删除/撤权阻断栅栏（§4.6.1 步骤 3）：blocked + token+1 + tombstone 同事务。
 * 返回栅栏 token（供 tombstone 行与异步清理对账）。不等待任何新版本。
 */
export async function blockDocument(
  client: PoolClient,
  tenantId: string,
  docId: string,
  reason: string,
  scope: { versionId?: string | null } = {},
): Promise<{ fencingToken: number; hadManifest: boolean }> {
  const m = await lockManifest(client, tenantId, docId);
  if (!m) {
    // 无 manifest 的文档（从未发布）也要落 tombstone（物理清理幂等）
    const token = 1;
    await client.query(
      `INSERT INTO index_tombstone (tenant_id, doc_id, version_id, scope, reason, fencing_token)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        tenantId,
        docId,
        scope.versionId ?? null,
        scope.versionId ? "version" : "document",
        reason,
        token,
      ],
    );
    return { fencingToken: token, hadManifest: false };
  }
  const token = m.fencing_token + 1;
  await client.query(
    `UPDATE query_visibility_manifest
     SET blocked = true, block_reason = $3, fencing_token = $4,
         fallback_version_id = NULL, updated_at = now()
     WHERE tenant_id = $1 AND doc_id = $2`,
    [tenantId, docId, reason, token],
  );
  await client.query(
    `INSERT INTO index_tombstone (tenant_id, doc_id, version_id, scope, reason, fencing_token)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      tenantId,
      docId,
      scope.versionId ?? null,
      scope.versionId ? "version" : "document",
      reason,
      token,
    ],
  );
  return { fencingToken: token, hadManifest: true };
}
