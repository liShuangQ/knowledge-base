/**
 * 反馈服务（Step 7，设计 §15.1 POST /feedback + ADR-0003）。
 * - 只保存可审计骨架：query_id / answer_hash / evidence_ids / 类型 / 脱敏摘要；
 *   默认不保存问题、回答、证据全文（硬规则 8：敏感正文不落库不落日志）。
 * - 反馈只进待审核队列，不直接成为评测金标准（设计 §13）。
 * - 级联失效：读取时按 evidence/version 对 manifest + PDP 实时复核（懒判定不漂移）——
 *   证据被删除（tombstone/blocked）、撤版（版本退出 current/fallback）或撤权
 *   （PDP deny / 无 allow 规则）后，反馈立即失效，管理页不回显失效摘要。
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { decide, PgPolicyStore, type PrincipalContext } from "@kb/policy";
import { getManifest } from "@kb/retrieval";
import {
  createCaseSet,
  updateCaseSet,
  validateCustomCases,
} from "./evalAdminService.js";
import { parseCasesText, type EvalFilters } from "../eval/schema.js";
import { writeSecurityAuditInTx } from "./securityAudit.js";

export class FeedbackValidationError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export const FEEDBACK_TYPES = ["helpful", "not_helpful", "outdated"] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

export const FEEDBACK_STATUSES = [
  "open",
  "resolved",
  "dismissed",
  "promoted",
] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** 反馈纠正入库的默认用例集名称（租户内唯一） */
export const FEEDBACK_CASE_SET_NAME = "反馈纠正入库";

/** 摘要脱敏上限：截断到 64 字符（控制字符剔除、空白折叠，去除全部标记语法） */
const SUMMARY_MAX_CHARS = 64;
/** 摘要剔除的控制字符范围（ASCII 控制字符 + DEL；剔除是有意行为） */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
/** Markdown/HTML 标记字符（防摘要被当富文本回显） */
const MARKUP_CHARS = /[`*_~<>[\]#!]/g;

export interface SubmitFeedbackInput {
  query_id: string;
  answer_hash: string;
  evidence_ids: string[];
  feedback_type: FeedbackType;
  question_summary?: string;
}

/** 脱敏摘要：去控制字符/标记符号、折叠空白、截断；输出不含换行与 HTML */
export function sanitizeSummary(raw: string | undefined): string {
  if (!raw) return "";
  const flattened = raw
    .replace(CONTROL_CHARS, " ")
    .replace(MARKUP_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flattened.slice(0, SUMMARY_MAX_CHARS);
}

interface QueryRunRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  answer_hash: string | null;
}

export interface SubmitFeedbackResult {
  feedback_id: string;
  duplicate: boolean;
}

export async function submitFeedback(
  pool: Pool,
  principal: PrincipalContext,
  input: SubmitFeedbackInput,
): Promise<SubmitFeedbackResult> {
  // 查询账本必须存在且属于当前主体（他人 query_id 一律 404，不区分细节）
  const { rows: runRows } = await pool.query<QueryRunRow>(
    `SELECT id, tenant_id, principal_id, answer_hash
       FROM query_run WHERE id = $1`,
    [input.query_id],
  );
  const run = runRows[0];
  if (
    !run ||
    run.tenant_id !== principal.tenant_id ||
    run.principal_id !== principal.principal_id
  ) {
    throw new FeedbackValidationError(404, "query_id 不存在或不属于当前用户");
  }
  if (!run.answer_hash || run.answer_hash !== input.answer_hash) {
    throw new FeedbackValidationError(
      409,
      "answer_hash 与该次查询记录不一致，拒绝受理",
    );
  }

  // evidence_ids 必须全部来自该次查询自己的证据账本（防挂靠他人/他次证据）
  const owned = new Set(
    input.evidence_ids.length === 0
      ? []
      : (
          await pool.query<{ id: string }>(
            `SELECT id FROM query_evidence
              WHERE query_id = $1 AND tenant_id = $2 AND principal_id = $3
                AND id = ANY($4)`,
            [
              input.query_id,
              principal.tenant_id,
              principal.principal_id,
              input.evidence_ids,
            ],
          )
        ).rows.map((r) => r.id),
  );
  const unknown = input.evidence_ids.filter((id) => !owned.has(id));
  if (unknown.length > 0) {
    throw new FeedbackValidationError(
      400,
      "evidence_ids 含不属于该次查询的证据",
    );
  }

  const feedbackId = `fb:${randomUUID()}`;
  const summary = sanitizeSummary(input.question_summary);
  const { rowCount } = await pool.query(
    `INSERT INTO feedback (id, tenant_id, principal_id, query_id, answer_hash,
        evidence_ids, group_ids, feedback_type, question_summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (query_id, principal_id, feedback_type) DO NOTHING`,
    [
      feedbackId,
      principal.tenant_id,
      principal.principal_id,
      input.query_id,
      input.answer_hash,
      input.evidence_ids,
      principal.group_ids,
      input.feedback_type,
      summary,
    ],
  );
  if (rowCount === 1) return { feedback_id: feedbackId, duplicate: false };
  // 幂等重放：取既有行 id
  const { rows: existing } = await pool.query<{ id: string }>(
    `SELECT id FROM feedback
      WHERE query_id = $1 AND principal_id = $2 AND feedback_type = $3`,
    [input.query_id, principal.principal_id, input.feedback_type],
  );
  return { feedback_id: existing[0]?.id ?? feedbackId, duplicate: true };
}

// ---------------------------------------------------------------------------
// 管理端待审核队列（读取时级联失效复核；失效项不回显摘要）
// ---------------------------------------------------------------------------

export type InvalidatedReason =
  | "evidence_missing"
  | "document_missing"
  | "document_blocked"
  | "version_retired"
  | "access_revoked";

export interface FeedbackReviewItem {
  feedback_id: string;
  tenant_id: string;
  principal_id: string;
  query_id: string;
  feedback_type: FeedbackType;
  query_mode: string;
  evidence_ids: string[];
  status: FeedbackStatus;
  resolution_note: string;
  resolved_by: string | null;
  resolved_at: string | null;
  promoted_case_set_id: string | null;
  promoted_case_id: string | null;
  /** null = 全部证据仍可打开；否则给出第一个失效原因（不回显失效内容） */
  invalidated_reason: InvalidatedReason | null;
  /** 仅在全部证据有效时回显（失效反馈不显示摘要） */
  question_summary: string | null;
  created_at: string;
}

interface FeedbackRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  query_id: string;
  feedback_type: FeedbackType;
  evidence_ids: string[];
  group_ids: string[];
  question_summary: string;
  status: FeedbackStatus;
  resolution_note: string;
  resolved_by: string | null;
  resolved_at: Date | null;
  promoted_case_set_id: string | null;
  promoted_case_id: string | null;
  created_at: Date;
  query_mode: string;
}

/** 单条证据级联复核：行存在 → manifest 未阻断 → 版本 ∈ {current,fallback} → PDP allow */
async function checkEvidenceValid(
  pool: Pool,
  store: PgPolicyStore,
  fb: FeedbackRow,
  evidenceId: string,
): Promise<InvalidatedReason | null> {
  const { rows } = await pool.query<{
    doc_id: string;
    version_id: string;
  }>(
    `SELECT doc_id, version_id FROM query_evidence
      WHERE id = $1 AND tenant_id = $2 AND principal_id = $3`,
    [evidenceId, fb.tenant_id, fb.principal_id],
  );
  const ev = rows[0];
  if (!ev) return "evidence_missing";

  const manifest = await getManifest(pool, fb.tenant_id, ev.doc_id);
  if (!manifest) return "document_missing";
  if (manifest.blocked) return "document_blocked";
  const visible = [manifest.current_version_id, manifest.fallback_version_id];
  if (!visible.includes(ev.version_id)) return "version_retired";

  // 撤权复核：用反馈时组快照重建主体，走真实 PDP（deny 优先、无 allow 即拒）
  const facts = await store.resourceFacts(fb.tenant_id, ev.doc_id);
  const decision = decide(
    {
      tenant_id: fb.tenant_id,
      principal_id: fb.principal_id,
      group_ids: fb.group_ids,
      roles: [],
      classification_clearance: "internal",
      authz_generation: 1,
    },
    { tenant_id: fb.tenant_id, doc_id: ev.doc_id, action: "read" },
    facts,
  );
  if (decision.decision !== "allow") return "access_revoked";
  return null;
}

export async function listFeedbackForReview(
  pool: Pool,
  store: PgPolicyStore,
  tenantId: string,
  limit: number,
  status?: FeedbackStatus,
): Promise<FeedbackReviewItem[]> {
  const { rows } = await pool.query<FeedbackRow>(
    `SELECT f.id, f.tenant_id, f.principal_id, f.query_id, f.feedback_type,
            f.evidence_ids, f.group_ids, f.question_summary, f.created_at,
            f.status, f.resolution_note, f.resolved_by, f.resolved_at,
            f.promoted_case_set_id, f.promoted_case_id,
            r.mode AS query_mode
       FROM feedback f JOIN query_run r ON r.id = f.query_id
      WHERE f.tenant_id = $1
        AND ($3::text IS NULL OR f.status = $3)
      ORDER BY f.created_at DESC
      LIMIT $2`,
    [tenantId, limit, status ?? null],
  );

  const items: FeedbackReviewItem[] = [];
  for (const fb of rows) {
    let reason: InvalidatedReason | null = null;
    for (const evidenceId of fb.evidence_ids) {
      reason = await checkEvidenceValid(pool, store, fb, evidenceId);
      if (reason) break;
    }
    items.push({
      feedback_id: fb.id,
      tenant_id: fb.tenant_id,
      principal_id: fb.principal_id,
      query_id: fb.query_id,
      feedback_type: fb.feedback_type,
      query_mode: fb.query_mode,
      evidence_ids: fb.evidence_ids,
      status: fb.status,
      resolution_note: fb.resolution_note,
      resolved_by: fb.resolved_by,
      resolved_at: fb.resolved_at ? fb.resolved_at.toISOString() : null,
      promoted_case_set_id: fb.promoted_case_set_id,
      promoted_case_id: fb.promoted_case_id,
      invalidated_reason: reason,
      // 失效反馈不回显摘要（含其引用的失效内容线索）
      question_summary: reason === null ? fb.question_summary : null,
      created_at: fb.created_at.toISOString(),
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// 质量运营：反馈分诊与纠正入库（评测用例）
// ---------------------------------------------------------------------------

export interface TriageCaseInput {
  case_id?: string;
  question: string;
  facts?: string[];
  must_not?: string[];
  gold_evidence?: {
    doc_id: string;
    version_id: string;
    block_id: string;
  }[];
  tags?: string[];
  expect_mode?: "answer" | "refusal" | "any";
  answerability?: "answerable" | "unanswerable" | "injection_probe";
  as_of?: string | null;
  leak_markers?: string[];
  filters?: EvalFilters;
}

export interface FeedbackTriageInput {
  action: "resolve" | "dismiss" | "promote_to_eval";
  note?: string;
  case?: TriageCaseInput;
}

export interface FeedbackTriageResult {
  feedback_id: string;
  status: FeedbackStatus;
  case_set_id?: string;
  case_id?: string;
}

async function deriveGoldEvidence(
  pool: Pool,
  fb: FeedbackRow,
): Promise<{ doc_id: string; version_id: string; block_id: string }[]> {
  if (fb.evidence_ids.length === 0) return [];
  const { rows } = await pool.query<{
    doc_id: string;
    version_id: string;
    block_ids: string[];
  }>(
    `SELECT doc_id, version_id, block_ids FROM query_evidence
      WHERE tenant_id = $1 AND principal_id = $2 AND id = ANY($3)
      ORDER BY rrf_rank NULLS LAST`,
    [fb.tenant_id, fb.principal_id, fb.evidence_ids],
  );
  const seen = new Set<string>();
  const out: { doc_id: string; version_id: string; block_id: string }[] = [];
  for (const row of rows) {
    for (const blockId of row.block_ids ?? []) {
      const key = `${row.doc_id}|${row.version_id}|${blockId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        doc_id: row.doc_id,
        version_id: row.version_id,
        block_id: blockId,
      });
      if (out.length >= 20) return out;
    }
  }
  return out;
}

async function buildFeedbackCase(
  pool: Pool,
  fb: FeedbackRow,
  input: TriageCaseInput,
): Promise<Record<string, unknown>> {
  const question = input.question?.trim();
  if (!question) {
    throw new FeedbackValidationError(400, "转为评测用例必须提供 question");
  }
  const expectMode =
    input.expect_mode ??
    (input.answerability === "unanswerable" ? "refusal" : "answer");
  const answerability =
    input.answerability ??
    (expectMode === "refusal" ? "unanswerable" : "answerable");
  const explicitGold = input.gold_evidence ?? [];
  let goldEvidence = explicitGold;
  if (goldEvidence.length === 0 && answerability === "answerable") {
    // 反馈证据失效时不允许自动推导（避免把已撤权/已删除内容带进评测集）
    const store = new PgPolicyStore(pool);
    for (const evidenceId of fb.evidence_ids) {
      const reason = await checkEvidenceValid(pool, store, fb, evidenceId);
      if (reason) {
        throw new FeedbackValidationError(
          400,
          `反馈关联证据已失效（${reason}），请手动提供 gold_evidence`,
        );
      }
    }
    goldEvidence = await deriveGoldEvidence(pool, fb);
    if (goldEvidence.length === 0) {
      throw new FeedbackValidationError(
        400,
        "反馈缺少可定位的原文块，请手动提供 gold_evidence",
      );
    }
  }
  const tags = [
    ...new Set(
      (input.tags && input.tags.length > 0 ? input.tags : ["feedback"])
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  const leakMarkers = (input.leak_markers ?? [])
    .map((m) => m.trim())
    .filter(Boolean);
  const caseId = input.case_id?.trim() || `fb:${fb.id.replace(/^fb:/, "")}`;
  const obj: Record<string, unknown> = {
    case_id: caseId,
    snapshot: "live",
    question,
    principal_fixture: "admin",
    as_of: input.as_of ?? null,
    ...(input.filters ? { filters: input.filters } : {}),
    answerability,
    gold_evidence: goldEvidence,
    expected_answer: {
      facts: input.facts ?? [],
      must_not: input.must_not ?? [],
    },
    expect_mode: expectMode,
    leak_markers: leakMarkers,
    tags,
    risk: leakMarkers.length > 0 || tags.includes("injection") ? "high" : "low",
    scenario: null,
  };
  const parsed = parseCasesText(JSON.stringify(obj), { mode: "custom" });
  if (parsed.errors.length > 0) {
    throw new FeedbackValidationError(
      400,
      `用例校验未通过：${parsed.errors[0]!.messages.join("；")}`,
    );
  }
  const verified = await validateCustomCases(
    pool,
    fb.tenant_id,
    JSON.stringify(obj),
  );
  if (!verified.ok) {
    throw new FeedbackValidationError(
      400,
      `用例 gold 引用校验未通过：${verified.errors[0]?.messages.join("；") ?? "未知错误"}`,
    );
  }
  return obj;
}

export async function triageFeedback(
  pool: Pool,
  principal: PrincipalContext,
  feedbackId: string,
  input: FeedbackTriageInput,
  opts: { requestId?: string } = {},
): Promise<FeedbackTriageResult> {
  const { rows } = await pool.query<FeedbackRow>(
    `SELECT f.id, f.tenant_id, f.principal_id, f.query_id, f.feedback_type,
            f.evidence_ids, f.group_ids, f.question_summary, f.created_at,
            f.status, f.resolution_note, f.resolved_by, f.resolved_at,
            f.promoted_case_set_id, f.promoted_case_id, r.mode AS query_mode
       FROM feedback f JOIN query_run r ON r.id = f.query_id
      WHERE f.id = $1 AND f.tenant_id = $2`,
    [feedbackId, principal.tenant_id],
  );
  const fb = rows[0];
  if (!fb) {
    throw new FeedbackValidationError(404, "反馈不存在");
  }
  const note = (input.note ?? "").trim().slice(0, 500);

  if (input.action === "resolve" || input.action === "dismiss") {
    if (fb.status === "promoted") {
      throw new FeedbackValidationError(409, "反馈已转入评测集，不能更改状态");
    }
    const nextStatus: FeedbackStatus =
      input.action === "resolve" ? "resolved" : "dismissed";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE feedback
            SET status = $3, resolution_note = $4, resolved_by = $5,
                resolved_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [
          principal.tenant_id,
          feedbackId,
          nextStatus,
          note,
          principal.principal_id,
        ],
      );
      await client.query(
        `INSERT INTO feedback_triage_event
           (tenant_id, feedback_id, actor, action, note)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          principal.tenant_id,
          feedbackId,
          principal.principal_id,
          input.action,
          note,
        ],
      );
      await writeSecurityAuditInTx(client, {
        tenant_id: principal.tenant_id,
        principal_id: principal.principal_id,
        action: "feedback.triaged",
        resource_type: "feedback",
        resource_id: feedbackId,
        decision: "changed",
        reason: `action=${input.action};status=${fb.status}->${nextStatus}`,
        request_id: opts.requestId,
      });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return { feedback_id: feedbackId, status: nextStatus };
  }

  if (input.action !== "promote_to_eval") {
    throw new FeedbackValidationError(400, "非法分诊动作");
  }
  if (fb.status === "promoted") {
    throw new FeedbackValidationError(409, "反馈已转入评测集，不能重复入库");
  }
  if (!input.case) {
    throw new FeedbackValidationError(
      400,
      "转为评测用例必须提供 case（question/facts 等）",
    );
  }
  const caseObj = await buildFeedbackCase(pool, fb, input.case);
  const caseId = String(caseObj["case_id"]);

  const existing = await pool.query<{
    id: string;
    source: string;
    cases: unknown[];
  }>(
    `SELECT id, source, cases FROM eval_case_set
      WHERE tenant_id = $1 AND name = $2`,
    [principal.tenant_id, FEEDBACK_CASE_SET_NAME],
  );
  let caseSetId: string;
  if (existing.rows.length > 0) {
    const set = existing.rows[0]!;
    if (set.source !== "custom") {
      throw new FeedbackValidationError(409, "反馈用例集名称被内置集占用");
    }
    if (
      (set.cases as { case_id?: string }[]).some((c) => c.case_id === caseId)
    ) {
      throw new FeedbackValidationError(409, `用例已存在: ${caseId}`);
    }
    const casesJsonl = [...(set.cases as unknown[]), caseObj]
      .map((c) => JSON.stringify(c))
      .join("\n");
    const updated = await updateCaseSet(
      pool,
      principal.tenant_id,
      set.id,
      principal.principal_id,
      { cases_jsonl: casesJsonl },
      opts,
    );
    caseSetId = updated.row.id;
  } else {
    const created = await createCaseSet(
      pool,
      principal.tenant_id,
      principal.principal_id,
      {
        name: FEEDBACK_CASE_SET_NAME,
        description: "用户反馈经管理员分诊后转入的评测用例",
        cases_jsonl: JSON.stringify(caseObj),
      },
      opts,
    );
    caseSetId = created.row.id;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE feedback
          SET status = 'promoted', resolution_note = $3, resolved_by = $4,
              resolved_at = now(), promoted_case_set_id = $5,
              promoted_case_id = $6
        WHERE tenant_id = $1 AND id = $2 AND status <> 'promoted'
        RETURNING id`,
      [
        principal.tenant_id,
        feedbackId,
        note || "已转入评测集",
        principal.principal_id,
        caseSetId,
        caseId,
      ],
    );
    if ((updated.rowCount ?? 0) === 0) {
      throw new FeedbackValidationError(409, "反馈已转入评测集，不能重复入库");
    }
    await client.query(
      `INSERT INTO feedback_triage_event
         (tenant_id, feedback_id, actor, action, note, case_set_id, case_id)
       VALUES ($1, $2, $3, 'promote_to_eval', $4, $5, $6)`,
      [
        principal.tenant_id,
        feedbackId,
        principal.principal_id,
        note,
        caseSetId,
        caseId,
      ],
    );
    await writeSecurityAuditInTx(client, {
      tenant_id: principal.tenant_id,
      principal_id: principal.principal_id,
      action: "feedback.promoted",
      resource_type: "feedback",
      resource_id: feedbackId,
      decision: "changed",
      reason: `case_set=${caseSetId};case=${caseId}`,
      request_id: opts.requestId,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return {
    feedback_id: feedbackId,
    status: "promoted",
    case_set_id: caseSetId,
    case_id: caseId,
  };
}
