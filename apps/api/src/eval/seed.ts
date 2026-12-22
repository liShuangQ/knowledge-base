/**
 * Step 6 查询链路测试共享工具：直接落库 + indexVersion 发布（绕过上传/扫描，
 * 聚焦检索/引用/权限行为），与 indexing.test.ts 同模式但支持任意租户/文档集清理。
 */
import type { Pool } from "pg";
import {
  DeterministicMockEmbedder,
  indexVersion,
  type EmbeddingProvider,
  type IrBlock,
  type OpenSearchClient,
} from "@kb/retrieval";

export interface SeedInput {
  tenantId: string;
  docId: string;
  versionId: string;
  filename?: string;
  acl: { principal_type: string; principal_id: string; effect: string }[];
  blocks: IrBlock[];
  supersedes?: string;
  authority?: string;
  domain?: string | null;
  spaceId?: string;
  spaceName?: string;
  sourceType?: string;
  tags?: string[];
  meta?: Record<string, string>;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

export async function seedVersion(pool: Pool, input: SeedInput): Promise<void> {
  await pool.query(
    `INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [input.tenantId],
  );
  const spaceId = input.spaceId ?? "default";
  if (spaceId !== "default") {
    await pool.query(
      `INSERT INTO space (tenant_id, space_id, name, is_default)
       VALUES ($1, $2, $3, false)
       ON CONFLICT (tenant_id, space_id) DO NOTHING`,
      [input.tenantId, spaceId, input.spaceName ?? spaceId],
    );
  }
  await pool.query(
    `INSERT INTO source_document
       (tenant_id, doc_id, authority_level, domain, space_id, source_type, tags, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb)
     ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
    [
      input.tenantId,
      input.docId,
      input.authority ?? "normal",
      input.domain === undefined ? "finance" : input.domain,
      spaceId,
      input.sourceType ?? "upload",
      input.tags ?? [],
      JSON.stringify(input.meta ?? {}),
    ],
  );
  await pool.query(
    `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
        storage_key, status, original_filename, size_bytes, effective_from,
        effective_to, supersedes_version_id, parser_name, parser_version, ir_hash)
     VALUES ($1,$2,$3,$4,$5,'quality_checked',$6,10,$7,$8,$9,'test','1.0.0','sha256:x')
     ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
    [
      input.tenantId,
      input.docId,
      input.versionId,
      `sha256:${input.versionId}`,
      `test/${input.versionId}`,
      input.filename ?? `${input.docId}.md`,
      input.effectiveFrom ?? null,
      input.effectiveTo ?? null,
      input.supersedes ?? null,
    ],
  );
  const ir = {
    ir_version: 1,
    doc_id: input.docId,
    version_id: input.versionId,
    parser: { name: "test", version: "1.0.0" },
    content_hash: `sha256:${input.versionId}`,
    language: "zh",
    blocks: input.blocks,
    quality: { status: "passed", warnings: [] },
  };
  await pool.query(
    `INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version, parser_name,
        parser_version, engines, content_hash, ir_hash, ir, quality_status)
     VALUES ($1,$2,$3,1,'test','1.0.0','{}',$4,$5,$6,'passed')
     ON CONFLICT DO NOTHING`,
    [
      input.tenantId,
      input.docId,
      input.versionId,
      `sha256:${input.versionId}`,
      `sha256:${input.versionId}`,
      JSON.stringify(ir),
    ],
  );
  for (const e of input.acl) {
    await pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
      [input.tenantId, input.docId, e.principal_type, e.principal_id, e.effect],
    );
  }
}

export interface IndexDeps {
  pool: Pool;
  os: OpenSearchClient;
  /** Step 11：评测基线需要用真实 embedder 播种（indexVersion 接口即 EmbeddingProvider） */
  embedder: EmbeddingProvider;
}

export function makeIndexDeps(pool: Pool, os: OpenSearchClient): IndexDeps {
  return { pool, os, embedder: new DeterministicMockEmbedder() };
}

/** 种子并发布（indexVersion 全链路：manifest + raw_chunk + OS active） */
export async function seedAndPublish(
  deps: IndexDeps,
  input: SeedInput,
): Promise<void> {
  await seedVersion(deps.pool, input);
  await indexVersion(deps, {
    tenantId: input.tenantId,
    docId: input.docId,
    versionId: input.versionId,
  });
}

/** 清理文档集（顺序：manifest→job→outbox→acl→version→document + OS 通配） */
export async function cleanupDocs(
  deps: IndexDeps,
  tenantId: string,
  docIds: string[],
): Promise<void> {
  if (docIds.length === 0) return;
  await deps.pool.query(
    `DELETE FROM query_evidence WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM query_run q WHERE tenant_id = $1 AND NOT EXISTS (
       SELECT 1 FROM query_evidence e WHERE e.query_id = q.id)`,
    [tenantId],
  );
  await deps.pool.query(
    `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM index_tombstone WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM outbox WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.pool.query(
    `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = ANY($2)`,
    [tenantId, docIds],
  );
  await deps.os
    .deleteByQuery("kb-chunks-*", {
      bool: {
        filter: [
          { term: { tenant_id: tenantId } },
          { terms: { doc_id: docIds } },
        ],
      },
    })
    .catch(() => undefined);
}
