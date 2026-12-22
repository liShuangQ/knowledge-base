export const METRICS_RANGE_LABELS = {
  "1d": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
  "90d": "近 90 天",
} as const;

export type MetricsRangeKey = keyof typeof METRICS_RANGE_LABELS;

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

export interface MetricsOverviewView {
  generated_at: string;
  range: {
    key: MetricsRangeKey;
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
    by_route: { exact: number; semantic: number; agent: number };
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
    by_type: { helpful: number; not_helpful: number; outdated: number };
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
    spaces: {
      space_id: string;
      name: string;
      is_default: boolean;
      documents: number;
      storage_bytes: number;
    }[];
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
