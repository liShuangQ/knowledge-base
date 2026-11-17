/**
 * 索引编排（设计 §4.6/§4.6.1）：把 quality_checked 版本变成可检索、可撤销、
 * 可重建的索引内容。正确性规则：
 * - 无 allow ACL 的文档拒绝进入查询索引（fail closed：AclMissingError）
 * - 分阶段可见性切换：staged 构建 → manifest 事务（current=new/fallback=old/token+1）
 *   → OS 激活并验证可检索 → 清 fallback → 旧候选退休；过渡期旧版本仍可查
 * - 每阶段执行前复核 manifest（blocked / fencing token）；token 过期即失败，
 *   迟到任务不得复活旧版本
 * - PG 与 OpenSearch 不做跨系统事务：以 manifest 为唯一裁决，对账兜底（reconcile）
 */
import type { Pool, PoolClient } from "pg";
import type { AclRule } from "@kb/policy";
import { allowTokens } from "./acl.js";
import { chunkDocument, type Chunk, type IrBlock } from "./chunker.js";
import { DeterministicContextualizer } from "./contextualizer.js";
import type { EmbeddingProvider } from "./embedding.js";
import {
  activateGeneration,
  createGeneration,
  ensureActiveGeneration,
  getActiveGeneration,
  resolvePipeline,
} from "./generations.js";
import { pipelineFingerprint } from "./pipelineVersion.js";
import { extractCodes } from "./mapping.js";
import type { OpenSearchClient } from "./opensearch.js";
import {
  assertActivatable,
  confirmActivation,
  lockManifest,
  ManifestBlockedError,
  StaleFencingTokenError,
  switchCurrentVersion,
  type ManifestRow,
} from "./visibility.js";

export class AclMissingError extends Error {}
export class VersionStateError extends Error {}

export interface IndexerDeps {
  pool: Pool;
  os: OpenSearchClient;
  embedder: EmbeddingProvider;
}

interface VersionForIndex {
  status: string;
  original_filename: string | null;
  effective_from: Date | null;
  effective_to: Date | null;
  authority_level: string;
  domain: string | null;
  security_domain: string | null;
  acl: AclRule[];
  blocks: IrBlock[];
  language: string | null;
  ir_hash: string | null;
}

async function loadVersion(
  q: Pool | PoolClient,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<VersionForIndex | null> {
  const { rows } = await q.query<{
    status: string;
    original_filename: string | null;
    effective_from: Date | null;
    effective_to: Date | null;
    authority_level: string;
    domain: string | null;
    security_domain: string | null;
    acl: AclRule[] | null;
    ir: { blocks?: IrBlock[]; language?: string } | null;
    ir_hash: string | null;
  }>(
    `SELECT v.status, v.original_filename, v.effective_from, v.effective_to,
            d.authority_level, d.domain,
            (SELECT json_agg(json_build_object(
               'principal_type', a.principal_type, 'principal_id', a.principal_id,
               'effect', a.effect, 'security_domain', a.security_domain)
               ORDER BY a.principal_type, a.principal_id)
             FROM source_acl a
             WHERE a.tenant_id = v.tenant_id AND a.doc_id = v.doc_id) AS acl,
            (SELECT ir FROM document_ir r
             WHERE r.tenant_id = v.tenant_id AND r.doc_id = v.doc_id
               AND r.version_id = v.version_id
             ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS ir,
            v.ir_hash
     FROM source_version v
     JOIN source_document d ON d.tenant_id = v.tenant_id AND d.doc_id = v.doc_id
     WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3`,
    [tenantId, docId, versionId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    status: r.status,
    original_filename: r.original_filename,
    effective_from: r.effective_from,
    effective_to: r.effective_to,
    authority_level: r.authority_level,
    domain: r.domain,
    security_domain: r.security_domain,
    acl: r.acl ?? [],
    blocks: r.ir?.blocks ?? [],
    language: r.ir?.language ?? null,
    ir_hash: r.ir_hash,
  };
}

interface ChunkContext {
  docTitle: string;
  authorityLevel: string;
  securityDomain: string | null;
  language: string | null;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  aclTokens: string[];
}

interface ChunkContextFull extends ChunkContext {
  tenantId: string;
  docId: string;
}

/** 把 Chunk 行化为 raw_chunk 插入参数（顺序与 insertRawChunks 一致） */
function rawChunkRow(
  c: Chunk,
  ctx: ChunkContextFull,
  versionId: string,
  generationId: string,
  embedding: number[],
  embeddingModel: string,
): unknown[] {
  return [
    ctx.tenantId,
    ctx.docId,
    versionId,
    generationId,
    c.chunkId,
    c.parentChunkId,
    c.role,
    c.kind,
    c.text,
    c.contextPrefix,
    c.indexText,
    ctx.aclTokens,
    c.chunkHash,
    embeddingModel,
    embedding,
    c.sectionPath,
    c.blockIds,
    c.page,
    c.bbox ? JSON.stringify(c.bbox) : null,
    c.tableRef ? JSON.stringify(c.tableRef) : null,
    c.provenance,
    ctx.effectiveFrom,
    ctx.effectiveTo,
    ctx.authorityLevel,
    ctx.securityDomain,
    ctx.language,
  ];
}

function osDoc(
  c: Chunk,
  ctx: ChunkContextFull,
  versionId: string,
  generationId: string,
  embedding: number[],
  irHash: string | null,
): Record<string, unknown> {
  return {
    tenant_id: ctx.tenantId,
    doc_id: ctx.docId,
    version_id: versionId,
    generation_id: generationId,
    chunk_id: c.chunkId,
    parent_chunk_id: c.parentChunkId,
    role: c.role,
    kind: c.kind,
    state: "staged",
    acl_tokens: ctx.aclTokens,
    security_domain: ctx.securityDomain,
    authority_level: ctx.authorityLevel,
    language: ctx.language,
    provenance: c.provenance,
    block_ids: c.blockIds,
    chunk_hash: c.chunkHash,
    ir_hash: irHash,
    effective_from: ctx.effectiveFrom ? ctx.effectiveFrom.toISOString() : null,
    effective_to: ctx.effectiveTo ? ctx.effectiveTo.toISOString() : null,
    page: c.page,
    doc_title: ctx.docTitle,
    section_path: c.sectionPath.join(" › "),
    body: c.text,
    context_prefix: c.contextPrefix,
    codes: extractCodes(`${c.contextPrefix}\n${c.text}`),
    embedding,
    bbox: c.bbox,
    table_ref: c.tableRef,
  };
}

function chunkDocId(
  tenantId: string,
  docId: string,
  versionId: string,
): string {
  return `${tenantId}|${docId}|${versionId}|`;
}

async function insertRawChunks(
  client: PoolClient,
  rows: unknown[][],
): Promise<number> {
  if (rows.length === 0) return 0;
  // 幂等：同 (doc, version, generation) 先清后写（重放安全）
  const head = rows[0]!;
  await client.query(
    `DELETE FROM raw_chunk WHERE tenant_id = $1 AND doc_id = $2
       AND version_id = $3 AND generation_id = $4`,
    [head[0], head[1], head[2], head[3]],
  );
  const values: string[] = [];
  const params: unknown[] = [];
  rows.forEach((r, i) => {
    const base = i * 26;
    values.push(
      `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},` +
        `$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},` +
        `$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},` +
        `$${base + 16},$${base + 17},$${base + 18},$${base + 19},$${base + 20},` +
        `$${base + 21},$${base + 22},$${base + 23},$${base + 24},$${base + 25},` +
        `$${base + 26})`,
    );
    params.push(...r);
  });
  const res = await client.query(
    `INSERT INTO raw_chunk (tenant_id, doc_id, version_id, generation_id, chunk_id,
        parent_chunk_id, role, kind, text, context_prefix, index_text, acl_tokens,
        chunk_hash, embedding_model, embedding, section_path, block_ids, page, bbox,
        table_ref, provenance, effective_from, effective_to, authority_level,
        security_domain, language)
     VALUES ${values.join(",")}`,
    params,
  );
  return res.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// indexVersion：单文档版本发布主流程（分阶段 + 栅栏）
// ---------------------------------------------------------------------------

export interface IndexVersionResult {
  docId: string;
  versionId: string;
  generationId: string;
  chunks: number;
  fencingToken: number;
  previousVersionId: string | null;
  path: "fresh" | "recovery";
}

export async function indexVersion(
  deps: IndexerDeps,
  input: { tenantId: string; docId: string; versionId: string },
): Promise<IndexVersionResult> {
  const { pool, os, embedder } = deps;
  const { tenantId, docId, versionId } = input;

  const generation = await ensureActiveGeneration(pool, os, resolvePipeline());
  const physical = generation.physical_index;

  // ---- 阶段 1：锁定版本与 manifest，判定路径（fresh / recovery / 拒绝）----
  let observedToken = 0; // withTx 回调内赋值（fresh 路径必然设置）
  let path: "fresh" | "recovery" = "fresh";
  const early: IndexVersionResult | null = await withTx(
    pool,
    async (client) => {
      const v = await client.query(
        `SELECT status FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3 FOR UPDATE`,
        [tenantId, docId, versionId],
      );
      if (v.rows.length === 0) {
        throw new VersionStateError(`版本不存在: ${docId}/${versionId}`);
      }
      const status = v.rows[0]!.status as string;
      // 阻断栅栏优先裁决：删除/撤权后即使状态仍可索引也一律拒绝（fail closed）
      const fence = await lockManifest(client, tenantId, docId);
      if (fence?.blocked) throw new ManifestBlockedError(fence);
      // ACL 预检（必须在状态推进之前）：无 allow 规则的文档不得进入查询索引
      if (status === "quality_checked") {
        const acl = await client.query<{ effect: string }>(
          `SELECT effect FROM source_acl
         WHERE tenant_id = $1 AND doc_id = $2 AND effect = 'allow' LIMIT 1`,
          [tenantId, docId],
        );
        if (acl.rows.length === 0) {
          throw new AclMissingError(
            `文档没有任何 allow ACL，拒绝进入查询索引（fail closed）: ${docId}`,
          );
        }
      }
      const manifest = fence;
      if (
        status === "published" &&
        manifest?.current_version_id === versionId
      ) {
        // 幂等重放：已发布且为当前版本 → 若 OS 已有 active 内容则直接成功
        const activeCount = await os.count(physical, {
          bool: {
            filter: [
              { term: { tenant_id: tenantId } },
              { term: { doc_id: docId } },
              { term: { version_id: versionId } },
              { term: { state: "active" } },
            ],
          },
        });
        if (activeCount > 0) {
          return {
            docId,
            versionId,
            generationId: generation.generation_id,
            chunks: activeCount,
            fencingToken: manifest.fencing_token,
            previousVersionId: manifest.fallback_version_id,
            path: "recovery",
          } satisfies IndexVersionResult;
        }
        path = "recovery"; // 已发布但 OS 缺内容（崩溃窗口）→ 重建 chunk，不再动状态机
      } else if (status === "quality_checked" || status === "indexing") {
        // 首次发布尚无 manifest 行：允许 null；已存在则必须未阻断
        if (manifest) assertActivatable(manifest, {});
        path = "fresh";
        if (status === "quality_checked") {
          await client.query(
            `UPDATE source_version SET status = 'indexing', updated_at = now()
           WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
            [tenantId, docId, versionId],
          );
        }
      } else {
        throw new VersionStateError(
          `版本状态 ${status} 不可索引（期望 quality_checked/published）: ${docId}/${versionId}`,
        );
      }
      const m = await lockManifest(client, tenantId, docId);
      if (m) assertActivatable(m, {});
      observedToken = m ? m.fencing_token : 0;
      return null;
    },
  );
  if (early) return early;

  // ---- 阶段 2：无事务构建（切块 + 向量）----
  const loaded = await loadVersion(deps.pool, tenantId, docId, versionId);
  if (!loaded) throw new VersionStateError(`版本不存在: ${docId}/${versionId}`);
  const tokens = allowTokens(loaded.acl);
  if (tokens.length === 0) {
    throw new AclMissingError(
      `文档没有任何 allow ACL，拒绝进入查询索引（fail closed）: ${docId}`,
    );
  }
  if (loaded.blocks.length === 0) {
    throw new VersionStateError(`版本 IR 无内容块: ${docId}/${versionId}`);
  }
  const ctx: ChunkContextFull = {
    tenantId,
    docId,
    docTitle: loaded.original_filename ?? docId,
    authorityLevel: loaded.authority_level,
    securityDomain: loaded.security_domain,
    language: loaded.language,
    effectiveFrom: loaded.effective_from,
    effectiveTo: loaded.effective_to,
    aclTokens: tokens,
  };
  const chunks = chunkDocument(
    loaded.blocks,
    {
      versionId,
      docTitle: ctx.docTitle,
      domain: loaded.domain,
      effectiveFrom: ctx.effectiveFrom?.toISOString() ?? null,
      effectiveTo: ctx.effectiveTo?.toISOString() ?? null,
      language: ctx.language,
    },
    new DeterministicContextualizer(),
  );
  const embeddings = await embedder.embed(
    chunks.map((c) => `${c.contextPrefix}\n${c.text}`),
  );

  // ---- 阶段 3：manifest 切换事务（current=new / fallback=old / token+1）----
  const switchClient = await pool.connect();
  let previousVersionId: string | null = null;
  let newToken = 0;
  try {
    await switchClient.query("BEGIN");
    const v = await switchClient.query(
      `SELECT status FROM source_version
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3 FOR UPDATE`,
      [tenantId, docId, versionId],
    );
    const status = v.rows[0]?.status as string | undefined;
    if (path === "fresh" && status !== "indexing") {
      throw new VersionStateError(
        `切换前版本状态被并发变更（${status}），中止发布: ${docId}/${versionId}`,
      );
    }
    const m = await lockManifest(switchClient, tenantId, docId);
    if (!m && observedToken !== 0) {
      // 阶段1 后被并发创建（另一任务先行发布）：本任务视为过期
      throw new StaleFencingTokenError(observedToken, 1);
    }
    if (m) assertActivatable(m, { fencingToken: observedToken });
    const switched = await switchCurrentVersion(
      switchClient,
      tenantId,
      docId,
      versionId,
      generation.generation_id,
    );
    newToken = switched.token;
    previousVersionId = switched.previousCurrent;
    await insertRawChunks(
      switchClient,
      chunks.map((c, i) =>
        rawChunkRow(
          c,
          ctx,
          versionId,
          generation.generation_id,
          embeddings[i]!,
          embedder.model,
        ),
      ),
    );
    if (path === "fresh") {
      await switchClient.query(
        `UPDATE source_version SET status = 'published', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenantId, docId, versionId],
      );
      await switchClient.query(
        `UPDATE source_document SET current_version_id = $3, updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId, versionId],
      );
    }
    if (path === "fresh") {
      await switchClient.query(
        `INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type,
                             aggregate_id, payload, priority)
         VALUES (gen_random_uuid()::text, $1, 'version.published', 'source_version',
                 $2, $3::jsonb, 3)`,
        [
          tenantId,
          `${docId}/${versionId}`,
          JSON.stringify({
            doc_id: docId,
            version_id: versionId,
            generation_id: generation.generation_id,
            fencing_token: newToken,
            previous_version_id: previousVersionId,
            chunks: chunks.length,
          }),
        ],
      );
    }
    await switchClient.query("COMMIT");
  } catch (err) {
    await switchClient.query("ROLLBACK").catch(() => undefined);
    switchClient.release();
    throw err;
  }
  switchClient.release();

  // ---- 阶段 4：OS 写入 staged → 激活 active → 验证可检索 ----
  const ops: string[] = [];
  chunks.forEach((c, i) => {
    ops.push(
      JSON.stringify({
        index: {
          _index: physical,
          _id: chunkDocId(tenantId, docId, versionId) + c.chunkId,
        },
      }),
    );
    ops.push(
      JSON.stringify(
        osDoc(
          c,
          ctx,
          versionId,
          generation.generation_id,
          embeddings[i]!,
          loaded.ir_hash,
        ),
      ),
    );
  });
  await os.bulk(ops);
  await os.refresh(physical); // update_by_query 走搜索：bulk 后必须先 refresh 才可见
  const activated = await os.updateByQuery(
    physical,
    {
      bool: {
        filter: [
          { term: { tenant_id: tenantId } },
          { term: { doc_id: docId } },
          { term: { version_id: versionId } },
          { term: { state: "staged" } },
        ],
      },
    },
    { source: "ctx._source.state = 'active'", lang: "painless" },
  );
  void activated;
  const visible = await os.count(physical, {
    bool: {
      filter: [
        { term: { tenant_id: tenantId } },
        { term: { doc_id: docId } },
        { term: { version_id: versionId } },
        { term: { state: "active" } },
      ],
    },
  });
  if (visible === 0) {
    throw new Error(
      `激活后验证失败：新版本无可检索 chunk（fail closed，fallback 保持可查）: ${docId}/${versionId}`,
    );
  }

  // ---- 阶段 5：确认可用 → 清 fallback → 旧候选退休 ----
  const confirmClient = await pool.connect();
  try {
    await confirmClient.query("BEGIN");
    const m = await lockManifest(confirmClient, tenantId, docId);
    // 删除/撤权并发时 token 已被提升 → 此处 fail closed，保留 staged 内容待清理
    assertActivatable(m, { fencingToken: newToken });
    await confirmActivation(confirmClient, tenantId, docId, newToken);
    await confirmClient.query(
      `UPDATE raw_chunk SET state = 'active', updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3
         AND generation_id = $4 AND state = 'staged'`,
      [tenantId, docId, versionId, generation.generation_id],
    );
    // 确认新版本可用后才让旧版本退出（过渡期保持 published，可被撤版回退）
    if (previousVersionId && previousVersionId !== versionId) {
      await confirmClient.query(
        `UPDATE source_version SET status = 'superseded', retired_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3
           AND status = 'published'`,
        [tenantId, docId, previousVersionId],
      );
    }
    // Step 9：版本更新（switch 路径）同样发 DocumentPublished——Wiki 编译按
    // 「已发布文档版本」驱动（§8.2）；fresh 路径已在切换事务内发过，不重复
    if (path !== "fresh") {
      await confirmClient.query(
        `INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type,
                             aggregate_id, payload, priority)
         VALUES (gen_random_uuid()::text, $1, 'version.published', 'source_version',
                 $2, $3::jsonb, 3)`,
        [
          tenantId,
          `${docId}/${versionId}`,
          JSON.stringify({
            doc_id: docId,
            version_id: versionId,
            generation_id: generation.generation_id,
            fencing_token: newToken,
            previous_version_id: previousVersionId,
            chunks: chunks.length,
          }),
        ],
      );
    }
    await confirmClient.query("COMMIT");
  } catch (err) {
    await confirmClient.query("ROLLBACK").catch(() => undefined);
    confirmClient.release();
    throw err;
  }
  confirmClient.release();
  if (previousVersionId && previousVersionId !== versionId) {
    await retireVersion(deps, tenantId, docId, previousVersionId);
  }

  return {
    docId,
    versionId,
    generationId: generation.generation_id,
    chunks: chunks.length,
    fencingToken: newToken,
    previousVersionId,
    path,
  };
}

/** 旧候选退休：OS 标记 retired（查询过滤 state=active 即不可见）+ PG 同步 */
export async function retireVersion(
  deps: IndexerDeps,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<void> {
  const generation = await getActiveGeneration(deps.pool);
  if (!generation) return;
  await deps.os.updateByQuery(
    generation.physical_index,
    {
      bool: {
        filter: [
          { term: { tenant_id: tenantId } },
          { term: { doc_id: docId } },
          { term: { version_id: versionId } },
          { term: { state: "active" } },
        ],
      },
    },
    { source: "ctx._source.state = 'retired'", lang: "painless" },
  );
  await deps.pool.query(
    `UPDATE raw_chunk SET state = 'retired', updated_at = now()
     WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
    [tenantId, docId, versionId],
  );
}

// ---------------------------------------------------------------------------
// tombstone：删除/撤权的物理落地（栅栏已在 blockDocument 同步竖起）
// ---------------------------------------------------------------------------

export async function applyTombstone(
  deps: IndexerDeps,
  tombstoneId: number,
): Promise<{ removed: number }> {
  const { pool, os } = deps;
  const client = await pool.connect();
  let tenantId: string;
  let docId: string;
  let versionId: string | null;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      id: number;
      tenant_id: string;
      doc_id: string;
      version_id: string | null;
      scope: string;
    }>(
      `SELECT id, tenant_id, doc_id, version_id, scope FROM index_tombstone
       WHERE id = $1 AND applied_at IS NULL FOR UPDATE`,
      [tombstoneId],
    );
    const t = rows[0];
    if (!t) {
      await client.query("COMMIT");
      return { removed: 0 }; // 已应用或不存在 → 幂等成功
    }
    tenantId = t.tenant_id;
    docId = t.doc_id;
    versionId = t.version_id;
    await client.query(
      `UPDATE index_tombstone SET applied_at = now() WHERE id = $1`,
      [tombstoneId],
    );
    // PG 账本先行（阻断一切再激活路径），OS 物理删除随后
    if (versionId) {
      await client.query(
        `UPDATE raw_chunk SET state = 'retired', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [tenantId, docId, versionId],
      );
    } else {
      await client.query(
        `UPDATE raw_chunk SET state = 'retired', updated_at = now()
         WHERE tenant_id = $1 AND doc_id = $2`,
        [tenantId, docId],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release(); // 幂等早退路径同样必须归还连接
  }

  // 覆盖所有代际的物理索引（含 retired 未删的旧索引）
  const gens = await pool.query<{ physical_index: string }>(
    `SELECT physical_index FROM index_generation`,
  );
  let removed = 0;
  for (const g of gens.rows) {
    if (!(await os.indexExists(g.physical_index))) continue;
    const filter: Record<string, unknown> = {
      bool: {
        filter: [
          { term: { tenant_id: tenantId } },
          { term: { doc_id: docId } },
          ...(versionId ? [{ term: { version_id: versionId } }] : []),
        ],
      },
    };
    removed += await os.deleteByQuery(g.physical_index, filter);
  }
  return { removed };
}

// ---------------------------------------------------------------------------
// ACL 变更（撤权收紧）：重算 token；无 allow 剩余 → chunk 全部退出查询索引
// ---------------------------------------------------------------------------

export async function reindexDocAcl(
  deps: IndexerDeps,
  input: { tenantId: string; docId: string },
): Promise<{ chunks: number; tokens: number; emptied: boolean }> {
  const { pool, os } = deps;
  const { rows } = await pool.query<AclRule>(
    `SELECT principal_type, principal_id, effect, security_domain
     FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
    [input.tenantId, input.docId],
  );
  const tokens = allowTokens(rows);
  const generation = await getActiveGeneration(pool);
  if (!generation)
    return { chunks: 0, tokens: tokens.length, emptied: tokens.length === 0 };

  if (tokens.length === 0) {
    // 收紧到无任何 allow：全部退出查询索引（fail closed；PDP 终审兜底）
    const deactivated = await os.updateByQuery(
      generation.physical_index,
      {
        bool: {
          filter: [
            { term: { tenant_id: input.tenantId } },
            { term: { doc_id: input.docId } },
            { term: { state: "active" } },
          ],
        },
      },
      { source: "ctx._source.state = 'retired'", lang: "painless" },
    );
    await pool.query(
      `UPDATE raw_chunk SET state = 'retired', acl_tokens = '{}', updated_at = now()
       WHERE tenant_id = $1 AND doc_id = $2`,
      [input.tenantId, input.docId],
    );
    return { chunks: deactivated, tokens: 0, emptied: true };
  }

  const updated = await os.updateByQuery(
    generation.physical_index,
    {
      bool: {
        filter: [
          { term: { tenant_id: input.tenantId } },
          { term: { doc_id: input.docId } },
        ],
      },
    },
    {
      source: "ctx._source.acl_tokens = params.tokens",
      lang: "painless",
      params: { tokens },
    },
  );
  await pool.query(
    `UPDATE raw_chunk SET acl_tokens = $3, updated_at = now()
     WHERE tenant_id = $1 AND doc_id = $2`,
    [input.tenantId, input.docId, tokens],
  );
  return { chunks: updated, tokens: tokens.length, emptied: false };
}

// ---------------------------------------------------------------------------
// 蓝绿重建：新代际全量构建 → 校验（文档数/chunk 数/ACL 抽样）→ 激活
// ---------------------------------------------------------------------------

export interface RebuildResult {
  generationId: string;
  docs: number;
  chunks: number;
  skipped: { docId: string; reason: string }[];
}

export async function rebuildGeneration(
  deps: IndexerDeps,
  opts: { force?: boolean } = {},
): Promise<RebuildResult> {
  const { pool, os, embedder } = deps;
  const pipeline = resolvePipeline();
  const active = await getActiveGeneration(pool);
  if (
    active &&
    active.fingerprint === pipelineFingerprint(pipeline) &&
    !opts.force
  ) {
    throw new Error(
      `active 代际指纹未变更（${active.fingerprint}），无需重建（force=true 强制）`,
    );
  }
  const generation = await createGeneration(pool, os, pipeline);
  const physical = generation.physical_index;

  const { rows } = await pool.query<{
    tenant_id: string;
    doc_id: string;
    version_id: string;
  }>(
    `SELECT m.tenant_id, m.doc_id, m.current_version_id AS version_id
     FROM query_visibility_manifest m
     JOIN source_version v
       ON v.tenant_id = m.tenant_id AND v.doc_id = m.doc_id
      AND v.version_id = m.current_version_id AND v.status = 'published'
     WHERE m.blocked = false AND m.current_version_id IS NOT NULL`,
  );

  const skipped: { docId: string; reason: string }[] = [];
  let totalChunks = 0;
  for (const r of rows) {
    try {
      totalChunks += await buildIntoGeneration(deps, embedder, {
        tenantId: r.tenant_id,
        docId: r.doc_id,
        versionId: r.version_id,
        generationId: generation.generation_id,
        physical,
      });
    } catch (err) {
      // 单文档失败不阻断重建；记入 skipped，对账与告警兜底
      skipped.push({
        docId: r.doc_id,
        reason: err instanceof Error ? err.message.slice(0, 200) : String(err),
      });
    }
  }

  // 校验：文档数 / chunk 数 / ACL 抽样（每 10 文档抽 1，至少 1）
  const osChunks = await os.count(physical);
  const pgChunks = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM raw_chunk WHERE generation_id = $1`,
    [generation.generation_id],
  );
  if (Number(pgChunks.rows[0]!.n) !== osChunks) {
    throw new Error(
      `代际校验失败：PG chunk=${pgChunks.rows[0]!.n} ≠ OS chunk=${osChunks}`,
    );
  }
  const sampled = await sampleAcl(deps, physical);
  if (sampled.mismatch > 0) {
    throw new Error(
      `代际校验失败：ACL 抽样 ${sampled.mismatch} 个文档 token 不一致`,
    );
  }

  await pool.query(
    `UPDATE index_generation SET status = 'ready', ready_at = now(), stats = $2
     WHERE generation_id = $1`,
    [
      generation.generation_id,
      JSON.stringify({
        docs: rows.length - skipped.length,
        chunks: totalChunks,
      }),
    ],
  );
  await activateGeneration(pool, os, generation.generation_id);
  return {
    generationId: generation.generation_id,
    docs: rows.length - skipped.length,
    chunks: totalChunks,
    skipped,
  };
}

/** 重建用：把版本构建进指定代际（staged；激活由 activateGeneration 统一翻转） */
async function buildIntoGeneration(
  deps: IndexerDeps,
  embedder: EmbeddingProvider,
  input: {
    tenantId: string;
    docId: string;
    versionId: string;
    generationId: string;
    physical: string;
  },
): Promise<number> {
  const loaded = await loadVersion(
    deps.pool,
    input.tenantId,
    input.docId,
    input.versionId,
  );
  if (!loaded) throw new VersionStateError(`版本不存在: ${input.docId}`);
  const tokens = allowTokens(loaded.acl);
  if (tokens.length === 0) {
    throw new AclMissingError(`无 allow ACL（fail closed）: ${input.docId}`);
  }
  const ctx: ChunkContextFull = {
    tenantId: input.tenantId,
    docId: input.docId,
    docTitle: loaded.original_filename ?? input.docId,
    authorityLevel: loaded.authority_level,
    securityDomain: loaded.security_domain,
    language: loaded.language,
    effectiveFrom: loaded.effective_from,
    effectiveTo: loaded.effective_to,
    aclTokens: tokens,
  };
  const chunks = chunkDocument(
    loaded.blocks,
    {
      versionId: input.versionId,
      docTitle: ctx.docTitle,
      domain: loaded.domain,
      effectiveFrom: ctx.effectiveFrom?.toISOString() ?? null,
      effectiveTo: ctx.effectiveTo?.toISOString() ?? null,
      language: ctx.language,
    },
    new DeterministicContextualizer(),
  );
  const embeddings = await embedder.embed(
    chunks.map((c) => `${c.contextPrefix}\n${c.text}`),
  );
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await insertRawChunks(
      client,
      chunks.map((c, i) =>
        rawChunkRow(
          c,
          ctx,
          input.versionId,
          input.generationId,
          embeddings[i]!,
          embedder.model,
        ),
      ),
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    throw err;
  }
  client.release();
  const ops: string[] = [];
  chunks.forEach((c, i) => {
    ops.push(
      JSON.stringify({
        index: {
          _index: input.physical,
          _id:
            chunkDocId(input.tenantId, input.docId, input.versionId) +
            c.chunkId,
        },
      }),
    );
    ops.push(
      JSON.stringify(
        osDoc(
          c,
          ctx,
          input.versionId,
          input.generationId,
          embeddings[i]!,
          loaded.ir_hash,
        ),
      ),
    );
  });
  await deps.os.bulk(ops);
  await deps.os.refresh(input.physical); // 同上：激活更新前先让 bulk 可见
  // 重建内容直接以 active 状态写入（该代际整体尚未激活，read 别名不在其上）
  await deps.os.updateByQuery(
    input.physical,
    {
      bool: {
        filter: [
          { term: { tenant_id: input.tenantId } },
          { term: { doc_id: input.docId } },
          { term: { version_id: input.versionId } },
          { term: { state: "staged" } },
        ],
      },
    },
    { source: "ctx._source.state = 'active'", lang: "painless" },
  );
  return chunks.length;
}

async function sampleAcl(
  deps: IndexerDeps,
  physical: string,
): Promise<{ sampled: number; mismatch: number }> {
  const { rows } = await deps.pool.query<{
    tenant_id: string;
    doc_id: string;
    acl_tokens: string[];
  }>(
    `SELECT DISTINCT tenant_id, doc_id, acl_tokens FROM raw_chunk
     WHERE generation_id = (SELECT generation_id FROM index_generation WHERE physical_index = $1)
       AND state = 'staged'`,
    [physical],
  );
  if (rows.length === 0) return { sampled: 0, mismatch: 0 };
  const step = Math.max(1, Math.floor(rows.length / 10));
  let mismatch = 0;
  let sampled = 0;
  for (let i = 0; i < rows.length; i += step) {
    const r = rows[i]!;
    sampled += 1;
    const { rows: acl } = await deps.pool.query(
      `SELECT principal_type, principal_id, effect, security_domain
       FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
      [r.tenant_id, r.doc_id],
    );
    const expect = allowTokens(acl as AclRule[]);
    const got = [...r.acl_tokens].sort();
    if (JSON.stringify(expect) !== JSON.stringify(got)) mismatch += 1;
  }
  return { sampled, mismatch };
}

export type { ManifestRow };

/** 事务模板：BEGIN/COMMIT/ROLLBACK + 连接必还（防泄漏与脏事务） */
async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
