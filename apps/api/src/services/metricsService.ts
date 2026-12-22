/**
 * 产品化运营指标（仅聚合计数/状态/字节/时间，不返回问题、答案、证据或用户明细）。
 *
 * 权限边界由路由层裁决：
 * - kb-admin：固定查看本租户；
 * - kb-platform：可查看本租户或显式切换其他租户；不提供跨租户混合汇总，
 *   避免把多个租户的数据混进同一口径。
 */
import type { Pool } from "pg";

export const METRICS_RANGES = ["1d", "7d", "30d", "90d"] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number];

const RANGE_DAYS: Record<MetricsRange, number> = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export class MetricsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetricsValidationError";
  }
}

export interface MetricsTrendPoint {
  bucket: string;
  queries: number;
  answered: number;
  partial: number;
  refused: number;
  degraded: number;
  active_principals: number;
  feedback: number;
  documents_created: number;
}

export interface SpaceMetricsItem {
  space_id: string;
  name: string;
  is_default: boolean;
  documents: number;
  storage_bytes: number;
}

export interface MetricsOverview {
  generated_at: string;
  range: {
    key: MetricsRange;
    days: number;
    from: string;
    to: string;
    timezone: "Asia/Shanghai";
  };
  tenant: {
    tenant_id: string;
    name: string;
    status: string;
  };
  queries: {
    total: number;
    active_principals: number;
    by_route: {
      exact: number;
      semantic: number;
      agent: number;
    };
    by_mode: {
      answer: number;
      partial: number;
      refusal: number;
      degraded: number;
    };
    average_evidence: number;
    average_claims: number;
    dropped_claims: number;
    trend: MetricsTrendPoint[];
  };
  feedback: {
    total: number;
    queries_with_feedback: number;
    by_type: {
      helpful: number;
      not_helpful: number;
      outdated: number;
    };
    trend: { bucket: string; total: number }[];
  };
  documents: {
    total: number;
    published: number;
    pending_review: number;
    failed: number;
    created_in_range: number;
    versions_in_range: number;
    storage_bytes: number;
    latest_status: Record<string, number>;
    spaces: SpaceMetricsItem[];
    trend: { bucket: string; created: number }[];
  };
  system: {
    jobs: {
      pending: number;
      running: number;
      succeeded: number;
      failed: number;
      dead: number;
    };
    outbox: {
      unprocessed: number;
      oldest_unprocessed_age_seconds: number;
    };
  };
  definitions: {
    active_principals: string;
    latest_status: string;
    storage_bytes: string;
  };
}

function parseRange(raw: string | undefined): MetricsRange {
  if (!raw) return "7d";
  if ((METRICS_RANGES as readonly string[]).includes(raw)) {
    return raw as MetricsRange;
  }
  throw new MetricsValidationError(
    `range 须为 ${METRICS_RANGES.join(" / ")} 之一`,
  );
}

function numberOrZero(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export async function getMetricsOverview(
  pool: Pool,
  input: { tenantId: string; range?: string; now?: Date },
): Promise<MetricsOverview> {
  const range = parseRange(input.range);
  const days = RANGE_DAYS[range];
  const now = input.now ?? new Date();
  const to = new Date(now.getTime());
  const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const tenantResult = await pool.query<{
    tenant_id: string;
    name: string;
    status: string;
  }>(
    `SELECT tenant_id, name, status
       FROM tenant
      WHERE tenant_id = $1`,
    [input.tenantId],
  );
  const tenant = tenantResult.rows[0] ?? {
    tenant_id: input.tenantId,
    name: input.tenantId,
    status: "unknown",
  };

  const [
    querySummary,
    routeRows,
    modeRows,
    queryTrendRows,
    feedbackSummary,
    feedbackTypeRows,
    feedbackTrendRows,
    documentSummary,
    statusRows,
    spaceRows,
    documentTrendRows,
    jobRows,
    outboxRows,
  ] = await Promise.all([
    pool.query<{
      total: string;
      active_principals: string;
      avg_evidence: string;
      avg_claims: string;
      dropped_claims: string;
    }>(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT principal_id) AS active_principals,
              COALESCE(AVG(evidence_count), 0) AS avg_evidence,
              COALESCE(AVG(claim_count), 0) AS avg_claims,
              COALESCE(SUM(dropped_claims), 0) AS dropped_claims
         FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3`,
      [input.tenantId, from, to],
    ),
    pool.query<{ route: string; n: string }>(
      `SELECT route, COUNT(*) AS n
         FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY route`,
      [input.tenantId, from, to],
    ),
    pool.query<{ mode: string; n: string }>(
      `SELECT mode, COUNT(*) AS n
         FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY mode`,
      [input.tenantId, from, to],
    ),
    pool.query<{
      bucket: string;
      queries: string;
      answered: string;
      partial: string;
      refused: string;
      degraded: string;
      active_principals: string;
    }>(
      `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai'),
                      'YYYY-MM-DD') AS bucket,
              COUNT(*) AS queries,
              COUNT(*) FILTER (WHERE mode = 'answer') AS answered,
              COUNT(*) FILTER (WHERE mode = 'partial') AS partial,
              COUNT(*) FILTER (WHERE mode = 'refusal') AS refused,
              COUNT(*) FILTER (WHERE mode = 'degraded') AS degraded,
              COUNT(DISTINCT principal_id) AS active_principals
         FROM query_run
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY 1
        ORDER BY 1`,
      [input.tenantId, from, to],
    ),
    pool.query<{ total: string; queries_with_feedback: string }>(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT query_id) AS queries_with_feedback
         FROM feedback
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3`,
      [input.tenantId, from, to],
    ),
    pool.query<{ feedback_type: string; n: string }>(
      `SELECT feedback_type, COUNT(*) AS n
         FROM feedback
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY feedback_type`,
      [input.tenantId, from, to],
    ),
    pool.query<{ bucket: string; total: string }>(
      `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai'),
                      'YYYY-MM-DD') AS bucket,
              COUNT(*) AS total
         FROM feedback
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY 1
        ORDER BY 1`,
      [input.tenantId, from, to],
    ),
    pool.query<{
      total: string;
      published: string;
      created_in_range: string;
      versions_in_range: string;
      storage_bytes: string;
    }>(
      `SELECT (SELECT COUNT(*) FROM source_document WHERE tenant_id = $1) AS total,
              (SELECT COUNT(*)
                 FROM source_document d
                 JOIN source_version v
                   ON v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
                  AND v.version_id = d.current_version_id
                WHERE d.tenant_id = $1 AND v.status = 'published') AS published,
              (SELECT COUNT(*) FROM source_document
                WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3)
                AS created_in_range,
              (SELECT COUNT(*) FROM source_version
                WHERE tenant_id = $1 AND recorded_at >= $2 AND recorded_at <= $3)
                AS versions_in_range,
              (SELECT COALESCE(SUM(size_bytes), 0) FROM source_version
                WHERE tenant_id = $1) AS storage_bytes`,
      [input.tenantId, from, to],
    ),
    pool.query<{ status: string; n: string }>(
      `SELECT latest.status, COUNT(*) AS n
         FROM source_document d
         LEFT JOIN LATERAL (
           SELECT v.status
             FROM source_version v
            WHERE v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
            ORDER BY v.recorded_at DESC, v.id DESC
            LIMIT 1
         ) latest ON true
        WHERE d.tenant_id = $1
        GROUP BY latest.status`,
      [input.tenantId],
    ),
    pool.query<{
      space_id: string;
      name: string;
      is_default: boolean;
      documents: string;
      storage_bytes: string;
    }>(
      `SELECT s.space_id, s.name, s.is_default,
              COUNT(DISTINCT d.doc_id) AS documents,
              COALESCE(SUM(v.size_bytes), 0) AS storage_bytes
         FROM space s
         LEFT JOIN source_document d
           ON d.tenant_id = s.tenant_id AND d.space_id = s.space_id
         LEFT JOIN source_version v
           ON v.tenant_id = d.tenant_id AND v.doc_id = d.doc_id
        WHERE s.tenant_id = $1
        GROUP BY s.space_id, s.name, s.is_default
        ORDER BY s.is_default DESC, s.name`,
      [input.tenantId],
    ),
    pool.query<{ bucket: string; created: string }>(
      `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai'),
                      'YYYY-MM-DD') AS bucket,
              COUNT(*) AS created
         FROM source_document
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY 1
        ORDER BY 1`,
      [input.tenantId, from, to],
    ),
    pool.query<{ status: string; n: string }>(
      `SELECT status, COUNT(*) AS n
         FROM job
        WHERE tenant_id = $1
        GROUP BY status`,
      [input.tenantId],
    ),
    pool.query<{ unprocessed: string; oldest_seconds: string }>(
      `SELECT COUNT(*) AS unprocessed,
              COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at))), 0)
                AS oldest_seconds
         FROM outbox
        WHERE tenant_id = $1 AND processed_at IS NULL`,
      [input.tenantId],
    ),
  ]);

  const querySummaryRow = querySummary.rows[0] ?? {
    total: "0",
    active_principals: "0",
    avg_evidence: "0",
    avg_claims: "0",
    dropped_claims: "0",
  };
  const byRoute = { exact: 0, semantic: 0, agent: 0 };
  for (const row of routeRows.rows) {
    if (
      row.route === "exact" ||
      row.route === "semantic" ||
      row.route === "agent"
    ) {
      byRoute[row.route] = numberOrZero(row.n);
    }
  }
  const byMode = { answer: 0, partial: 0, refusal: 0, degraded: 0 };
  for (const row of modeRows.rows) {
    if (
      row.mode === "answer" ||
      row.mode === "partial" ||
      row.mode === "refusal" ||
      row.mode === "degraded"
    ) {
      byMode[row.mode] = numberOrZero(row.n);
    }
  }
  const feedbackByType = { helpful: 0, not_helpful: 0, outdated: 0 };
  for (const row of feedbackTypeRows.rows) {
    if (
      row.feedback_type === "helpful" ||
      row.feedback_type === "not_helpful" ||
      row.feedback_type === "outdated"
    ) {
      feedbackByType[row.feedback_type] = numberOrZero(row.n);
    }
  }
  const latestStatus: Record<string, number> = {};
  for (const row of statusRows.rows) {
    latestStatus[row.status ?? "unknown"] = numberOrZero(row.n);
  }
  const jobs = { pending: 0, running: 0, succeeded: 0, failed: 0, dead: 0 };
  for (const row of jobRows.rows) {
    if (
      row.status === "pending" ||
      row.status === "running" ||
      row.status === "succeeded" ||
      row.status === "failed" ||
      row.status === "dead"
    ) {
      jobs[row.status] = numberOrZero(row.n);
    }
  }

  const queryTrend = queryTrendRows.rows.map<MetricsTrendPoint>((r) => ({
    bucket: r.bucket,
    queries: numberOrZero(r.queries),
    answered: numberOrZero(r.answered),
    partial: numberOrZero(r.partial),
    refused: numberOrZero(r.refused),
    degraded: numberOrZero(r.degraded),
    active_principals: numberOrZero(r.active_principals),
    feedback: 0,
    documents_created: 0,
  }));
  // 某天只有反馈或新建文档时也保留趋势点，避免图表把真实活动截掉。
  const trendByBucket = new Map(queryTrend.map((row) => [row.bucket, row]));
  for (const row of feedbackTrendRows.rows) {
    const current = trendByBucket.get(row.bucket);
    if (current) {
      current.feedback = numberOrZero(row.total);
    } else {
      const next: MetricsTrendPoint = {
        bucket: row.bucket,
        queries: 0,
        answered: 0,
        partial: 0,
        refused: 0,
        degraded: 0,
        active_principals: 0,
        feedback: numberOrZero(row.total),
        documents_created: 0,
      };
      queryTrend.push(next);
      trendByBucket.set(row.bucket, next);
    }
  }
  for (const row of documentTrendRows.rows) {
    const current = trendByBucket.get(row.bucket);
    if (current) {
      current.documents_created = numberOrZero(row.created);
    } else {
      const next: MetricsTrendPoint = {
        bucket: row.bucket,
        queries: 0,
        answered: 0,
        partial: 0,
        refused: 0,
        degraded: 0,
        active_principals: 0,
        feedback: 0,
        documents_created: numberOrZero(row.created),
      };
      queryTrend.push(next);
      trendByBucket.set(row.bucket, next);
    }
  }
  queryTrend.sort((a, b) => a.bucket.localeCompare(b.bucket));

  const docSummary = documentSummary.rows[0] ?? {
    total: "0",
    published: "0",
    created_in_range: "0",
    versions_in_range: "0",
    storage_bytes: "0",
  };
  const outbox = outboxRows.rows[0] ?? {
    unprocessed: "0",
    oldest_seconds: "0",
  };

  return {
    generated_at: to.toISOString(),
    range: {
      key: range,
      days,
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: "Asia/Shanghai",
    },
    tenant,
    queries: {
      total: numberOrZero(querySummaryRow.total),
      active_principals: numberOrZero(querySummaryRow.active_principals),
      by_route: byRoute,
      by_mode: byMode,
      average_evidence: Number(Number(querySummaryRow.avg_evidence).toFixed(2)),
      average_claims: Number(Number(querySummaryRow.avg_claims).toFixed(2)),
      dropped_claims: numberOrZero(querySummaryRow.dropped_claims),
      trend: queryTrend,
    },
    feedback: {
      total: numberOrZero(feedbackSummary.rows[0]?.total),
      queries_with_feedback: numberOrZero(
        feedbackSummary.rows[0]?.queries_with_feedback,
      ),
      by_type: feedbackByType,
      trend: feedbackTrendRows.rows.map((r) => ({
        bucket: r.bucket,
        total: numberOrZero(r.total),
      })),
    },
    documents: {
      total: numberOrZero(docSummary.total),
      published: numberOrZero(docSummary.published),
      pending_review: latestStatus["quality_review"] ?? 0,
      failed: latestStatus["failed"] ?? 0,
      created_in_range: numberOrZero(docSummary.created_in_range),
      versions_in_range: numberOrZero(docSummary.versions_in_range),
      storage_bytes: numberOrZero(docSummary.storage_bytes),
      latest_status: latestStatus,
      spaces: spaceRows.rows.map((r) => ({
        space_id: r.space_id,
        name: r.name,
        is_default: r.is_default,
        documents: numberOrZero(r.documents),
        storage_bytes: numberOrZero(r.storage_bytes),
      })),
      trend: documentTrendRows.rows.map((r) => ({
        bucket: r.bucket,
        created: numberOrZero(r.created),
      })),
    },
    system: {
      jobs,
      outbox: {
        unprocessed: numberOrZero(outbox.unprocessed),
        oldest_unprocessed_age_seconds: Math.max(
          0,
          Math.floor(numberOrZero(outbox.oldest_seconds)),
        ),
      },
    },
    definitions: {
      active_principals: "时间范围内至少发起过一次知识查询的去重主体数",
      latest_status: "每篇文档最后记录的一个版本状态（不区分历史版本）",
      storage_bytes: "当前租户全部版本文件字节数之和",
    },
  };
}
