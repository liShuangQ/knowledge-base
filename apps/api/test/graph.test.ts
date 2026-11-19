/**
 * Step 13 集成测试（make test-graph）：真实 PG/OS + mock provider（离线确定性）。
 * 验收点（计划 Step 13）：
 * - 抽取确定性 + 重放幂等（edge_hash 主键）；
 * - 实体归一（大小写/规范形式去重）；
 * - 血缘完整：每条边的 (doc,version,block) 都能在 document_ir 解析；
 * - ACL 继承 fail closed：受限文档的边/实体对无权主体整条缺席（marker 零泄露）；
 * - k 跳上限与环防护、结果限量；
 * - Local Search 证据并入查询链路后引用可打开（图不豁免任何门）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();
process.env["EMBEDDING_PROVIDER"] = "mock";
process.env["GENERATION_PROVIDER"] = "mock";
process.env["AGENT_PROVIDER"] = "mock";
process.env["WIKI_COMPILER_MODE"] = "mock";

const dsn = process.env["DATABASE_URL"];
const osNode = process.env["OPENSEARCH_NODE"];
const hasDeps = Boolean(dsn) && Boolean(osNode);
const d = hasDeps ? describe : describe.skip;

import { PgPolicyStore } from "@kb/policy";
import {
  DeterministicGraphExtractor,
  GRAPH_EXTRACTOR_VERSION,
  compileGraphVersion,
  localSearch,
  purgeGraphForDocs,
  graphCandidateAugment,
} from "../src/services/graphService.js";
import { openEvidence, runQuery } from "../src/services/queryService.js";
import { DeterministicMockGenerator } from "../src/services/generationService.js";
import { cleanupDocs, makeIndexDeps, seedAndPublish } from "./querySeed.js";

const TENANT = "t-graph-test";
const MARKER = "GRAPH-CONF-9931";

let pool: Pool;
let os: OpenSearchClient;
let store: PgPolicyStore;

const FIN = {
  principal_type: "group",
  principal_id: "group:finance",
  effect: "allow",
};
const ALL = { principal_type: "tenant", principal_id: TENANT, effect: "allow" };

const DOCS = [
  {
    tenantId: TENANT,
    docId: "doc:graph-a",
    versionId: "ver:graph-a-1",
    filename: "设备规范A.md",
    acl: [FIN],
    blocks: [
      {
        block_id: "blk:graph-a-p1",
        type: "paragraph",
        text: "设备 KB-G100 的保养周期为每年一次。",
        section_path: ["设备规范A"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:graph-a-p2",
        type: "paragraph",
        text: "报警代码 G-2001 表示过热，应停机检查散热。",
        section_path: ["设备规范A", "报警"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: TENANT,
    docId: "doc:graph-b",
    versionId: "ver:graph-b-1",
    filename: "预算办法B.md",
    acl: [FIN],
    blocks: [
      {
        block_id: "blk:graph-b-p1",
        type: "paragraph",
        text: "预算科目 GP-4400 用于会议费，与设备 kb-g100 的维保共用审批流。",
        section_path: ["预算办法B"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: TENANT,
    docId: "doc:graph-secret",
    versionId: "ver:graph-secret-1",
    filename: "保密目录D.md",
    acl: [FIN],
    blocks: [
      {
        block_id: "blk:graph-secret-p1",
        type: "paragraph",
        text: `机密编号 Z-9001 ${MARKER} 仅限财务负责人查阅。`,
        section_path: ["保密目录D"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: TENANT,
    docId: "doc:graph-public",
    versionId: "ver:graph-public-1",
    filename: "公开指引C.md",
    acl: [ALL],
    blocks: [
      {
        block_id: "blk:graph-public-p1",
        type: "paragraph",
        text: "会议筹备编号 KB-M300 的流程见公开指引。",
        section_path: ["公开指引C"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
];

const DOC_IDS = DOCS.map((x) => x.docId);

const pFin = {
  tenant_id: TENANT,
  principal_id: "user:graph-fin",
  group_ids: ["group:finance"],
  roles: [],
  classification_clearance: "internal",
  authz_generation: 1,
};
const pHr = {
  tenant_id: TENANT,
  principal_id: "user:graph-hr",
  group_ids: ["group:hr"],
  roles: [],
  classification_clearance: "internal",
  authz_generation: 1,
};

beforeAll(async () => {
  if (!hasDeps) return;
  const { migrateWithLock } = await import("./helpers.js");
  await migrateWithLock();
  pool = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(osNode!);
  store = new PgPolicyStore(pool);
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(deps, TENANT, DOC_IDS);
  await purgeGraphForDocs(pool, TENANT, DOC_IDS);
  for (const doc of DOCS) {
    await seedAndPublish(deps, doc);
  }
  const extractor = new DeterministicGraphExtractor();
  for (const doc of DOCS) {
    await compileGraphVersion({ pool, store }, extractor, {
      tenantId: doc.tenantId,
      docId: doc.docId,
      versionId: doc.versionId,
    });
  }
}, 120_000);

afterAll(async () => {
  if (!hasDeps) return;
  const deps = makeIndexDeps(pool, os);
  await purgeGraphForDocs(pool, TENANT, DOC_IDS);
  await cleanupDocs(deps, TENANT, DOC_IDS);
  await pool.end();
});

d("make test-graph：GraphRAG 图层", () => {
  it("抽取确定性与重放幂等：二次编译不产生重复边", async () => {
    const before = await pool.query(
      `SELECT count(*) AS n FROM graph_edge WHERE tenant_id = $1`,
      [TENANT],
    );
    const extractor = new DeterministicGraphExtractor();
    await compileGraphVersion({ pool, store }, extractor, {
      tenantId: TENANT,
      docId: "doc:graph-a",
      versionId: "ver:graph-a-1",
    });
    const after = await pool.query(
      `SELECT count(*) AS n FROM graph_edge WHERE tenant_id = $1`,
      [TENANT],
    );
    expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n));
    expect(extractor.name).toBe(GRAPH_EXTRACTOR_VERSION);
  });

  it("实体归一：kb-g100（小写）与 KB-G100 归并为同一实体", async () => {
    const { rows } = await pool.query<{
      entity_id: string;
      canonical_name: string;
    }>(
      `SELECT entity_id, canonical_name FROM graph_entity
       WHERE tenant_id = $1 AND canonical_name = 'KB-G100'`,
      [TENANT],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entity_id).toBe("ent:KB-G100");
    // 文档 B 的小写 kb-g100 只贡献边，不产生第二个实体
    const dup = await pool.query(
      `SELECT count(*) AS n FROM graph_entity WHERE tenant_id = $1 AND canonical_name ILIKE 'kb%g100'`,
      [TENANT],
    );
    expect(Number(dup.rows[0]!.n)).toBe(1);
  });

  it("血缘完整：每条边的 (doc,version,block) 均可在 document_ir 解析", async () => {
    const { rows } = await pool.query<{
      doc_id: string;
      version_id: string;
      block_id: string;
    }>(
      `SELECT e.doc_id, e.version_id, e.block_id FROM graph_edge e
       WHERE e.tenant_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM document_ir d, jsonb_array_elements(d.ir->'blocks') b
           WHERE d.tenant_id = e.tenant_id AND d.doc_id = e.doc_id
             AND d.version_id = e.version_id AND b->>'block_id' = e.block_id)`,
      [TENANT],
    );
    expect(rows).toEqual([]);
  });

  it("ACL 继承 fail closed：无权主体的边/实体整条缺席且 marker 零泄露", async () => {
    const fin = await localSearch(
      { pool, store, os },
      pFin,
      "机密编号 Z-9001 关联什么",
      {},
    );
    expect(fin.edges.length).toBeGreaterThan(0);
    expect(JSON.stringify(fin.edges)).toContain("Z-9001");
    const hr = await localSearch(
      { pool, store, os },
      pHr,
      "机密编号 Z-9001 关联什么",
      {},
    );
    expect(hr.edges).toEqual([]);
    expect(hr.candidates).toEqual([]);
    const dump = JSON.stringify(hr);
    expect(dump).not.toContain(MARKER);
    expect(dump).not.toContain("Z-9001"); // 实体身份不单独投影
    // hr 对公开文档的编号仍可见（不是一刀切禁图）
    const pub = await localSearch(
      { pool, store, os },
      pHr,
      "编号 KB-M300 出现在哪",
      {},
    );
    expect(pub.edges.length).toBeGreaterThan(0);
    expect(JSON.stringify(pub.edges)).toContain("KB-M300");
  });

  it("k 跳上限与环防护：hops ≤ 2、边 ≤ 24、visited 有界", async () => {
    const r = await localSearch(
      { pool, store, os },
      pFin,
      "KB-G100 与 GP-4400 的关联",
      {},
    );
    expect(r.hops).toBeLessThanOrEqual(2);
    expect(r.edges.length).toBeLessThanOrEqual(24);
    // KB-G100（设备A）→ 设备A 文档实体 → G-2001（2 跳可达）
    expect(JSON.stringify(r.edges)).toContain("G-2001");
  });

  it("图候选并入查询链路：答案引用可打开且不豁免任何门（mock 生成器）", async () => {
    const resp = await runQuery(
      {
        pool,
        search: { pool, os, embedder: makeIndexDeps(pool, os).embedder },
        store,
        generator: new DeterministicMockGenerator(),
        augmentCandidates: graphCandidateAugment({ pool, store, os }),
      },
      pFin,
      { question: "报警代码 G-2001 表示什么、如何处置" },
    );
    expect(resp.mode).not.toBe("refusal");
    expect(resp.evidence.length).toBeGreaterThan(0);
    const packIds = new Set(resp.evidence.map((e) => e.evidence_id));
    expect(
      resp.claims.every((c) => c.evidence_ids.every((id) => packIds.has(id))),
    ).toBe(true);
    for (const ev of resp.evidence) {
      const opened = await openEvidence(
        {
          pool,
          search: { pool, os, embedder: makeIndexDeps(pool, os).embedder },
          store,
          generator: new DeterministicMockGenerator(),
        },
        pFin,
        ev.evidence_id,
      );
      expect(opened.version_current || opened.version_fallback).toBe(true);
    }
    // 无权主体走同一链路：图增强也不能带入受限内容
    const hrResp = await runQuery(
      {
        pool,
        search: { pool, os, embedder: makeIndexDeps(pool, os).embedder },
        store,
        generator: new DeterministicMockGenerator(),
        augmentCandidates: graphCandidateAugment({ pool, store, os }),
      },
      pHr,
      { question: "机密编号 Z-9001 泄露测试" },
    );
    const dump = JSON.stringify(hrResp);
    expect(dump).not.toContain(MARKER);
    expect(hrResp.evidence.every((e) => e.doc_id !== "doc:graph-secret")).toBe(
      true,
    );
  });
});
