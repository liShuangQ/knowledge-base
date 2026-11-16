/**
 * Step 5 可见性集成测试（make test-visibility）：真实 PostgreSQL + OpenSearch。
 * 覆盖验收点：删除/撤权后旧内容无法被激活；阻断栅栏与 tombstone 物理清理；
 * 撤版回退 fallback；ACL 收紧重算 token（清空 allow → 全部退出查询索引）；
 * 迟到任务（旧 fencing token）不得复活旧版本；对账闭环。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  AclMissingError,
  DeterministicMockEmbedder,
  ManifestBlockedError,
  OpenSearchClient,
  OpenSearchError,
  applyTombstone,
  blockDocument,
  getActiveGeneration,
  indexVersion,
  reindexDocAcl,
  StaleFencingTokenError,
  assertActivatable,
  getManifest,
} from "@kb/retrieval";
import {
  deleteDocument,
  retireVersion,
  GovernanceIndexError,
} from "../src/services/indexService.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

let client: Pool;
let os: OpenSearchClient;
const embedder = new DeterministicMockEmbedder();
const poolLike = () => client;
const deps = () => ({
  pool: poolLike(),
  os,
  embedder,
});

const TENANT = "t-visibility-test";
const ALLOW = [
  { principal_type: "user", principal_id: "alice", effect: "allow" },
  { principal_type: "group", principal_id: "finance", effect: "allow" },
];

async function seedVersion(input: {
  docId: string;
  versionId: string;
  acl?: { principal_type: string; principal_id: string; effect: string }[];
  marker?: string;
}) {
  const marker = input.marker ?? input.versionId;
  await client.query(
    `INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [TENANT],
  );
  await client.query(
    `INSERT INTO source_document (tenant_id, doc_id, authority_level, domain)
     VALUES ($1, $2, 'normal', 'finance')
     ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
    [TENANT, input.docId],
  );
  await client.query(
    `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
        storage_key, status, original_filename, size_bytes, parser_name,
        parser_version, ir_hash)
     VALUES ($1,$2,$3,$4,$5,'quality_checked',$6,10,'test','1.0.0','sha256:x')
     ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
    [
      TENANT,
      input.docId,
      input.versionId,
      `sha256:${input.versionId}`,
      `test/${input.versionId}`,
      `${input.docId}.md`,
    ],
  );
  const ir = {
    ir_version: 1,
    doc_id: input.docId,
    version_id: input.versionId,
    parser: { name: "test", version: "1.0.0" },
    content_hash: `sha256:${input.versionId}`,
    language: "zh",
    blocks: [
      {
        block_id: "blk:md-p-0001",
        type: "paragraph",
        text: `机密财务数据 ${marker} 不得外传`,
        section_path: ["财务"],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:md-table-0001",
        type: "table",
        text: "项目 | 金额",
        table_ref: { table_id: "tbl:1", row: 0, columns: ["项目", "金额"] },
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:md-tr-0002",
        type: "table_row",
        text: `预算 ${marker} | 1000`,
        table_ref: { table_id: "tbl:1", row: 1, columns: ["项目", "金额"] },
        confidence: 1,
        provenance: "extracted",
      },
    ],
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
  for (const e of input.acl ?? ALLOW) {
    await client.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
      [TENANT, input.docId, e.principal_type, e.principal_id, e.effect],
    );
  }
}

async function activeChunkCount(docId: string): Promise<number> {
  const gen = await getActiveGeneration(deps().pool);
  if (!gen) return 0;
  return os.count(gen.physical_index, {
    bool: {
      filter: [
        { term: { tenant_id: TENANT } },
        { term: { doc_id: docId } },
        { term: { state: "active" } },
      ],
    },
  });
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
  await client.query(`DELETE FROM source_acl WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM source_version WHERE tenant_id = $1`, [
    TENANT,
  ]);
  await client.query(`DELETE FROM source_document WHERE tenant_id = $1`, [
    TENANT,
  ]);
  // 同步清 OS 物理文档（所有代际索引），保持对账干净
  await os
    .deleteByQuery("kb-chunks-*", { term: { tenant_id: TENANT } })
    .catch(() => undefined);
}

beforeAll(async () => {
  if (!hasDeps) return;
  client = new Pool({ connectionString: dsn });

  os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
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
  await cleanupTenant(); // 清理历史失败运行残留（重跑安全）
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanupTenant();
  await client.end();
});

d("make test-visibility：删除/撤权栅栏与可见性", () => {
  it("删除文档：栅栏同步竖起 → tombstone 物理清理 → 迟到索引任务被拒（不复活）", async () => {
    await seedVersion({ docId: "doc:del-1", versionId: "ver:del-1" });
    await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:del-1",
      versionId: "ver:del-1",
    });
    expect(await activeChunkCount("doc:del-1")).toBeGreaterThan(0);

    const result = await deleteDocument(deps(), {
      tenantId: TENANT,
      docId: "doc:del-1",
      reason: "合规下线",
      actor: "admin",
    });
    expect(result.fencingToken).toBeGreaterThan(0);

    // 栅栏立即生效：manifest blocked；迟到 indexVersion 被拒
    const m = await getManifest(poolLike(), TENANT, "doc:del-1");
    expect(m!.blocked).toBe(true);
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:del-1",
        versionId: "ver:del-1",
      }),
    ).rejects.toBeInstanceOf(ManifestBlockedError);
    // 版本已终态
    const st = await client.query(
      `SELECT status FROM source_version WHERE doc_id='doc:del-1'`,
    );
    expect(st.rows[0]!.status).toBe("tombstoned");

    // 物理清理：tombstone 应用后 OS 无残留（幂等重放安全）
    await applyTombstone(deps(), result.tombstoneId);
    await applyTombstone(deps(), result.tombstoneId);
    expect(await activeChunkCount("doc:del-1")).toBe(0);
    const anyDoc = await client.query(
      `SELECT COUNT(*) AS n FROM raw_chunk WHERE tenant_id=$1 AND doc_id='doc:del-1' AND state='active'`,
      [TENANT],
    );
    expect(Number(anyDoc.rows[0]!.n)).toBe(0);
  });

  it("过期 fencing token 的动作被拒（assertActivatable 终审）", async () => {
    await seedVersion({ docId: "doc:fence-1", versionId: "ver:fence-1" });
    await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:fence-1",
      versionId: "ver:fence-1",
    });
    const m = await getManifest(poolLike(), TENANT, "doc:fence-1");
    // 模拟删除并发提升 token 后，持旧 token 的迟到任务（用最新读数裁决）
    await client.query(
      `UPDATE query_visibility_manifest SET fencing_token = fencing_token + 1
       WHERE tenant_id=$1 AND doc_id='doc:fence-1'`,
      [TENANT],
    );
    const fresh = await getManifest(poolLike(), TENANT, "doc:fence-1");
    expect(() =>
      assertActivatable(fresh, { fencingToken: m!.fencing_token }),
    ).toThrow(StaleFencingTokenError);
  });

  it("撤版（无 fallback）：manifest 阻断 + 该版本 chunk 退休 + 再索引被拒", async () => {
    await seedVersion({ docId: "doc:ret-1", versionId: "ver:ret-1" });
    await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:ret-1",
      versionId: "ver:ret-1",
    });
    const result = await retireVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:ret-1",
      versionId: "ver:ret-1",
      reason: "内容有误撤回",
      actor: "admin",
    });
    expect(result.mode).toBe("blocked");
    const m = await getManifest(poolLike(), TENANT, "doc:ret-1");
    expect(m!.blocked).toBe(true);
    expect(m!.current_version_id).toBeNull();
    // tombstone 已落，应用后物理清理
    const tb = await client.query(
      `SELECT id FROM index_tombstone WHERE tenant_id=$1 AND doc_id='doc:ret-1'
       AND version_id='ver:ret-1' AND applied_at IS NULL ORDER BY id DESC LIMIT 1`,
      [TENANT],
    );
    expect(tb.rows[0]).toBeDefined();
    await applyTombstone(deps(), Number(tb.rows[0]!.id));
    expect(await activeChunkCount("doc:ret-1")).toBe(0);
    // 旧内容无法被激活
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:ret-1",
        versionId: "ver:ret-1",
      }),
    ).rejects.toBeInstanceOf(ManifestBlockedError);
    // 非当前版本不能撤版
    await expect(
      retireVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:ret-1",
        versionId: "ver:ret-1",
        reason: "x",
        actor: "admin",
      }),
    ).rejects.toBeInstanceOf(GovernanceIndexError);
  });

  it("撤版（有 fallback）：current 回退旧版本，旧版本恢复可见", async () => {
    // 构造过渡期状态：v2 已切换 manifest（current=v2/fallback=v1）但未完成激活
    await seedVersion({ docId: "doc:ret-2", versionId: "ver:r2v1" });
    await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:ret-2",
      versionId: "ver:r2v1",
    });
    await seedVersion({ docId: "doc:ret-2", versionId: "ver:r2v2" });
    let sabotaged = true;
    const flakyOs = Object.create(os) as OpenSearchClient;
    flakyOs.updateByQuery = async function (
      index: string,
      query: Record<string, unknown>,
      script: Record<string, unknown>,
    ) {
      if (sabotaged && JSON.stringify(query).includes("staged")) {
        sabotaged = false;
        throw new OpenSearchError("制造过渡期", 503);
      }
      return os.updateByQuery(index, query, script);
    };
    await expect(
      indexVersion(
        { ...deps(), os: flakyOs },
        {
          tenantId: TENANT,
          docId: "doc:ret-2",
          versionId: "ver:r2v2",
        },
      ),
    ).rejects.toThrow(/过渡期/);
    const mid = await getManifest(poolLike(), TENANT, "doc:ret-2");
    expect(mid!.current_version_id).toBe("ver:r2v2");
    expect(mid!.fallback_version_id).toBe("ver:r2v1");

    // 撤版 v2 → current 回退 v1
    const result = await retireVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:ret-2",
      versionId: "ver:r2v2",
      reason: "新版有误回退",
      actor: "admin",
    });
    expect(result.mode).toBe("fallback");
    const after = await getManifest(poolLike(), TENANT, "doc:ret-2");
    expect(after!.current_version_id).toBe("ver:r2v1");
    expect(after!.blocked).toBe(false);
    expect(await activeChunkCount("doc:ret-2")).toBeGreaterThan(0); // v1 仍可查
  });

  it("ACL 收紧：token 重算；清空 allow → chunk 全部退出查询索引；补回后可恢复", async () => {
    await seedVersion({ docId: "doc:acl-1", versionId: "ver:acl-1" });
    await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:acl-1",
      versionId: "ver:acl-1",
    });
    // 收紧到仅 bob
    await client.query(
      `DELETE FROM source_acl WHERE tenant_id=$1 AND doc_id='doc:acl-1'`,
      [TENANT],
    );
    await client.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,'doc:acl-1','user','bob','allow')`,
      [TENANT],
    );
    const r1 = await reindexDocAcl(deps(), {
      tenantId: TENANT,
      docId: "doc:acl-1",
    });
    expect(r1.emptied).toBe(false);
    const gen = (await getActiveGeneration(deps().pool))!;
    const bobHit = await os.search(gen.physical_index, {
      size: 3,
      query: {
        bool: {
          filter: [
            { term: { tenant_id: TENANT } },
            { term: { doc_id: "doc:acl-1" } },
            { terms: { acl_tokens: ["user:bob"] } },
          ],
        },
      },
      _source: ["acl_tokens"],
    });
    expect(bobHit.total).toBeGreaterThan(0);
    expect(bobHit.hits[0]!._source["acl_tokens"]).toEqual(["user:bob"]);

    // 彻底清空 allow → 全部退出查询索引
    await client.query(
      `DELETE FROM source_acl WHERE tenant_id=$1 AND doc_id='doc:acl-1'`,
      [TENANT],
    );
    const r2 = await reindexDocAcl(deps(), {
      tenantId: TENANT,
      docId: "doc:acl-1",
    });
    expect(r2.emptied).toBe(true);
    expect(await activeChunkCount("doc:acl-1")).toBe(0);

    // 补回 allow + 重索引 → 恢复可见
    await client.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1,'doc:acl-1','user','alice','allow')`,
      [TENANT],
    );
    const indexAgain = await indexVersion(deps(), {
      tenantId: TENANT,
      docId: "doc:acl-1",
      versionId: "ver:acl-1",
    });
    expect(indexAgain.chunks).toBeGreaterThan(0);
    expect(await activeChunkCount("doc:acl-1")).toBeGreaterThan(0);
  });

  it("blockDocument 幂等语义：无 manifest 文档也可落 tombstone（物理清理幂等）", async () => {
    await seedVersion({ docId: "doc:nb-1", versionId: "ver:nb-1", acl: [] });
    // 无 ACL → 未索引 → 无 manifest；直接删除路径
    const c = await client.connect();
    try {
      await c.query("BEGIN");
      const r = await blockDocument(
        c,
        TENANT,
        "doc:nb-1",
        "delete before index",
      );
      await c.query("COMMIT");
      expect(r.hadManifest).toBe(false);
      const tb = await client.query(
        `SELECT id FROM index_tombstone WHERE tenant_id=$1 AND doc_id='doc:nb-1'
         AND applied_at IS NULL ORDER BY id DESC LIMIT 1`,
        [TENANT],
      );
      await applyTombstone(deps(), Number(tb.rows[0]!.id));
      expect(await activeChunkCount("doc:nb-1")).toBe(0);
    } finally {
      c.release();
    }
    // 无 ACL 版本不可索引（fail closed）
    await expect(
      indexVersion(deps(), {
        tenantId: TENANT,
        docId: "doc:nb-1",
        versionId: "ver:nb-1",
      }),
    ).rejects.toBeInstanceOf(AclMissingError);
  });
});
