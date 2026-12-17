/**
 * P1-11：Prometheus 文本解析与指标聚合（服务端/客户端通用纯函数）。
 * 与 API 内置看板（telemetry.ts DASHBOARD_HTML）同口径，供 web 运维页消费。
 * 只提取运维最关心的 8 个数：查询流量（简单/Agent）、5xx、PDP 拒绝、
 * 撤权传播、任务积压、降级、token 计量、P50/P95 延迟。
 */

interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface TelemetrySnapshotView {
  generatedAt: string;
  simpleQueries: number;
  agentQueries: number;
  http5xx: number;
  aclDenied: number;
  revocationPropagation: number;
  jobBacklog: number;
  degraded: number;
  tokensIn: number;
  tokensOut: number;
  p50: number | null;
  p95: number | null;
}

interface TraceSpanView {
  name: string;
  durationMs: number | null;
  status: string;
}

export interface TraceView {
  traceId: string;
  spans: TraceSpanView[];
}

export interface SnapshotPayload {
  generated_at: string;
  metrics: string;
  traces: { traceId: string; spans: TraceSpanView[] }[];
}

function parsePrometheus(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([a-z_0-9]+)(\{[^}]*\})?\s+(.+)$/);
    if (!m) continue;
    const labels: Record<string, string> = {};
    if (m[2]) {
      for (const part of m[2].slice(1, -1).split(",")) {
        const i = part.indexOf("=");
        labels[part.slice(0, i)] = part.slice(i + 2, -1);
      }
    }
    samples.push({ name: m[1] ?? "", labels, value: parseFloat(m[3] ?? "0") });
  }
  return samples;
}

function sum(
  samples: Sample[],
  name: string,
  filter?: (s: Sample) => boolean,
): number {
  return samples
    .filter((s) => s.name === name && (!filter || filter(s)))
    .reduce((a, s) => a + s.value, 0);
}

/** 直方图分位数（bucket 累计法，与内置看板同实现） */
function pctFromHist(
  samples: Sample[],
  name: string,
  p: number,
): number | null {
  const buckets = samples
    .filter((s) => s.name === `${name}_bucket` && s.labels.le !== "+Inf")
    .sort(
      (a, b) =>
        parseFloat(a.labels.le ?? "+Inf") - parseFloat(b.labels.le ?? "+Inf"),
    );
  const count = sum(samples, `${name}_count`);
  if (!count || buckets.length === 0) return null;
  const target = count * p;
  let acc = 0;
  for (const b of buckets) {
    acc += b.value;
    if (acc >= target) return parseFloat(b.labels.le ?? "+Inf");
  }
  return null;
}

/** snapshot 响应 → 运维指标视图（解析失败字段置 0/null，不抛错） */
export function toSnapshotView(
  payload: SnapshotPayload,
): TelemetrySnapshotView {
  const samples = parsePrometheus(payload.metrics ?? "");
  return {
    generatedAt: payload.generated_at,
    simpleQueries: sum(
      samples,
      "kb_query_requests_total",
      (s) => s.labels.route !== "agent",
    ),
    agentQueries: sum(
      samples,
      "kb_query_requests_total",
      (s) => s.labels.route === "agent",
    ),
    http5xx: sum(
      samples,
      "kb_http_requests_total",
      (s) => s.labels.status_class === "5xx",
    ),
    aclDenied: sum(samples, "kb_acl_denied_total"),
    revocationPropagation: sum(samples, "kb_revocation_propagation_total"),
    jobBacklog: sum(samples, "kb_job_backlog"),
    degraded: sum(samples, "kb_degraded_total"),
    tokensIn: sum(
      samples,
      "kb_generation_tokens_total",
      (s) => s.labels.direction === "input",
    ),
    tokensOut: sum(
      samples,
      "kb_generation_tokens_total",
      (s) => s.labels.direction === "output",
    ),
    p50: pctFromHist(samples, "kb_query_duration_seconds", 0.5),
    p95: pctFromHist(samples, "kb_query_duration_seconds", 0.95),
  };
}
