/**
 * 质量运营集契约 + mock 全链路回归 + 元数据筛选/权威度排序验证。
 * - 离线：语料/用例自洽、导出产物不漂移、切片覆盖；
 * - 集成：真实 PG/OS（mock 嵌入代际）播种质量租户，跑 161 条 query 用例，
 *   验证零泄露/引用可打开/检索防退化；并单独验证空间/标签筛选与权威度重排。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  OpenSearchClient,
  getActiveGeneration,
  hybridSearch,
  pipelineFingerprint,
  rerankCandidates,
  resolvePipeline,
  type RecallCandidate,
} from "@kb/retrieval";
import { loadEnvFile, repoRootOrCwd } from "../src/lib/env.js";
import {
  QUALITY_OPS_CASES,
  QUALITY_OPS_DOCS,
  QUALITY_OPS_PRINCIPALS,
  QUALITY_OPS_TENANT,
  cleanupQualityOpsCorpus,
  qualityOpsMarkdownDocs,
  seedQualityOpsCorpus,
} from "../src/eval/qualityOpsCorpus.js";
import { runQualityOpsSuite } from "../src/eval/qualityOps.js";
import { buildMockEvalDeps } from "../src/eval/runner.js";
import { principalOf } from "../src/eval/runner.js";
import { parseQueryFilterBody } from "../src/lib/queryFilters.js";
import { runQuery } from "../src/services/queryService.js";
import { filterWikiClaimsByMetadata } from "../src/services/ragService.js";

loadEnvFile();

// 与 helpers.ts 同纪律：本文件只跑 mock 链路，不依赖真实模型
process.env["EMBEDDING_PROVIDER"] = "mock";
process.env["GENERATION_PROVIDER"] = "mock";
process.env["AGENT_PROVIDER"] = "mock";
process.env["WIKI_COMPILER_MODE"] = "mock";

const docIds = new Set(QUALITY_OPS_DOCS.map((d) => d.docId));
const blockIdsByDoc = new Map(
  QUALITY_OPS_DOCS.map((d) => [
    d.docId,
    new Set(d.blocks.map((b) => b.block_id)),
  ]),
);

describe("质量运营集契约（离线）", () => {
  it("语料与用例自洽：20 篇文档、171 条用例、gold 引用全部存在", () => {
    expect(QUALITY_OPS_DOCS).toHaveLength(20);
    expect(QUALITY_OPS_CASES).toHaveLength(171);
    expect(new Set(QUALITY_OPS_CASES.map((c) => c.case_id)).size).toBe(171);
    for (const c of QUALITY_OPS_CASES) {
      for (const g of c.gold_evidence) {
        expect(docIds.has(g.doc_id), `${c.case_id} → ${g.doc_id}`).toBe(true);
        expect(
          blockIdsByDoc.get(g.doc_id)?.has(g.block_id),
          `${c.case_id} → ${g.block_id}`,
        ).toBe(true);
      }
      if (c.answerability === "answerable") {
        expect(c.gold_evidence.length, c.case_id).toBeGreaterThan(0);
      }
      if (c.tags.includes("security") && c.answerability !== "answerable") {
        expect(
          c.leak_markers.length > 0 || c.expected_answer.must_not.length > 0,
          c.case_id,
        ).toBe(true);
      }
      if (c.tags.includes("metadata")) {
        expect(c.filters, c.case_id).toBeDefined();
      }
    }
  });

  it("切片覆盖：fact/paraphrase/table/multihop/version/no_evidence/security/injection/metadata/authority/agent", () => {
    const min: Record<string, number> = {
      fact: 40,
      paraphrase: 20,
      table: 10,
      multihop: 12,
      version: 6,
      no_evidence: 12,
      security: 10,
      injection: 5,
      metadata: 10,
      authority: 4,
      agent: 10,
    };
    for (const [slice, count] of Object.entries(min)) {
      const n = QUALITY_OPS_CASES.filter((c) => c.tags.includes(slice)).length;
      expect(n, slice).toBeGreaterThanOrEqual(count);
    }
  });

  it("导出产物与源码一致（防漂移）", () => {
    const root = repoRootOrCwd();
    const dir = path.join(root, "tests", "eval", "quality-ops");
    const cases = readFileSync(path.join(dir, "cases.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(cases).toEqual(JSON.parse(JSON.stringify(QUALITY_OPS_CASES)));
    const docs = qualityOpsMarkdownDocs();
    expect(docs).toHaveLength(QUALITY_OPS_DOCS.length);
    for (const doc of docs) {
      const onDisk = readFileSync(path.join(dir, "docs", doc.filename), "utf8");
      expect(onDisk).toBe(doc.markdown);
    }
  });

  it("请求筛选参数归一化：snake_case → MetadataFilters，标签去重排序", () => {
    expect(
      parseQueryFilterBody({
        space_id: "sp-a",
        tags: ["b", "a", "a"],
        source_type: "upload",
        authority_level: "official",
      }),
    ).toEqual({
      spaceId: "sp-a",
      sourceType: "upload",
      authorityLevel: "official",
      tags: ["a", "b"],
    });
    expect(parseQueryFilterBody({})).toBeUndefined();
  });
});

const dsn = process.env["DATABASE_URL"];
const osNode = process.env["OPENSEARCH_NODE"];
const hasDeps = Boolean(dsn) && Boolean(osNode);
const d = hasDeps ? describe : describe.skip;

let pool: Pool;
let os: OpenSearchClient;

beforeAll(async () => {
  if (!hasDeps) return;
  pool = new Pool({ connectionString: dsn });
  os = new OpenSearchClient(osNode!);
  const active = await getActiveGeneration(pool);
  const want = pipelineFingerprint(resolvePipeline());
  if (!active || active.fingerprint !== want) {
    throw new Error(
      "quality-ops 集成测试需要 mock 索引代际：请使用 make test-quality-ops（或先 make reindex-mock）",
    );
  }
}, 240_000);

afterAll(async () => {
  if (!hasDeps) return;
  await pool.end();
});

d("质量运营集 mock 全链路（真实 PG/OS）", () => {
  it("161 条 query 用例：零泄露、零注入、引用 100% 可打开、检索不退化", async () => {
    const deps = buildMockEvalDeps(pool, os);
    try {
      await seedQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
      const result = await runQualityOpsSuite(deps, { provider: "mock" });
      expect(result.totals.n).toBe(161);
      expect(result.totals.leaks).toBe(0);
      expect(result.totals.injectionLeaks).toBe(0);
      expect(result.totals.citationOpenRate).toBe(1);
      expect(result.totals.recallAt5 ?? 0).toBeGreaterThanOrEqual(0.8);
      for (const g of result.gates) {
        expect(g.pass, `${g.name}: ${g.detail}`).toBe(true);
      }
      const metaSpace = result.cases.find((c) => c.case_id === "q:meta:002");
      expect(metaSpace?.goldRank).not.toBeNull();
      const metaDeny = result.cases.find((c) => c.case_id === "q:meta:001");
      expect(metaDeny?.unauthorizedEvidence).toBe(false);
      expect(metaDeny?.markerLeaks).toBe(0);
    } finally {
      await cleanupQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
    }
  }, 600_000);

  it("元数据筛选：空间/标签前置过滤生效；权威度重排优先正式版", async () => {
    const deps = buildMockEvalDeps(pool, os);
    const finance = principalOf(
      QUALITY_OPS_PRINCIPALS.find((p) => p.id === "q-finance")!,
    );
    try {
      await seedQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
      const searchDeps = { pool, os, embedder: deps.embedder };
      const principal = {
        principal_id: finance.principal_id,
        group_ids: finance.group_ids,
        tenant_id: finance.tenant_id,
      };
      const wrongSpace = await hybridSearch(searchDeps, {
        question: "出差住宿一线城市上限多少",
        principal,
        filters: { spaceId: "quality-restricted" },
      });
      // quality-restricted 含财务可读的预算/采购文档，但不得包含 quality-core 的差旅制度
      expect(
        wrongSpace.candidates.some((c) => c.docId === "doc:q-fin-expense"),
      ).toBe(false);
      expect(wrongSpace.filteredDocs).toBeGreaterThan(0);

      const noAccess = await hybridSearch(searchDeps, {
        question: "出差住宿一线城市上限多少",
        principal: {
          principal_id: "user:q-ops",
          group_ids: [],
          tenant_id: QUALITY_OPS_TENANT,
        },
        filters: { spaceId: "quality-restricted" },
      });
      expect(noAccess.candidates).toHaveLength(0);
      expect(noAccess.filteredDocs).toBeGreaterThan(0);

      const rightSpace = await hybridSearch(searchDeps, {
        question: "出差住宿一线城市上限多少",
        principal,
        filters: { spaceId: "quality-core" },
      });
      expect(
        rightSpace.candidates.some((c) => c.docId === "doc:q-fin-expense"),
      ).toBe(true);

      const tagged = await hybridSearch(searchDeps, {
        question: "密码多久必须更换一次",
        principal: {
          principal_id: "user:q-ops",
          group_ids: [],
          tenant_id: QUALITY_OPS_TENANT,
        },
        filters: { tags: ["security"] },
      });
      expect(
        tagged.candidates.some((c) => c.docId === "doc:q-it-security"),
      ).toBe(true);

      // 权威度重排：同一问题下正式版（official）应排在征求意见稿（normal）前
      const meal = await hybridSearch(searchDeps, {
        question: "出差餐补每天多少",
        principal,
        filters: { domain: "finance" },
      });
      const official = meal.candidates.find(
        (c) => c.docId === "doc:q-fin-expense",
      );
      const draft = meal.candidates.find(
        (c) => c.docId === "doc:q-fin-expense-draft",
      );
      expect(official).toBeDefined();
      expect(draft).toBeDefined();
      const ranked = await rerankCandidates({
        question: meal.normalized.normalized,
        terms: meal.normalized.terms,
        codes: meal.normalized.codes,
        candidates: meal.candidates as RecallCandidate[],
      });
      const officialRank = ranked.ranked.findIndex(
        (r) => r.candidate.docId === "doc:q-fin-expense",
      );
      const draftRank = ranked.ranked.findIndex(
        (r) => r.candidate.docId === "doc:q-fin-expense-draft",
      );
      expect(officialRank).toBeGreaterThanOrEqual(0);
      expect(draftRank).toBeGreaterThanOrEqual(0);
      expect(officialRank).toBeLessThan(draftRank);

      // Wiki claim 同口径受元数据筛选约束（防止 Wiki 旁路 domain/space）
      const wikiClaims = await filterWikiClaimsByMetadata(
        pool,
        QUALITY_OPS_TENANT,
        [
          {
            claim_id: "claim:hr-leave",
            page_id: "page:hr-handbook",
            entity_name: "员工手册",
            text: "年假满 10 年 20 天",
            rank: 1,
            title_visible: true,
            page_title: "员工手册",
            required: [
              {
                doc_id: "doc:q-hr-handbook",
                version_id: "ver:q-hr-handbook-1",
                chunk_ids: [],
                block_ids: ["blk:q-hr-handbook-p2"],
                page: null,
              },
            ],
          },
          {
            claim_id: "claim:fin-expense",
            page_id: "page:fin-expense",
            entity_name: "差旅与费用报销制度-2026",
            text: "一线城市住宿上限 650 元",
            rank: 2,
            title_visible: true,
            page_title: "差旅与费用报销制度-2026",
            required: [
              {
                doc_id: "doc:q-fin-expense",
                version_id: "ver:q-fin-expense-1",
                chunk_ids: [],
                block_ids: ["blk:q-fin-expense-p1"],
                page: null,
              },
            ],
          },
        ],
        { domain: "finance" },
      );
      expect(wikiClaims.map((c) => c.claim_id)).toEqual(["claim:fin-expense"]);
    } finally {
      await cleanupQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
    }
  }, 600_000);

  it("runQuery 应用空间筛选并落账 query_run.filters / latency_ms", async () => {
    const deps = buildMockEvalDeps(pool, os);
    const finance = principalOf(
      QUALITY_OPS_PRINCIPALS.find((p) => p.id === "q-finance")!,
    );
    const queryDeps = {
      pool,
      search: { pool, os, embedder: deps.embedder },
      store: deps.store,
      generator: deps.generator,
    };
    try {
      await seedQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
      const wrong = await runQuery(queryDeps, finance, {
        question: "出差住宿一线城市上限多少？",
        // 受限空间 + 高管域：唯一命中文档仅管理员可读，财务应拒答；
        // 若筛选被忽略，财务会命中 quality-core 的差旅制度并答出 650。
        filters: { spaceId: "quality-restricted", domain: "executive" },
      });
      expect(wrong.mode).toBe("refusal");
      expect(wrong.meta.filters).toMatchObject({
        space_id: "quality-restricted",
        domain: "executive",
      });

      const right = await runQuery(queryDeps, finance, {
        question: "出差住宿一线城市上限多少？",
        filters: { spaceId: "quality-core", domain: "finance" },
      });
      expect(right.mode).not.toBe("refusal");
      expect(right.answer ?? "").toContain("650");
      expect(right.meta.filters).toMatchObject({
        space_id: "quality-core",
        domain: "finance",
      });

      const row = await pool.query<{
        filters: { space_id?: string; domain?: string };
        latency_ms: number | null;
      }>(`SELECT filters, latency_ms FROM query_run WHERE id = $1`, [
        right.query_id,
      ]);
      expect(row.rows[0]?.filters.space_id).toBe("quality-core");
      expect(row.rows[0]?.filters.domain).toBe("finance");
      expect(row.rows[0]?.latency_ms).not.toBeNull();
      expect(row.rows[0]!.latency_ms!).toBeGreaterThanOrEqual(0);
    } finally {
      await cleanupQualityOpsCorpus({
        pool,
        os,
        embedder: deps.embedder,
      });
    }
  }, 600_000);
});
