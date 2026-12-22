/**
 * Step 6 检索回归测试（make test-retrieval）：真实 PostgreSQL + OpenSearch。
 * 覆盖验收点：精确编号可命中；语义改写可命中；BM25+向量双路召回；RRF 融合；
 * ACL 前置过滤（越权 token 0 命中）；过期版本不返回；重发版后仅新版本可见；
 * manifest 阻断后候选被终审拒绝；确定性重排编号优先。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  DeterministicMockEmbedder,
  OpenSearchClient,
  blockDocument,
  hybridSearch,
  rerankCandidates,
} from "@kb/retrieval";
import { gateByManifest } from "../src/services/queryService.js";
import { loadEnvFile } from "../src/lib/env.js";
import {
  cleanupDocs,
  makeIndexDeps,
  seedAndPublish,
  seedVersion,
} from "./querySeed.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

let pool: Pool;
let os: OpenSearchClient;
const embedder = new DeterministicMockEmbedder();

const TENANT = "t-retrieval-test";
const DOCS = [
  "doc:rt-travel",
  "doc:rt-hr",
  "doc:rt-expired",
  "doc:rt-repub",
  "doc:rt-blocked",
];

const ALICE = {
  principal_id: "user:alice",
  group_ids: ["group:finance"],
  tenant_id: TENANT,
};
const BOB = {
  principal_id: "user:bob",
  group_ids: ["group:hr"],
  tenant_id: TENANT,
};

beforeAll(async () => {
  if (!hasDeps) return;
  pool = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
  const deps = makeIndexDeps(pool, os);
  await cleanupDocs(deps, TENANT, DOCS);
  // 差旅文档：alice-only（编号 + 语义内容）
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: "doc:rt-travel",
    versionId: "ver:rt-travel-1",
    filename: "差旅报销制度.md",
    acl: [
      { principal_type: "user", principal_id: "user:alice", effect: "allow" },
    ],
    blocks: [
      {
        block_id: "blk:rt-travel-p1",
        type: "paragraph",
        text: "员工出差住宿费用一线城市每晚上限为 600 元，其他城市每晚上限为 450 元。",
        section_path: ["差旅报销制度", "住宿标准"],
        page: 1,
        bbox: [10, 20, 300, 60],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:rt-travel-p2",
        type: "paragraph",
        text: "报销单编号 KB-2026-RT9 需在出差结束后 15 个工作日内提交财务部。",
        section_path: ["差旅报销制度", "报销流程"],
        page: 2,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  // HR 文档：hr 组可见（bob）
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: "doc:rt-hr",
    versionId: "ver:rt-hr-1",
    filename: "入职指引.md",
    acl: [
      { principal_type: "group", principal_id: "group:hr", effect: "allow" },
    ],
    blocks: [
      {
        block_id: "blk:rt-hr-p1",
        type: "paragraph",
        text: "新员工入职材料包括身份证复印件、学历证明与体检报告。",
        section_path: ["入职指引", "材料"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  // 过期文档（effective_to 已过）
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: "doc:rt-expired",
    versionId: "ver:rt-expired-1",
    filename: "旧版办公办法.md",
    acl: [{ principal_type: "tenant", principal_id: TENANT, effect: "allow" }],
    effectiveFrom: "2020-01-01T00:00:00Z",
    effectiveTo: "2024-12-31T00:00:00Z",
    blocks: [
      {
        block_id: "blk:rt-expired-p1",
        type: "paragraph",
        text: "办公用品每人每月限额 200 元。",
        section_path: ["旧版办公办法"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  // 重发版文档：v1 → v2（v1 superseded）
  await seedVersion(deps.pool, {
    tenantId: TENANT,
    docId: "doc:rt-repub",
    versionId: "ver:rt-repub-1",
    filename: "交通补贴办法.md",
    acl: [{ principal_type: "tenant", principal_id: TENANT, effect: "allow" }],
    blocks: [
      {
        block_id: "blk:rt-repub1-p1",
        type: "paragraph",
        text: "交通补贴为每月 300 元，2025 年标准。",
        section_path: ["交通补贴办法"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  const { indexVersion } = await import("@kb/retrieval");
  await indexVersion(deps, {
    tenantId: TENANT,
    docId: "doc:rt-repub",
    versionId: "ver:rt-repub-1",
  });
  await seedVersion(deps.pool, {
    tenantId: TENANT,
    docId: "doc:rt-repub",
    versionId: "ver:rt-repub-2",
    filename: "交通补贴办法.md",
    acl: [{ principal_type: "tenant", principal_id: TENANT, effect: "allow" }],
    supersedes: "ver:rt-repub-1",
    blocks: [
      {
        block_id: "blk:rt-repub2-p1",
        type: "paragraph",
        text: "交通补贴调整为每月 400 元，2026 年新标准。",
        section_path: ["交通补贴办法"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  await indexVersion(deps, {
    tenantId: TENANT,
    docId: "doc:rt-repub",
    versionId: "ver:rt-repub-2",
  });
  // 阻断文档：发布后删除（栅栏竖起）
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: "doc:rt-blocked",
    versionId: "ver:rt-blocked-1",
    filename: "机密薪酬表.md",
    acl: [{ principal_type: "tenant", principal_id: TENANT, effect: "allow" }],
    blocks: [
      {
        block_id: "blk:rt-blocked-p1",
        type: "paragraph",
        text: "高管薪酬标准为每年 200 万元。",
        section_path: ["机密薪酬表"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await blockDocument(client, TENANT, "doc:rt-blocked", "test: deleted");
    await client.query("COMMIT");
  } finally {
    client.release();
  }
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanupDocs(makeIndexDeps(pool, os), TENANT, DOCS);
  await pool.end();
});

d("make test-retrieval：混合检索回归", () => {
  it("精确编号可命中：KB-2026-RT9 路由 exact 且 top1 命中该文档", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "KB-2026-RT9 报销单什么时候提交", principal: ALICE },
    );
    expect(res.route).toBe("exact");
    expect(res.normalized.codes).toContain("KB-2026-RT9");
    const gated = await gateByManifest(pool, TENANT, res.candidates);
    expect(gated.length).toBeGreaterThan(0);
    expect(gated[0]!.docId).toBe("doc:rt-travel");
  });

  it("语义改写可命中：不带编号的口语化问题召回差旅文档", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "出差住酒店一个晚上最多能报多少钱", principal: ALICE },
    );
    const gated = await gateByManifest(pool, TENANT, res.candidates);
    expect(gated.some((c) => c.docId === "doc:rt-travel")).toBe(true);
  });

  it("双路召回均产生候选且 RRF 融合（同一子块可双路命中）", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "住宿费用报销上限标准", principal: ALICE },
    );
    expect(res.strategy).toBe("auto");
    expect(res.recalls.bm25).toBeGreaterThan(0);
    expect(res.recalls.vector).toBeGreaterThan(0);
    expect(res.candidates.length).toBeGreaterThan(0);
    const both = res.candidates.filter(
      (c) => c.bm25Score !== null && c.vectorScore !== null,
    );
    expect(both.length).toBeGreaterThan(0);
  });

  it("keyword 策略只走 BM25：向量召回为 0，候选只有 bm25Score", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      {
        question: "住宿费用报销上限标准",
        principal: ALICE,
        strategy: "keyword",
      },
    );
    expect(res.strategy).toBe("keyword");
    expect(res.recalls.bm25).toBeGreaterThan(0);
    expect(res.recalls.vector).toBe(0);
    expect(res.candidates.length).toBeGreaterThan(0);
    expect(res.candidates.every((c) => c.vectorScore === null)).toBe(true);
  });

  it("semantic 策略只走向量：BM25 召回为 0，候选只有 vectorScore", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      {
        question: "出差住酒店一个晚上最多能报多少钱",
        principal: ALICE,
        strategy: "semantic",
      },
    );
    expect(res.strategy).toBe("semantic");
    expect(res.recalls.bm25).toBe(0);
    expect(res.recalls.vector).toBeGreaterThan(0);
    expect(res.candidates.length).toBeGreaterThan(0);
    expect(res.candidates.every((c) => c.bm25Score === null)).toBe(true);
    const gated = await gateByManifest(pool, TENANT, res.candidates);
    expect(gated.some((c) => c.docId === "doc:rt-travel")).toBe(true);
  });

  it("ACL 前置过滤：bob 的 token 对 alice-only 差旅文档 0 命中，hr 文档可见", async () => {
    const bobRes = await hybridSearch(
      { pool, os, embedder },
      { question: "出差住宿报销上限多少钱", principal: BOB },
    );
    expect(
      bobRes.candidates.filter((c) => c.docId === "doc:rt-travel"),
    ).toHaveLength(0);
    const bobHr = await hybridSearch(
      { pool, os, embedder },
      { question: "入职材料包括什么", principal: BOB },
    );
    const gated = await gateByManifest(pool, TENANT, bobHr.candidates);
    expect(gated.some((c) => c.docId === "doc:rt-hr")).toBe(true);
  });

  it("过期版本不返回：时效过滤把 effective_to 已过的文档挡在召回外", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "办公用品限额多少", principal: ALICE },
    );
    expect(
      res.candidates.filter((c) => c.docId === "doc:rt-expired"),
    ).toHaveLength(0);
  });

  it("重发版后仅新版本可见：v1 superseded，检索只回 v2 内容", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "交通补贴每月多少钱", principal: ALICE },
    );
    const gated = await gateByManifest(pool, TENANT, res.candidates);
    const versions = new Set(
      gated.filter((c) => c.docId === "doc:rt-repub").map((c) => c.versionId),
    );
    expect(versions.has("ver:rt-repub-2")).toBe(true);
    expect(versions.has("ver:rt-repub-1")).toBe(false);
    // 新标准 400 元可检索，旧标准 300 元不再作为当前版本出现
    expect(
      gated.some(
        (c) =>
          c.docId === "doc:rt-repub" &&
          String(c.source["body"] ?? "").includes("400"),
      ),
    ).toBe(true);
  });

  it("manifest 终审：已删除（阻断）文档的候选全部被拒（fail closed）", async () => {
    const res = await hybridSearch(
      { pool, os, embedder },
      { question: "高管薪酬标准多少", principal: ALICE },
    );
    const gated = await gateByManifest(pool, TENANT, res.candidates);
    expect(gated.filter((c) => c.docId === "doc:rt-blocked")).toHaveLength(0);
  });

  it("确定性重排：编号查询下精确编号块排在最前且输出稳定", async () => {
    const run = async () => {
      const res = await hybridSearch(
        { pool, os, embedder },
        { question: "KB-2026-RT9 提交期限", principal: ALICE },
      );
      const gated = await gateByManifest(pool, TENANT, res.candidates);
      const rerank = await rerankCandidates({
        question: res.normalized.normalized,
        terms: res.normalized.terms,
        codes: res.normalized.codes,
        candidates: gated,
      });
      expect(rerank.degraded).toBe(false);
      expect(rerank.ranked[0]!.candidate.docId).toBe("doc:rt-travel");
      return rerank.ranked.map((r) => r.candidate.chunkId);
    };
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toEqual(b); // 同输入同输出（确定性）
  });
});
