/**
 * Step 7 反馈测试（真实 Keycloak + PG + OS）：
 * - POST /feedback 只收骨架字段：answer_hash 一致性、evidence_ids 归属、幂等重放
 * - 他人 query_id 404、伪造 answer_hash 409、挂靠非本次证据 400
 * - 摘要脱敏：控制字符/Markdown/HTML 标记剔除、空白折叠、截断
 * - 级联失效（读取时复核）：撤权 → access_revoked；删除 → document_blocked；
 *   失效反馈不回显摘要；撤权后旧 evidence_id 404
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { OpenSearchClient } from "@kb/retrieval";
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
let adminToken: string;
let bobToken: string;
let adminBToken: string;
let promotedCaseSetId = "";

const TENANT = "tenant:a";
const DOC = "doc:feedback-7";
const VERSION = "ver:feedback-7-1";
const CODE = "KB-2026-FB7";

let cleanup: () => Promise<void>;
let queryId = "";
let answerHash = "";
let evidenceIds: string[] = [];
let feedbackId = "";

beforeAll(async () => {
  if (!hasDeps) return;
  const { buildTestApp, fetchToken } = await import("./helpers.js");
  const { cleanupDocs, makeIndexDeps, seedAndPublish } =
    await import("./querySeed.js");
  app = await buildTestApp();
  pool = new Pool({ connectionString: dsn });
  aliceToken = await fetchToken("alice");
  adminToken = await fetchToken("admin");
  bobToken = await fetchToken("bob");
  adminBToken = await fetchToken("admin-b");

  const deps = makeIndexDeps(pool, os());
  await cleanupDocs(deps, TENANT, [DOC]);
  await seedAndPublish(deps, {
    tenantId: TENANT,
    docId: DOC,
    versionId: VERSION,
    filename: "反馈链路测试文档.md",
    acl: [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
    ],
    blocks: [
      {
        block_id: "blk:fb-p1",
        type: "paragraph",
        text: `固定资产处置申请单编号 ${CODE} 需由资产管理部门在 10 个工作日内完成初审。`,
        section_path: ["固定资产管理", "处置流程"],
        page: 2,
        bbox: [10, 20, 260, 70],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  });
  const cnt = await os().count("kb-chunks-*", {
    bool: { filter: [{ term: { doc_id: DOC } }] },
  });
  if (cnt === 0) throw new Error(`种子发布失败：OS 中无 ${DOC} chunk`);

  cleanup = async () => {
    await pool.query(`DELETE FROM feedback WHERE query_id = $1`, [queryId]);
    if (promotedCaseSetId) {
      await pool.query(`DELETE FROM eval_case_set WHERE id = $1`, [
        promotedCaseSetId,
      ]);
    }
    await cleanupDocs(deps, TENANT, [DOC]);
  };
});

afterAll(async () => {
  if (!hasDeps) return;
  await cleanup();
  await app.close();
  await pool.end();
});

async function askAlice(): Promise<{
  query_id: string;
  answer_hash: string;
  evidence: string[];
}> {
  const res = await app.inject({
    method: "POST",
    url: "/query",
    headers: { authorization: `Bearer ${aliceToken}` },
    payload: { question: `${CODE} 处置申请初审期限是多久` },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as {
    query_id: string;
    answer_hash: string;
    mode: string;
    evidence: { evidence_id: string; doc_id: string }[];
  };
  expect(body.mode).not.toBe("refusal");
  expect(body.evidence.some((e) => e.doc_id === DOC)).toBe(true);
  // 只对本测试文档的证据提交反馈，避免共享租户里其他文档的证据影响 gold 推导断言
  const docEvidence = body.evidence
    .filter((e) => e.doc_id === DOC)
    .map((e) => e.evidence_id);
  expect(docEvidence.length).toBeGreaterThan(0);
  return {
    query_id: body.query_id,
    answer_hash: body.answer_hash,
    evidence: docEvidence,
  };
}

d("make test-feedback：反馈提交与校验", () => {
  it("正常提交 201、幂等重放 duplicate、answer_hash 出现在 /query 响应", async () => {
    const q = await askAlice();
    queryId = q.query_id;
    answerHash = q.answer_hash;
    evidenceIds = q.evidence;
    expect(answerHash).toMatch(/^[0-9a-f]{64}$/);

    const res = await app.inject({
      method: "POST",
      url: "/feedback",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        query_id: queryId,
        answer_hash: answerHash,
        evidence_ids: evidenceIds,
        feedback_type: "helpful",
        question_summary: `**加粗**\u0007${CODE} <script>alert(1)</script> 反馈摘要`,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { feedback_id: string; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    feedbackId = body.feedback_id;

    const replay = await app.inject({
      method: "POST",
      url: "/feedback",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        query_id: queryId,
        answer_hash: answerHash,
        evidence_ids: evidenceIds,
        feedback_type: "helpful",
      },
    });
    expect(replay.statusCode).toBe(201);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
  });

  it("伪造 answer_hash 409；他人 query_id 404；挂靠非本次证据 400", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/feedback",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        query_id: queryId,
        answer_hash: "0".repeat(64),
        evidence_ids: [],
        feedback_type: "not_helpful",
      },
    });
    expect(bad.statusCode).toBe(409);

    const foreign = await app.inject({
      method: "POST",
      url: "/feedback",
      headers: { authorization: `Bearer ${bobToken}` },
      payload: {
        query_id: queryId,
        answer_hash: answerHash,
        evidence_ids: [],
        feedback_type: "helpful",
      },
    });
    expect(foreign.statusCode).toBe(404);

    const attached = await app.inject({
      method: "POST",
      url: "/feedback",
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        query_id: queryId,
        answer_hash: answerHash,
        evidence_ids: ["ev:00000000-0000-4000-8000-000000000000"],
        feedback_type: "outdated",
      },
    });
    expect(attached.statusCode).toBe(400);
  });

  it("管理端待审核队列：有效反馈回显脱敏摘要；非管理员 403", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/feedback",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const items = (
      res.json() as {
        items: {
          feedback_id: string;
          invalidated_reason: string | null;
          question_summary: string | null;
        }[];
      }
    ).items;
    const mine = items.find((i) => i.feedback_id === feedbackId);
    expect(mine).toBeDefined();
    expect(mine!.invalidated_reason).toBeNull();
    // 摘要已脱敏：无 markdown/HTML 标记、无控制字符、≤64 字符
    expect(mine!.question_summary).not.toContain("**");
    expect(mine!.question_summary).not.toContain("<script>");
    expect(mine!.question_summary).toContain(CODE);
    expect(mine!.question_summary!.length).toBeLessThanOrEqual(64);

    const forbidden = await app.inject({
      method: "GET",
      url: "/admin/feedback",
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it("反馈分诊：resolve 状态流转；非管理员 403；跨租户 404", async () => {
    const forbidden = await app.inject({
      method: "POST",
      url: `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      headers: { authorization: `Bearer ${bobToken}` },
      payload: { action: "resolve" },
    });
    expect(forbidden.statusCode).toBe(403);

    const crossTenant = await app.inject({
      method: "POST",
      url: `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      headers: { authorization: `Bearer ${adminBToken}` },
      payload: { action: "resolve" },
    });
    expect(crossTenant.statusCode).toBe(404);

    const ok = await app.inject({
      method: "POST",
      url: `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { action: "resolve", note: "已核对制度原文" },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { status: string }).status).toBe("resolved");

    const list = await app.inject({
      method: "GET",
      url: "/admin/feedback?status=resolved",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const mine = (
      list.json() as {
        items: {
          feedback_id: string;
          status: string;
          resolution_note: string;
        }[];
      }
    ).items.find((i) => i.feedback_id === feedbackId);
    expect(mine?.status).toBe("resolved");
    expect(mine?.resolution_note).toBe("已核对制度原文");
  });

  it("反馈纠正入库：promote_to_eval 自动复用反馈证据并写入「反馈纠正入库」用例集", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        action: "promote_to_eval",
        note: "转为回归用例",
        case: {
          question: `${CODE} 处置申请初审期限是多久？`,
          facts: ["10"],
          tags: ["feedback", "regression"],
          expect_mode: "answer",
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      case_set_id: string;
      case_id: string;
    };
    expect(body.status).toBe("promoted");
    expect(body.case_set_id).toMatch(/^evs:/);
    expect(body.case_id).toMatch(/^fb:/);
    promotedCaseSetId = body.case_set_id;

    const set = await app.inject({
      method: "GET",
      url: `/admin/eval/case-sets/${encodeURIComponent(body.case_set_id)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(set.statusCode).toBe(200);
    const cases = (
      set.json() as {
        cases: {
          case_id: string;
          gold_evidence: {
            doc_id: string;
            version_id: string;
            block_id: string;
          }[];
        }[];
      }
    ).cases;
    expect(cases).toHaveLength(1);
    expect(cases[0]!.case_id).toBe(body.case_id);
    expect(cases[0]!.gold_evidence).toEqual([
      {
        doc_id: DOC,
        version_id: VERSION,
        block_id: "blk:fb-p1",
      },
    ]);

    const duplicate = await app.inject({
      method: "POST",
      url: `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        action: "promote_to_eval",
        case: { question: "重复入库？", facts: ["10"] },
      },
    });
    expect(duplicate.statusCode).toBe(409);
  });

  it("撤权级联失效：ACL 收紧后 feedback 判 access_revoked 且不回显摘要；旧证据 404", async () => {
    // admin 撤掉 finance 组授权（换成 hr 组）→ alice 不再可见该文档
    const put = await app.inject({
      method: "PUT",
      url: `/documents/${encodeURIComponent(DOC)}/acl`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        entries: [
          {
            principal_type: "group",
            principal_id: "group:hr",
            effect: "allow",
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);

    const open = await app.inject({
      method: "GET",
      url: `/query/evidence/${encodeURIComponent(evidenceIds[0]!)}`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(open.statusCode).toBe(404);

    const res = await app.inject({
      method: "GET",
      url: "/admin/feedback",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const mine = (
      res.json() as {
        items: {
          feedback_id: string;
          invalidated_reason: string | null;
          question_summary: string | null;
        }[];
      }
    ).items.find((i) => i.feedback_id === feedbackId);
    expect(mine!.invalidated_reason).toBe("access_revoked");
    expect(mine!.question_summary).toBeNull();
  });

  it("删除级联失效：DELETE 文档后 feedback 判 document_blocked", async () => {
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${encodeURIComponent(DOC)}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: "feedback 级联失效测试" },
    });
    expect(del.statusCode).toBe(200);

    const res = await app.inject({
      method: "GET",
      url: "/admin/feedback",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const mine = (
      res.json() as {
        items: { feedback_id: string; invalidated_reason: string | null }[];
      }
    ).items.find((i) => i.feedback_id === feedbackId);
    expect(mine!.invalidated_reason).toBe("document_blocked");
  });
});
