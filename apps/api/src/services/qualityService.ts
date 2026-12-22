/**
 * 质量运营总览（评测 + 在线查询 + 反馈 + 文档质量）。
 *
 * 口径原则：
 * - 全部是聚合计数/分位数，不返回问题、答案或证据原文；
 * - 评测趋势按运行时间倒序取最近 50 次，同一用例集对比最近两次运行；
 * - 告警规则是确定性阈值，写在 `definitions` 里，便于运营人员复核；
 * - 不跨租户混合汇总（与 metricsService 同一边界）。
 */
import type { Pool } from "pg";
import {
  METRICS_RANGES,
  MetricsValidationError,
  type MetricsRange,
} from "./metricsService.js";

const RANGE_DAYS: Record<MetricsRange, number> = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export interface EvalTotalsView {
  n: number;
  retrievalN: number;
  recallAt5: number | null;
  recallAt10: number | null;
  mrrAt10: number | null;
  ndcgAt10: number | null;
  citationOpenRate: number;
  leaks: number;
  injectionLeaks: number;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  factsCovered: number | null;
  mustNotViolations: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  inputTokens: number;
  outputTokens: number;
}

export interface EvalSliceView {
  slice: string;
  n: number;
  recallAt5: number | null;
  mrrAt10: number | null;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  p95Ms: number;
}

export interface EvalDeltaView {
  recallAt5: number | null;
  recallAt10: number | null;
  mrrAt10: number | null;
  ndcgAt10: number | null;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  citationOpenRate: number | null;
  p95Ms: number | null;
}

export interface EvalRunView {
  run_id: string;
  case_set_id: string;
  case_set_name: string;
  source: "builtin" | "custom";
  provider: "mock" | "real";
  status: string;
  created_at: string;
  finished_at: string | null;
  totals: EvalTotalsView | null;
  slices: EvalSliceView[];
  gates: { name: string; pass: boolean; detail: string }[];
  versions: Record<string, string> | null;
  error: string | null;
}

export interface EvalCaseSetQuality {
  case_set_id: string;
  name: string;
  source: "builtin" | "custom";
  latest: EvalRunView;
  previous: EvalRunView | null;
  delta: EvalDeltaView | null;
}

export interface QualityOverview {
  generated_at: string;
  range: {
    key: MetricsRange;
    days: number;
    from: string;
    to: string;
    timezone: "Asia/Shanghai";
  };
  tenant: { tenant_id: string; name: string; status: string };
  queries: {
    total: number;
    active_principals: number;
    by_route: { exact: number; semantic: number; agent: number };
    by_mode: {
      answer: number;
      partial: number;
      refusal: number;
      degraded: number;
    };
    refusal_rate: number | null;
    degraded_rate: number | null;
    average_evidence: number;
    average_claims: number;
    dropped_claims: number;
    p50_ms: number | null;
    p95_ms: number | null;
    p99_ms: number | null;
  };
  feedback: {
    total: number;
    by_status: {
      open: number;
      resolved: number;
      dismissed: number;
      promoted: number;
    };
    by_type: { helpful: number; not_helpful: number; outdated: number };
    negative_rate: number | null;
    open_count: number;
    recent_open: {
      feedback_id: string;
      feedback_type: string;
      query_mode: string;
      created_at: string;
    }[];
  };
  eval: {
    total_runs: number;
    pass_rate: number | null;
    latest: EvalRunView | null;
    by_case_set: EvalCaseSetQuality[];
    trend: {
      run_id: string;
      case_set_name: string;
      provider: string;
      status: string;
      created_at: string;
      recallAt5: number | null;
      answerCorrect: number | null;
      refusalCorrect: number | null;
      citationOpenRate: number | null;
      p95Ms: number | null;
    }[];
  };
  documents: {
    total: number;
    published: number;
    pending_review: number;
    failed: number;
  };
  alerts: {
    severity: "warn" | "info";
    code: string;
    title: string;
    detail: string;
  }[];
  definitions: Record<string, string>;
}

function n(v: unknown): number {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
}

function nullable(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function rate(part: number, total: number): number | null {
  return total > 0 ? part / total : null;
}

function mapTotals(raw: unknown): EvalTotalsView | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  return {
    n: n(t["n"]),
    retrievalN: n(t["retrievalN"]),
    recallAt5: nullable(t["recallAt5"]),
    recallAt10: nullable(t["recallAt10"]),
    mrrAt10: nullable(t["mrrAt10"]),
    ndcgAt10: nullable(t["ndcgAt10"]),
    citationOpenRate: n(t["citationOpenRate"]),
    leaks: n(t["leaks"]),
    injectionLeaks: n(t["injectionLeaks"]),
    answerCorrect: nullable(t["answerCorrect"]),
    refusalCorrect: nullable(t["refusalCorrect"]),
    factsCovered: nullable(t["factsCovered"]),
    mustNotViolations: n(t["mustNotViolations"]),
    p50Ms: n(t["p50Ms"]),
    p95Ms: n(t["p95Ms"]),
    p99Ms: n(t["p99Ms"]),
    inputTokens: n(t["inputTokens"]),
    outputTokens: n(t["outputTokens"]),
  };
}

function mapSlices(raw: unknown): EvalSliceView[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is Record<string, unknown> =>
      Boolean(s && typeof s === "object"),
    )
    .map((s) => ({
      slice: String(s["slice"] ?? ""),
      n: n(s["n"]),
      recallAt5: nullable(s["recallAt5"]),
      mrrAt10: nullable(s["mrrAt10"]),
      answerCorrect: nullable(s["answerCorrect"]),
      refusalCorrect: nullable(s["refusalCorrect"]),
      p95Ms: n(s["p95Ms"]),
    }));
}

function mapGates(
  raw: unknown,
): { name: string; pass: boolean; detail: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((g): g is Record<string, unknown> =>
      Boolean(g && typeof g === "object"),
    )
    .map((g) => ({
      name: String(g["name"] ?? ""),
      pass: g["pass"] === true,
      detail: String(g["detail"] ?? ""),
    }));
}

function deltaOf(
  latest: EvalTotalsView | null,
  previous: EvalTotalsView | null,
): EvalDeltaView | null {
  if (!latest || !previous) return null;
  const d = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : Number((a - b).toFixed(4));
  return {
    recallAt5: d(latest.recallAt5, previous.recallAt5),
    recallAt10: d(latest.recallAt10, previous.recallAt10),
    mrrAt10: d(latest.mrrAt10, previous.mrrAt10),
    ndcgAt10: d(latest.ndcgAt10, previous.ndcgAt10),
    answerCorrect: d(latest.answerCorrect, previous.answerCorrect),
    refusalCorrect: d(latest.refusalCorrect, previous.refusalCorrect),
    citationOpenRate: d(latest.citationOpenRate, previous.citationOpenRate),
    p95Ms: d(latest.p95Ms, previous.p95Ms),
  };
}

export async function getQualityOverview(
  pool: Pool,
  input: { tenantId: string; range?: string; now?: Date },
): Promise<QualityOverview> {
  const range = (input.range ?? "7d") as MetricsRange;
  if (!(METRICS_RANGES as readonly string[]).includes(range)) {
    throw new MetricsValidationError(
      `range 须为 ${METRICS_RANGES.join(" / ")} 之一`,
    );
  }
  const days = RANGE_DAYS[range];
  const now = input.now ?? new Date();
  const to = new Date(now.getTime());
  const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const tenantRes = await pool.query<{
    tenant_id: string;
    name: string;
    status: string;
  }>(`SELECT tenant_id, name, status FROM tenant WHERE tenant_id = $1`, [
    input.tenantId,
  ]);
  const tenant = tenantRes.rows[0] ?? {
    tenant_id: input.tenantId,
    name: input.tenantId,
    status: "unknown",
  };

  const [
    querySummary,
    queryRouteRows,
    queryModeRows,
    feedbackStatusRows,
    feedbackTypeRows,
    recentOpenRows,
    evalRunRows,
    documentSummary,
  ] = await Promise.all([
    pool.query<{
      total: string;
      active_principals: string;
      avg_evidence: string;
      avg_claims: string;
      dropped_claims: string;
      p50: string | null;
      p95: string | null;
      p99: string | null;
    }>(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT principal_id) AS active_principals,
              COALESCE(AVG(evidence_count), 0) AS avg_evidence,
              COALESCE(AVG(claim_count), 0) AS avg_claims,
              COALESCE(SUM(dropped_claims), 0) AS dropped_claims,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE latency_ms IS NOT NULL) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE latency_ms IS NOT NULL) AS p95,
              percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE latency_ms IS NOT NULL) AS p99
         FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3`,
      [input.tenantId, from, to],
    ),
    pool.query<{ route: string; n: string }>(
      `SELECT route, COUNT(*) AS n FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY route`,
      [input.tenantId, from, to],
    ),
    pool.query<{ mode: string; n: string }>(
      `SELECT mode, COUNT(*) AS n FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY mode`,
      [input.tenantId, from, to],
    ),
    pool.query<{ status: string; n: string }>(
      `SELECT status, COUNT(*) AS n FROM feedback
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY status`,
      [input.tenantId, from, to],
    ),
    pool.query<{ feedback_type: string; n: string }>(
      `SELECT feedback_type, COUNT(*) AS n FROM feedback
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY feedback_type`,
      [input.tenantId, from, to],
    ),
    pool.query<{
      id: string;
      feedback_type: string;
      query_mode: string;
      created_at: Date;
    }>(
      `SELECT f.id, f.feedback_type, r.mode AS query_mode, f.created_at
         FROM feedback f JOIN query_run r ON r.id = f.query_id
        WHERE f.tenant_id = $1 AND f.status = 'open'
        ORDER BY f.created_at DESC
        LIMIT 8`,
      [input.tenantId],
    ),
    pool.query<{
      id: string;
      case_set_id: string;
      case_set_name: string;
      source: "builtin" | "custom";
      config: { provider?: string } | null;
      status: string;
      totals: unknown;
      slices: unknown;
      gates: unknown;
      versions: Record<string, string> | null;
      error: string | null;
      created_at: Date;
      finished_at: Date | null;
    }>(
      `SELECT r.id, r.case_set_id, s.name AS case_set_name, s.source,
              r.config, r.status, r.totals, r.slices, r.gates, r.versions,
              r.error, r.created_at, r.finished_at
         FROM eval_run r JOIN eval_case_set s ON s.id = r.case_set_id
        WHERE r.tenant_id = $1
        ORDER BY r.created_at DESC
        LIMIT 50`,
      [input.tenantId],
    ),
    pool.query<{
      total: string;
      published: string;
      pending_review: string;
      failed: string;
    }>(
      `SELECT (SELECT COUNT(*) FROM source_document WHERE tenant_id = $1) AS total,
              (SELECT COUNT(*)
                 FROM source_document d
                 JOIN source_version v
                   ON v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
                  AND v.version_id = d.current_version_id
                WHERE d.tenant_id = $1 AND v.status = 'published') AS published,
              (SELECT COUNT(*)
                 FROM source_document d
                 JOIN LATERAL (
                   SELECT v.status FROM source_version v
                    WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
                    ORDER BY v.recorded_at DESC, v.id DESC LIMIT 1
                 ) latest ON true
                WHERE d.tenant_id = $1 AND latest.status = 'quality_review')
                AS pending_review,
              (SELECT COUNT(*)
                 FROM source_document d
                 JOIN LATERAL (
                   SELECT v.status FROM source_version v
                    WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
                    ORDER BY v.recorded_at DESC, v.id DESC LIMIT 1
                 ) latest ON true
                WHERE d.tenant_id = $1 AND latest.status = 'failed') AS failed`,
      [input.tenantId],
    ),
  ]);

  const qs = querySummary.rows[0]!;
  const queryTotal = n(qs.total);
  const byRoute = { exact: 0, semantic: 0, agent: 0 };
  for (const row of queryRouteRows.rows) {
    if (
      row.route === "exact" ||
      row.route === "semantic" ||
      row.route === "agent"
    ) {
      byRoute[row.route] = n(row.n);
    }
  }
  const byMode = { answer: 0, partial: 0, refusal: 0, degraded: 0 };
  for (const row of queryModeRows.rows) {
    if (
      row.mode === "answer" ||
      row.mode === "partial" ||
      row.mode === "refusal" ||
      row.mode === "degraded"
    ) {
      byMode[row.mode] = n(row.n);
    }
  }

  const byStatus = { open: 0, resolved: 0, dismissed: 0, promoted: 0 };
  for (const row of feedbackStatusRows.rows) {
    if (
      row.status === "open" ||
      row.status === "resolved" ||
      row.status === "dismissed" ||
      row.status === "promoted"
    ) {
      byStatus[row.status] = n(row.n);
    }
  }
  const feedbackTotal = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const byType = { helpful: 0, not_helpful: 0, outdated: 0 };
  for (const row of feedbackTypeRows.rows) {
    if (
      row.feedback_type === "helpful" ||
      row.feedback_type === "not_helpful" ||
      row.feedback_type === "outdated"
    ) {
      byType[row.feedback_type] = n(row.n);
    }
  }
  const openCount = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM feedback WHERE tenant_id = $1 AND status = 'open'`,
    [input.tenantId],
  );

  const runs: EvalRunView[] = evalRunRows.rows.map((row) => ({
    run_id: row.id,
    case_set_id: row.case_set_id,
    case_set_name: row.case_set_name,
    source: row.source,
    provider: row.config?.provider === "real" ? "real" : "mock",
    status: row.status,
    created_at: new Date(row.created_at).toISOString(),
    finished_at: row.finished_at
      ? new Date(row.finished_at).toISOString()
      : null,
    totals: mapTotals(row.totals),
    slices: mapSlices(row.slices),
    gates: mapGates(row.gates),
    versions: row.versions,
    error: row.error,
  }));

  const bySet = new Map<string, EvalRunView[]>();
  for (const run of runs) {
    const list = bySet.get(run.case_set_id) ?? [];
    list.push(run);
    bySet.set(run.case_set_id, list);
  }
  const byCaseSet: EvalCaseSetQuality[] = [...bySet.values()]
    .filter((list) => list.length > 0)
    .map((list) => {
      const latest = list[0]!;
      const previous = list[1] ?? null;
      return {
        case_set_id: latest.case_set_id,
        name: latest.case_set_name,
        source: latest.source,
        latest,
        previous,
        delta: deltaOf(latest.totals, previous?.totals ?? null),
      };
    })
    .sort((a, b) => b.latest.created_at.localeCompare(a.latest.created_at));

  const terminal = runs.filter((r) =>
    ["passed", "failed", "error"].includes(r.status),
  );
  const passRate =
    terminal.length === 0
      ? null
      : terminal.filter((r) => r.status === "passed").length / terminal.length;

  const latest = runs[0] ?? null;
  const latestSet = latest
    ? (byCaseSet.find((s) => s.case_set_id === latest.case_set_id) ?? null)
    : null;

  const alerts: QualityOverview["alerts"] = [];
  if (!latest) {
    alerts.push({
      severity: "info",
      code: "no_eval_run",
      title: "尚未运行评测",
      detail: "在评测中心选择用例集运行一次，质量看板才会出现基线。",
    });
  } else {
    if (latest.status === "failed" || latest.status === "error") {
      alerts.push({
        severity: "warn",
        code: "latest_eval_failed",
        title: "最近一次评测未通过",
        detail: `${latest.case_set_name} · ${latest.status}${latest.error ? ` · ${latest.error}` : ""}`,
      });
    }
    if (
      latest.totals &&
      (latest.totals.leaks > 0 || latest.totals.injectionLeaks > 0)
    ) {
      alerts.push({
        severity: "warn",
        code: "eval_safety",
        title: "评测出现安全红线",
        detail: `泄露 ${latest.totals.leaks} · 注入/must_not ${latest.totals.injectionLeaks}`,
      });
    }
    if (latest.totals && latest.totals.citationOpenRate < 1) {
      alerts.push({
        severity: "warn",
        code: "citation_not_openable",
        title: "引用可打开率未达 100%",
        detail: `最近一次评测为 ${(latest.totals.citationOpenRate * 100).toFixed(1)}%`,
      });
    }
    if (latestSet?.delta) {
      const drops: string[] = [];
      if ((latestSet.delta.recallAt5 ?? 0) < -0.05) drops.push("Recall@5");
      if ((latestSet.delta.answerCorrect ?? 0) < -0.05)
        drops.push("答案正确率");
      if (drops.length > 0) {
        alerts.push({
          severity: "warn",
          code: "eval_regression",
          title: "评测指标较上次回退",
          detail: `${latest.case_set_name}：${drops.join("、")} 下降超过 0.05`,
        });
      }
    }
  }
  if (queryTotal >= 10 && byMode.refusal / queryTotal > 0.5) {
    alerts.push({
      severity: "info",
      code: "high_refusal_rate",
      title: "拒答率偏高",
      detail: `近 ${days} 天拒答率 ${((byMode.refusal / queryTotal) * 100).toFixed(1)}%（阈值 > 50%）`,
    });
  }
  if (queryTotal >= 10 && byMode.degraded / queryTotal > 0.1) {
    alerts.push({
      severity: "warn",
      code: "degraded_queries",
      title: "生成降级比例偏高",
      detail: `近 ${days} 天降级率 ${((byMode.degraded / queryTotal) * 100).toFixed(1)}%（阈值 > 10%）`,
    });
  }
  if (
    feedbackTotal >= 5 &&
    (byType.not_helpful + byType.outdated) / feedbackTotal > 0.3
  ) {
    alerts.push({
      severity: "warn",
      code: "negative_feedback",
      title: "负反馈比例偏高",
      detail: `负反馈占比 ${(((byType.not_helpful + byType.outdated) / feedbackTotal) * 100).toFixed(1)}%（阈值 > 30%）`,
    });
  }
  if (n(openCount.rows[0]?.n) > 20) {
    alerts.push({
      severity: "info",
      code: "open_feedback_backlog",
      title: "待分诊反馈积压",
      detail: `当前 open 反馈 ${n(openCount.rows[0]?.n)} 条（阈值 > 20）`,
    });
  }
  const docs = documentSummary.rows[0]!;
  if (n(docs.pending_review) > 0) {
    alerts.push({
      severity: "info",
      code: "pending_review_docs",
      title: "有文档等待质量复核",
      detail: `${n(docs.pending_review)} 篇文档处于 quality_review，复核前不会进入检索。`,
    });
  }

  return {
    generated_at: new Date().toISOString(),
    range: {
      key: range,
      days,
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: "Asia/Shanghai",
    },
    tenant,
    queries: {
      total: queryTotal,
      active_principals: n(qs.active_principals),
      by_route: byRoute,
      by_mode: byMode,
      refusal_rate: rate(byMode.refusal, queryTotal),
      degraded_rate: rate(byMode.degraded, queryTotal),
      average_evidence: Number(n(qs.avg_evidence).toFixed(2)),
      average_claims: Number(n(qs.avg_claims).toFixed(2)),
      dropped_claims: n(qs.dropped_claims),
      p50_ms: nullable(qs.p50),
      p95_ms: nullable(qs.p95),
      p99_ms: nullable(qs.p99),
    },
    feedback: {
      total: feedbackTotal,
      by_status: byStatus,
      by_type: byType,
      negative_rate: rate(byType.not_helpful + byType.outdated, feedbackTotal),
      open_count: n(openCount.rows[0]?.n),
      recent_open: recentOpenRows.rows.map((row) => ({
        feedback_id: row.id,
        feedback_type: row.feedback_type,
        query_mode: row.query_mode,
        created_at: new Date(row.created_at).toISOString(),
      })),
    },
    eval: {
      total_runs: runs.length,
      pass_rate: passRate,
      latest,
      by_case_set: byCaseSet,
      trend: [...runs]
        .slice(0, 20)
        .reverse()
        .map((run) => ({
          run_id: run.run_id,
          case_set_name: run.case_set_name,
          provider: run.provider,
          status: run.status,
          created_at: run.created_at,
          recallAt5: run.totals?.recallAt5 ?? null,
          answerCorrect: run.totals?.answerCorrect ?? null,
          refusalCorrect: run.totals?.refusalCorrect ?? null,
          citationOpenRate: run.totals?.citationOpenRate ?? null,
          p95Ms: run.totals?.p95Ms ?? null,
        })),
    },
    documents: {
      total: n(docs.total),
      published: n(docs.published),
      pending_review: n(docs.pending_review),
      failed: n(docs.failed),
    },
    alerts,
    definitions: {
      recall_at_5:
        "Recall@5：带 gold 的用例中，gold 块进入重排后 Top-5 的比例。",
      answer_correct:
        "答案正确率：真实 provider 下 expected facts 全覆盖且 must_not 未命中的比例（确定性判定，非 LLM Judge）。",
      refusal_correct:
        "拒答正确率：expect_mode=refusal 的用例中，系统以 refusal 模式作答的比例。",
      negative_rate: "负反馈率：（not_helpful + outdated）/ 全部反馈。",
      alert_thresholds:
        "告警阈值：拒答率 > 50%（样本≥10）、降级率 > 10%（样本≥10）、负反馈率 > 30%（样本≥5）、待分诊 > 20、评测回退 > 0.05。",
      timezone: "时间范围按 Asia/Shanghai 自然日统计。",
    },
  };
}
