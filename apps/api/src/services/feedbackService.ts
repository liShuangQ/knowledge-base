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
import { decide, type PgPolicyStore, type PrincipalContext } from "@kb/policy";
import { getManifest } from "@kb/retrieval";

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
): Promise<FeedbackReviewItem[]> {
  const { rows } = await pool.query<FeedbackRow>(
    `SELECT f.id, f.tenant_id, f.principal_id, f.query_id, f.feedback_type,
            f.evidence_ids, f.group_ids, f.question_summary, f.created_at,
            r.mode AS query_mode
       FROM feedback f JOIN query_run r ON r.id = f.query_id
      WHERE f.tenant_id = $1
      ORDER BY f.created_at DESC
      LIMIT $2`,
    [tenantId, limit],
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
      invalidated_reason: reason,
      // 失效反馈不回显摘要（含其引用的失效内容线索）
      question_summary: reason === null ? fb.question_summary : null,
      created_at: fb.created_at.toISOString(),
    });
  }
  return items;
}
