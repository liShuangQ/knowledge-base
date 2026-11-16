/**
 * Step 5 索引集成测试（make test-index）：真实 PostgreSQL + OpenSearch。
 * 覆盖验收点：无 ACL 的 chunk 不进入查询索引；切块/向量/BM25 可检索；
 * 幂等重放；过渡期旧版本仍可查（无空窗）；崩溃恢复；管线指纹变更 fail closed；
 * 蓝绿代际切换（building→ready→active→retired）无空窗、旧版本不复活。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  AclMissingError,
  DeterministicMockEmbedder,
  OpenSearchClient,
  OpenSearchError,
  PipelineChangedError,
  VersionStateError,
  indexVersion,
  rebuildGeneration,
  reconcileIndex,
  resolvePipeline,
  pipelineFingerprint,
  ALIAS_READ,
  getActiveGeneration,
} from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

let client: Pool;
let os: OpenSearchClient;
const embedder = new DeterministicMockEmbedder();
const deps = () => ({ pool: client, os, embedder });

const TENANT = "t-index-test";

/** 直接落库一版 quality_checked 文档（绕过上传/扫描链路，聚焦索引行为） */
async function seedVersion(input: {
  docId: string;
  versionId: string;
  filename?: string;
  acl?: { principal_type: string; principal_id: string; effect: string }[];
  blocks: unknown[];
  supersedes?: string;
  authority?: string;
  effectiveFrom?: string | null;
}) {
  await client.query(
    `INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [TENANT],
  );
  await client.query(
    `INSERT INTO source_document (tenant_id, doc_id, authority_level, domain)
     VALUES ($1, $2, $3, 'finance')
     ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
    [TENANT, input.docId, input.authority ?? "normal"],
  );
  await client.query(
    `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
        storage_key, status, original_filename, size_bytes, effective_from,
        supersedes_version_id, parser_name, parser_version, ir_hash)
     VALUES ($1,$2,$3,$4,$5,'quality_checked',$6,10,$7,$8,'test','1.0.0','sha256:x')
     ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
    [
      TENANT,
      input.docId,
      input.versionId,
      `sha256:${input.versionId}`,
      `test/${input.versionId}`,
      input.filename ?? `${input.docId}.md`,
      input.effectiveFrom ?? null,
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
  await client.query(
    `INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version, parser_name,
        parser_version, engines, content_hash, ir_hash, ir, quality_status)
     VALUES ($1,$2,$3,1,'test','1.0.0','{}',$4,$5,$6,'passed')
     ON CONFLICT DO NOTHING`,
    [
      TENANT,
      input.docId,
      input.versionId,
      `sha256:${input.versionId}`,
      `sha256:${input.versionId}`,
      JSON.stringify(ir),
    ],
  );
  for (const e of input.acl ?? []) {
    await client.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
      [TENANT, input.docId, e.principal_type, e.principal_id, e.effect],
    );
  }
}

function irBlocks(marker: string): unknown[] {
  return [
    {
      block_id: "blk:md-h-0001",
      type: "heading",
      text: `报销制度 ${marker}`,
      section_path: [`第一章 报销制度 ${marker}`],
      heading_level: 1,
      confidence: 1,
      provenance: "extracted",
    },
    {
      block_id: "blk:md-p-0001",
      type: "paragraph",
      text: `差旅报销需要提供发票 ${marker}，住宿上限为每天五百元。`,
      page: 1,
      bbox: [10, 20, 300, 60],
      confidence: 1,
      provenance: "extracted",
    },
    {
      block_id: "blk:md-table-0001",
      type: "table",
      text: "费用项目 | 上限（元/天）",
      table_ref: {
        table_id: "tbl:1",
        row: 0,
        columns: ["费用项目", "上限（元/天）"],
      },
      page: 2,
      confidence: 1,
      provenance: "extracted",
    },
    {
      block_id: "blk:md-tr-0002",
      type: "table_row",
      text: `住宿 ${marker} | 500`,
      table_ref: {
        table_id: "tbl:1",
        row: 1,
        columns: ["费用项目", "上限（元/天）"],
      },
      page: 2,
      bbox: [10, 30, 300, 45],
      confidence: 1,
      provenance: "extracted",
    },
  ];
}

const ALLOW_ALICE = [
  { principal_type: "user", principal_id: "alice", effect: "allow" },
];

beforeAll(async () => {
  if (!hasDeps) return;
  client = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
  await migrate();
  await cleanupTenant(); // 清理历史失败运行残留（重跑安全）
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanupTenant();
  await client.end();
});

async function migrate(): Promise<void> {
  const lock = new (await import("pg")).Client({ connectionString: dsn });
  await lock.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(727002)");
    const { runMigrations } = await import("../src/scripts/migrate-lib.js");
    await runMigrations(dsn!);
  } finally {
    await lock.query("SELECT pg_advisory_unlock(727002)");
    await lock.end();
  }
}

async function cleanupTenant(): Promise<void> {
  await client.query(
    `DELETE FROM query_visibility_manifest WHERE tenant_id = $1`,
    [TENANT],
  );
  // 本测试经治理路径入队的任务/事件一并清理：
  // jobs.test.ts 的认领断言假设无其他 pending 任务（priority 抢占），不得残留
  await client.query(`DELETE FROM job WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM outbox WHERE tenant_id = $1`, [TENANT]);
  // 先删引用方：acl 无级联；version → document_ir / raw_chunk 级联
  await client.query(`DELETE FROM source_acl WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM source_version WHERE tenant_id = $1`, [
    TENANT,
  ]);
  await client.query(`DELETE FROM source_document WHERE tenant_id = $1`, [
    TENANT,
  ]);
  // OS 物理文档同步清理（一次通配所有代际物理索引），保持对账干净
  await os
    .deleteByQuery("kb-chunks-*", { term: { tenant_id: TENANT } })
    .catch(() => undefined);
}

d("make test-index：切块、索引与可见性发布", () => {
  it("无 allow ACL 的文档被拒绝进入查询索引（fail closed），版本留在 quality_checked", async () => {
    await seedVersion({
      docId: "doc:noacl-1",
      versionId: "ver:noacl-1",
      acl: [],
      blocks: irBlocks("NOACL"),
    });
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:noacl-1",
        versionId: "ver:noacl-1",
      }),
    ).rejects.toBeInstanceOf(AclMissingError);
    const st = await client.query(
      `SELECT status FROM source_version WHERE doc_id = 'doc:noacl-1'`,
    );
    expect(st.rows[0]!.status).toBe("quality_checked");
    const gen = await getActiveGeneration(deps().pool);
    if (gen) {
      const n = await os.count(gen.physical_index, {
        bool: {
          filter: [
            { term: { tenant_id: TENANT } },
            { term: { doc_id: "doc:noacl-1" } },
          ],
        },
      });
      expect(n).toBe(0);
    }
  });

  it("正常发布：published + manifest 指针 + raw_chunk 账本 + OS 可检索（BM25/knn/精确编号）", async () => {
    await seedVersion({
      docId: "doc:idx-1",
      versionId: "ver:idx-1",
      filename: "差旅报销制度.md",
      acl: ALLOW_ALICE,
      blocks: irBlocks("IDX1"),
    });
    const result = await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:idx-1",
      versionId: "ver:idx-1",
    });
    expect(result.path).toBe("fresh");
    expect(result.chunks).toBeGreaterThan(2);

    const v = await client.query(
      `SELECT status FROM source_version WHERE doc_id='doc:idx-1' AND version_id='ver:idx-1'`,
    );
    expect(v.rows[0]!.status).toBe("published");
    const m = await client.query(
      `SELECT current_version_id, fallback_version_id, active_index_generation, blocked
       FROM query_visibility_manifest WHERE tenant_id=$1 AND doc_id='doc:idx-1'`,
      [TENANT],
    );
    expect(m.rows[0]!.current_version_id).toBe("ver:idx-1");
    expect(m.rows[0]!.fallback_version_id).toBeNull();
    expect(m.rows[0]!.active_index_generation).toBe(result.generationId);
    expect(m.rows[0]!.blocked).toBe(false);

    // raw_chunk：全部 active、ACL token 正确、parent/child 齐备
    const rc = await client.query(
      `SELECT role, state, acl_tokens FROM raw_chunk
       WHERE tenant_id=$1 AND doc_id='doc:idx-1' AND version_id='ver:idx-1'`,
      [TENANT],
    );
    expect(rc.rows.length).toBe(result.chunks);
    expect(rc.rows.every((r) => r.state === "active")).toBe(true);
    expect(rc.rows.every((r) => r.acl_tokens.includes("user:alice"))).toBe(
      true,
    );
    expect(rc.rows.some((r) => r.role === "parent")).toBe(true);
    expect(rc.rows.some((r) => r.role === "child")).toBe(true);

    const gen = (await getActiveGeneration(deps().pool))!;
    // BM25（smartcn 中文）命中
    const bm25 = await os.search(gen.physical_index, {
      size: 5,
      query: {
        bool: {
          must: [{ match: { body: "差旅报销 发票" } }],
          filter: [
            { term: { tenant_id: TENANT } },
            { term: { doc_id: "doc:idx-1" } },
            { term: { state: "active" } },
            { terms: { acl_tokens: ["user:alice"] } },
          ],
        },
      },
    });
    expect(bm25.total).toBeGreaterThan(0);
    // 精确编号字段
    const code = await os.search(gen.physical_index, {
      size: 5,
      query: {
        bool: {
          must: [{ term: { codes: "IDX1" } }],
          filter: [
            { term: { doc_id: "doc:idx-1" } },
            { term: { state: "active" } },
          ],
        },
      },
    });
    expect(code.total).toBeGreaterThan(0);
    // knn 向量检索（mock 确定性向量）
    const qvec = embedder.embedOne("差旅报销 发票 住宿上限");
    // OS 2.17：knn 作为 query 子句（携带自身 filter），与 ACL/状态前置过滤组合
    const knn = await os.search(gen.physical_index, {
      size: 5,
      query: {
        knn: {
          embedding: {
            vector: qvec,
            k: 5,
            filter: {
              bool: {
                filter: [
                  { term: { tenant_id: TENANT } },
                  { term: { state: "active" } },
                  { terms: { acl_tokens: ["user:alice"] } },
                ],
              },
            },
          },
        },
      },
      _source: ["chunk_id", "version_id"],
    });
    expect(knn.total).toBeGreaterThan(0);
    expect(knn.hits[0]!._source["version_id"]).toBe("ver:idx-1");
    // ACL 预过滤：bob 的 token 查不到 alice-only 文档
    const bob = await os.search(gen.physical_index, {
      size: 5,
      query: {
        bool: {
          must: [{ match_all: {} }],
          filter: [
            { term: { tenant_id: TENANT } },
            { term: { doc_id: "doc:idx-1" } },
            { term: { state: "active" } },
            { terms: { acl_tokens: ["user:bob"] } },
          ],
        },
      },
    });
    expect(bob.total).toBe(0);
  });

  it("幂等重放：重复 indexVersion 不产生重复 chunk，manifest 不变", async () => {
    const before = await client.query(
      `SELECT COUNT(*) AS n FROM raw_chunk WHERE tenant_id=$1 AND doc_id='doc:idx-1'`,
      [TENANT],
    );
    const again = await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:idx-1",
      versionId: "ver:idx-1",
    });
    expect(again.path).toBe("recovery");
    const after = await client.query(
      `SELECT COUNT(*) AS n FROM raw_chunk WHERE tenant_id=$1 AND doc_id='doc:idx-1'`,
      [TENANT],
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it("过渡期无空窗：切换后、激活前，fallback 旧版本仍可查；恢复路径收敛", async () => {
    // v1 已发布（doc:idx-1）。构造 v2 并用「激活失败一次」的客户端制造中间态
    await seedVersion({
      docId: "doc:idx-1",
      versionId: "ver:idx-2",
      supersedes: "ver:idx-1",
      acl: ALLOW_ALICE,
      blocks: irBlocks("IDX2"),
    });
    let sabotaged = true;
    const flakyOs = Object.create(os) as OpenSearchClient;
    flakyOs.updateByQuery = async function (
      index: string,
      query: Record<string, unknown>,
      script: Record<string, unknown>,
    ) {
      if (sabotaged && JSON.stringify(query).includes("staged")) {
        sabotaged = false;
        throw new OpenSearchError("模拟激活失败（制造中间态）", 503);
      }
      return os.updateByQuery(index, query, script);
    };
    const flakyDeps = { ...deps(), os: flakyOs };
    await expect(
      indexVersion(flakyDeps, {
        tenantId: TENANT,
        docId: "doc:idx-1",
        versionId: "ver:idx-2",
      }),
    ).rejects.toThrow(/激活失败/);

    // 中间态断言：manifest current=v2 / fallback=v1；v1 仍可查（无空窗）
    const mid = await client.query(
      `SELECT current_version_id, fallback_version_id, fencing_token
       FROM query_visibility_manifest WHERE tenant_id=$1 AND doc_id='doc:idx-1'`,
      [TENANT],
    );
    expect(mid.rows[0]!.current_version_id).toBe("ver:idx-2");
    expect(mid.rows[0]!.fallback_version_id).toBe("ver:idx-1");
    const gen = (await getActiveGeneration(deps().pool))!;
    const visibleMid = await os.count(gen.physical_index, {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { doc_id: "doc:idx-1" } },
          { terms: { version_id: ["ver:idx-2", "ver:idx-1"] } },
          { term: { state: "active" } },
        ],
      },
    });
    expect(visibleMid).toBeGreaterThan(0); // v1 仍 active

    // 恢复：真实客户端重跑 → v2 active、v1 retired、fallback 清空
    const recovered = await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:idx-1",
      versionId: "ver:idx-2",
    });
    expect(recovered.path).toBe("recovery");
    const done = await client.query(
      `SELECT current_version_id, fallback_version_id
       FROM query_visibility_manifest WHERE tenant_id=$1 AND doc_id='doc:idx-1'`,
      [TENANT],
    );
    expect(done.rows[0]!.current_version_id).toBe("ver:idx-2");
    expect(done.rows[0]!.fallback_version_id).toBeNull();
    const v1Os = await os.count(gen.physical_index, {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { doc_id: "doc:idx-1" } },
          { term: { version_id: "ver:idx-1" } },
          { term: { state: "active" } },
        ],
      },
    });
    expect(v1Os).toBe(0); // 旧版本不复活
    const v1Status = await client.query(
      `SELECT status FROM source_version WHERE doc_id='doc:idx-1' AND version_id='ver:idx-1'`,
    );
    expect(v1Status.rows[0]!.status).toBe("superseded");
  });

  it("superseded 版本不能被再次索引（迟到任务不复活）", async () => {
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:idx-1",
        versionId: "ver:idx-1",
      }),
    ).rejects.toBeInstanceOf(VersionStateError);
  });

  it("管线指纹变更：单文档索引 fail closed，要求蓝绿重建", async () => {
    await seedVersion({
      docId: "doc:idx-2",
      versionId: "ver:idx-2a",
      acl: ALLOW_ALICE,
      blocks: irBlocks("IDX2A"),
    });
    // 伪造一个指纹不同的 active 代际
    await client.query(
      `UPDATE index_generation SET fingerprint = 'deadbeefdeadbeef' WHERE status='active'`,
    );
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:idx-2",
        versionId: "ver:idx-2a",
      }),
    ).rejects.toBeInstanceOf(PipelineChangedError);
    // 还原指纹（指向真实管线指纹）
    await client.query(
      `UPDATE index_generation SET fingerprint = $1 WHERE status='active'`,
      [pipelineFingerprint(resolvePipeline())],
    );
  });

  it("蓝绿重建：building→ready→active 无空窗、旧代际 retired、内容一致", async () => {
    const before = (await getActiveGeneration(deps().pool))!;
    const beforeCount = await os.count(before.physical_index, {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { state: "active" } },
        ],
      },
    });
    const result = await rebuildGeneration(deps(), { force: true });
    expect(result.docs).toBeGreaterThanOrEqual(1);
    expect(result.chunks).toBeGreaterThan(0);

    const after = (await getActiveGeneration(deps().pool))!;
    expect(after.generation_id).not.toBe(before.generation_id);
    expect(after.status).toBe("active");
    // 旧代际 retired
    const old = await client.query(
      `SELECT status FROM index_generation WHERE generation_id = $1`,
      [before.generation_id],
    );
    expect(old.rows[0]!.status).toBe("retired");
    // 读别名只指向新物理索引
    const aliases = await os.aliasIndices(ALIAS_READ);
    expect(aliases).toContain(after.physical_index);
    expect(aliases).not.toContain(before.physical_index);
    // 新索引内容量不减少（无空窗）
    const afterCount = await os.count(after.physical_index, {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { state: "active" } },
        ],
      },
    });
    expect(afterCount).toBe(beforeCount);
    // manifest 全部翻到新代际
    const m = await client.query(
      `SELECT COUNT(*) AS n FROM query_visibility_manifest
       WHERE tenant_id=$1 AND active_index_generation <> $2`,
      [TENANT, after.generation_id],
    );
    expect(Number(m.rows[0]!.n)).toBe(0);
  });

  it("对账通过：文档数/chunk 数/ACL 抽样/当前版本数一致", async () => {
    const report = await reconcileIndex(deps().pool, os);
    expect(report.ok, JSON.stringify(report.items.filter((i) => !i.ok))).toBe(
      true,
    );
  });

  it("切块证据定位落在索引文档（page/bbox/table_ref 可取回）", async () => {
    const gen = (await getActiveGeneration(deps().pool))!;
    const hits = await os.search(gen.physical_index, {
      size: 10,
      query: {
        bool: {
          must: [{ term: { doc_id: "doc:idx-1" } }],
          filter: [
            { term: { kind: "table_row_group" } },
            { term: { state: "active" } },
          ],
        },
      },
      _source: ["page", "bbox", "table_ref", "block_ids"],
    });
    expect(hits.total).toBeGreaterThan(0);
    const src = hits.hits[0]!._source;
    expect(src["page"]).toBe(2);
    expect(Array.isArray(src["bbox"])).toBe(true);
    expect((src["table_ref"] as Record<string, unknown>)["table_id"]).toBe(
      "tbl:1",
    );
  });
});
