/**
 * Step 6 引用与证据测试（make test-citation）：真实 Keycloak + PG + OS，
 * 经 /query API 端到端验证：
 * - 答案只含通过确定性校验的 claims（evidence_id 在包内 + 数值/编号被证据覆盖）
 * - 每个引用 ID 可打开（GET /query/evidence/:id）且版本正确（= manifest current）
 * - 引用定位回到原文版本、页码、bbox
 * - 无证据拒答；伪造 evidence_id/数值不一致的 claim 被删并进入 gaps
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
import type {
  GenerationDraft,
  GenerationInput,
  GenerationProvider,
} from "../src/services/generationService.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && kc;
const d = hasDeps ? describe : describe.skip;

let app: FastifyInstance;
let pool: Pool;
const os = () => new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
let aliceToken: string;

/** 可编排生成器：按脚本返回草稿（测确定性校验路径，不依赖真实模型） */
class ScriptedGenerator implements GenerationProvider {
  readonly model = "scripted-test";
  constructor(
    private readonly draft: (input: GenerationInput) => GenerationDraft,
  ) {}
  async generate(input: GenerationInput): Promise<GenerationDraft> {
    return this.draft(input);
  }
}

const TENANT = "tenant:a";
const DOC = "doc:cite-travel-6";
const VERSION = "ver:cite-travel-6-1";
const SECRET = "一线城市每晚上限为 600 元";

async function seed() {
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  const deps = makeIndexDeps(pool, os());
  await cleanupDocs(deps, TENANT, [DOC]);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC,
    versionId: VERSION,
    filename: "差旅报销制度引用测试.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:cite-p1",
        type: "paragraph",
        text: `员工出差住宿费用${SECRET}，其他城市每晚上限为 450 元。`,
        section_path: ["差旅报销制度", "住宿标准"],
        page: 3,
        bbox: [12, 34, 280, 88],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:cite-p2",
        type: "paragraph",
        text: "报销单编号 KB-2026-CITE6 需在出差结束后 15 个工作日内提交财务部。",
        section_path: ["差旅报销制度", "报销流程"],
        page: 4,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  return { cleanup: () => cleanupDocs(deps, TENANT, [DOC]) };
}

let cleanup: () => Promise<void>;

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  aliceToken = await fetchToken("alice");
  const seeded = await seed();
  cleanup = seeded.cleanup;
  // 种子自检：发布必须真实落 OS（失败立即可见，而不是表现为检索断言失败）
  const cnt = await os().count("kb-chunks-*", {
    bool: { filter: [{ term: { doc_id: DOC } }] },
  });
  if (cnt === 0) throw new Error(`种子发布失败：OS 中无 ${DOC} chunk`);
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanup();
  await app.close();
  await pool.end();
});

interface QueryResp {
  query_id: string;
  mode: string;
  refusal_reason: string | null;
  answer: string | null;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  conflicts: { description: string; evidence_ids: string[] }[];
  evidence: {
    evidence_id: string;
    doc_id: string;
    version_id: string;
    chunk_id: string;
    page: number | null;
    bbox: number[] | null;
    block_ids: string[];
    text: string;
    sources: string[];
  }[];
  meta: Record<string, unknown>;
}

async function ask(
  question: string,
  draft?: (input: GenerationInput) => GenerationDraft,
): Promise<QueryResp> {
  const { buildApp } = await import("../src/app.js");
  const generator = draft ? new ScriptedGenerator(draft) : undefined;
  // 注入 store：防止新 app 的 onClose 关闭共享连接池（buildApp 约定：store 缺省才托管池）
  const { PgPolicyStore } = await import("@kb/policy");
  const { getPool } = await import("../src/lib/db.js");
  const target = generator
    ? await buildApp({
        queryDeps: { generator },
        store: new PgPolicyStore(getPool()),
      })
    : app;
  const res = await target.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${aliceToken}` },
    payload: { question },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as QueryResp;
  if (generator) await target.close();
  return body;
}

d("make test-citation：证据包与引用", () => {
  it("正常问答：claims 全部可打开、版本正确、定位回到页码/bbox/block", async () => {
    // 用唯一编号定位本测试文档（共享租户存在其他测试残留的已发布文档）
    const body = await ask("KB-2026-CITE6 报销单什么时候提交");
    expect(body.mode).not.toBe("refusal");
    expect(body.claims.length).toBeGreaterThan(0);
    const ours = body.evidence.filter((e) => e.doc_id === DOC);
    expect(ours.length).toBeGreaterThan(0);
    // 每条 claim 的每个引用 ID 均可打开且版本 = 其所属文档的 manifest current
    //（共享租户存在其他主体可见文档，引用可合法来自它们）
    const manifests = await pool.query(
      `SELECT doc_id, current_version_id FROM query_visibility_manifest
       WHERE tenant_id = $1`,
      [TENANT],
    );
    const currentByDoc = new Map(
      manifests.rows.map((r) => [
        r.doc_id as string,
        r.current_version_id as string,
      ]),
    );
    const citedIds = new Set(body.claims.flatMap((c) => c.evidence_ids));
    expect(citedIds.size).toBeGreaterThan(0);
    let citedOurs = 0;
    for (const id of citedIds) {
      const open = await app.inject({
        method: "GET",
        url: `/query/evidence/${encodeURIComponent(id)}`,
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(open.statusCode).toBe(200);
      const ev = open.json() as {
        doc_id: string;
        version_id: string;
        version_current: boolean;
        page: number | null;
        bbox: number[] | null;
        block_ids: string[];
      };
      expect(ev.version_current).toBe(true);
      expect(ev.version_id).toBe(currentByDoc.get(ev.doc_id));
      expect(ev.block_ids.length).toBeGreaterThan(0);
      if (ev.doc_id === DOC) citedOurs += 1;
    }
    expect(citedOurs).toBeGreaterThan(0);
    // 证据定位字段落到引用上（页码或 block 至少其一来自原文）
    const withLocator = body.evidence.filter(
      (e) => e.page !== null || e.block_ids.length > 0,
    );
    expect(withLocator.length).toBe(body.evidence.length);
    // 引用文本包含原文关键内容（可解释）
    expect(ours.some((e) => e.text.includes("CITE6"))).toBe(true);
  });

  it("伪造 evidence_id 的 claim 被删除并进入 gaps（不进答案）", async () => {
    const body = await ask("KB-2026-CITE6 报销单提交期限", () => ({
      claims: [
        {
          text: "报销单有固定提交期限。",
          evidence_ids: ["ev:not-in-pack-00000000"],
        },
      ],
      coverage: "complete",
      self_reported_coverage: "complete",
      conflicts: [],
      missing_evidence: [],
    }));
    expect(body.claims).toHaveLength(0);
    expect(body.meta["dropped_claims"]).toBe(1);
    expect(body.gaps.some((g) => g.includes("不在本次证据包"))).toBe(true);
    expect(body.answer).toBeNull();
  });

  it("数值不被证据覆盖的 claim 被确定性校验删除", async () => {
    const body = await ask("KB-2026-CITE6 报销单提交期限", (input) => {
      const ev = pickOurs(input.evidences);
      return {
        claims: [
          {
            text: "报销单需在 30 个工作日内提交。",
            evidence_ids: [ev.evidence_id],
          },
        ],
        coverage: "complete",
        self_reported_coverage: "complete",
        conflicts: [],
        missing_evidence: [],
      };
    });
    expect(body.claims).toHaveLength(0);
    expect(body.meta["dropped_claims"]).toBe(1);
    expect(body.gaps.some((g) => g.includes("数值"))).toBe(true);
  });

  it("模型自报 coverage=none：说明性 claim 不包装成 answer，按拒答返回并保留 gaps", async () => {
    const body = await ask("KB-2026-CITE6 报销单提交期限", (input) => {
      const ev = pickOurs(input.evidences);
      return {
        claims: [
          {
            text: "现有证据中未包含报销单提交期限的规定。",
            evidence_ids: [ev.evidence_id],
          },
        ],
        coverage: "none",
        self_reported_coverage: "none",
        conflicts: [],
        missing_evidence: ["缺少报销单提交期限条款"],
      };
    });
    expect(body.mode).toBe("refusal");
    expect(body.refusal_reason).toBe("unanswerable");
    expect(body.answer).toBeNull();
    expect(body.claims).toHaveLength(0);
    expect(body.gaps).toContain("缺少报销单提交期限条款");
  });

  it("模型上报冲突：id 有效保留、id 无效丢弃", async () => {
    const body = await ask("KB-2026-CITE6 报销单提交期限", (input) => {
      const ev = pickOurs(input.evidences);
      return {
        claims: [
          {
            text: "报销单编号 KB-2026-CITE6 需在 15 个工作日内提交财务部。",
            evidence_ids: [ev.evidence_id],
          },
        ],
        coverage: "complete",
        self_reported_coverage: "complete",
        conflicts: [
          {
            description: "两份制度对提交期限口径不一致。",
            evidence_ids: [ev.evidence_id],
          },
          {
            description: "无效引用的冲突。",
            evidence_ids: ["ev:invalid-0000"],
          },
        ],
        missing_evidence: [],
      };
    });
    expect(body.claims.length).toBe(1);
    expect(body.answer).toContain("KB-2026-CITE6");
    expect(body.conflicts).toHaveLength(1);
    expect(body.conflicts[0]!.evidence_ids).toEqual([input0Id(body)]);
  });

  it("无证据问题拒答：mode=refusal、reason=no_evidence、不落任何证据", async () => {
    // erin 属 tenant:b（无任何已发布文档）→ 检索必空，拒答原因是 no_evidence
    const { fetchToken: ft } = await import("./helpers.js");
    const erinToken = await ft("erin");
    const res = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${erinToken}` },
      payload: { question: "量子纠缠系数怎么计算" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as QueryResp;
    expect(body.mode).toBe("refusal");
    expect(body.refusal_reason).toBe("no_evidence");
    expect(body.claims).toHaveLength(0);
    expect(body.evidence).toHaveLength(0);
    // query_run 账本落了骨架（不含原文）
    const run = await pool.query(
      `SELECT mode, refusal_reason, evidence_count FROM query_run WHERE id = $1`,
      [body.query_id],
    );
    expect(run.rows[0]!.mode).toBe("refusal");
    expect(run.rows[0]!.refusal_reason).toBe("no_evidence");
    expect(run.rows[0]!.evidence_count).toBe(0);
  });

  it("他人证据不可打开（主体隔离）：伪造 id 与他人 query 的 id 均 404", async () => {
    const body = await ask("KB-2026-CITE6 报销单什么时候提交");
    const ours = body.evidence.filter((e) => e.doc_id === DOC);
    expect(ours.length).toBeGreaterThan(0);
    const id = ours[0]!.evidence_id;
    const { fetchToken: ft } = await import("./helpers.js");
    const bobToken = await ft("bob");
    const res = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(id)}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(res.statusCode).toBe(404);
    const bogus = await app.inject({
      method: "GET",
      url: "/query/evidence/ev:does-not-exist",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(bogus.statusCode).toBe(404);
  });

  it("检索策略可选：keyword 只走 BM25，semantic 只走向量，并落 query_run", async () => {
    const keywordRes = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        question: "KB-2026-CITE6 报销单什么时候提交",
        strategy: "keyword",
        include_wiki: false,
      },
    });
    expect(keywordRes.statusCode).toBe(200);
    const keyword = keywordRes.json() as QueryResp;
    expect(keyword.meta["strategy"]).toBe("keyword");
    expect(keyword.meta["wiki_enabled"]).toBe(false);
    expect((keyword.meta["recalls"] as { vector: number }).vector).toBe(0);
    expect(keyword.evidence.some((e) => e.doc_id === DOC)).toBe(true);
    const run = await pool.query<{
      retrieval_strategy: string;
      include_wiki: boolean;
    }>(`SELECT retrieval_strategy, include_wiki FROM query_run WHERE id = $1`, [
      keyword.query_id,
    ]);
    expect(run.rows[0]).toEqual({
      retrieval_strategy: "keyword",
      include_wiki: false,
    });

    const semanticRes = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        question: "出差住酒店一个晚上最多能报多少钱",
        strategy: "semantic",
      },
    });
    expect(semanticRes.statusCode).toBe(200);
    const semantic = semanticRes.json() as QueryResp;
    expect(semantic.meta["strategy"]).toBe("semantic");
    expect(semantic.meta["wiki_enabled"]).toBe(true);
    expect((semantic.meta["recalls"] as { bm25: number }).bm25).toBe(0);
    expect(
      (semantic.meta["recalls"] as { vector: number }).vector,
    ).toBeGreaterThan(0);
    expect(semantic.evidence.some((e) => e.doc_id === DOC)).toBe(true);
  });

  it("非法 strategy / include_wiki 类型返回 400", async () => {
    const badStrategy = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: "差旅住宿", strategy: "bogus" },
    });
    expect(badStrategy.statusCode).toBe(400);
    const badWiki = await app.inject({
      method: "POST",
      url: "/query",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { question: "差旅住宿", include_wiki: "yes" },
    });
    expect(badWiki.statusCode).toBe(400);
  });
});

/** 防御性取「本测试文档」的证据（共享租户可能有其他测试的已发布文档混入候选） */
function pickOurs(evidences: { evidence_id: string; text: string }[]): {
  evidence_id: string;
  text: string;
} {
  return evidences.find((e) => e.text.includes("CITE6")) ?? evidences[0]!;
}

/** 取响应中第一条证据 id（冲突保留断言用） */
function input0Id(body: QueryResp): string {
  return body.evidence[0]!.evidence_id;
}
