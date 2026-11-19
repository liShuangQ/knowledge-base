/**
 * Prometheus 文本格式指标注册表（设计 §14.1/§14.2，Step 12）。
 * 零依赖实现 Counter / Gauge / Histogram（含桶聚合与 sum/count），
 * render() 输出 exposition 文本（可直接被 Prometheus 抓取，也可被内置
 * 管理端看板轮询解析）。标签值做基本转义；指标语义全部为计数/耗时/存量，
 * 不承载任何内容字段（脱敏由构造保证）。
 */
export type LabelValues = Record<string, string | number | boolean>;

export function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function sortedLabels(labels: LabelValues): [string, string][] {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, String(v)] as [string, string]);
}

function labelString(pairs: [string, string][]): string {
  if (pairs.length === 0) return "";
  // 排序保证输出确定性（与构造顺序无关；le 惯例排前由字典序自然满足）
  const inner = [...pairs]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",");
  return `{${inner}}`;
}

export interface MetricFamily {
  name: string;
  help: string;
  type: "counter" | "gauge" | "histogram";
  samples: {
    labels: [string, string][];
    suffix: "" | "_bucket" | "_sum" | "_count";
    value: number;
    /** histogram 桶专属：le 标签已并入 labels */
  }[];
}

export class Registry {
  private readonly counters = new Map<string, Counter>();
  private readonly gauges = new Map<string, Gauge>();
  private readonly histograms = new Map<string, Histogram>();

  counter(name: string, help: string): Counter {
    let c = this.counters.get(name);
    if (!c) {
      c = new Counter(name, help);
      this.counters.set(name, c);
    }
    return c;
  }

  gauge(name: string, help: string): Gauge {
    let g = this.gauges.get(name);
    if (!g) {
      g = new Gauge(name, help);
      this.gauges.set(name, g);
    }
    return g;
  }

  histogram(name: string, help: string, buckets: number[]): Histogram {
    let h = this.histograms.get(name);
    if (!h) {
      h = new Histogram(
        name,
        help,
        [...buckets].sort((a, b) => a - b),
      );
      this.histograms.set(name, h);
    }
    return h;
  }

  /** Prometheus exposition 文本（每族按名称稳定排序，输出确定性） */
  render(): string {
    const lines: string[] = [];
    const families: MetricFamily[] = [
      ...[...this.counters.values()].map((c) => c.family()),
      ...[...this.gauges.values()].map((g) => g.family()),
      ...[...this.histograms.values()].map((h) => h.family()),
    ].sort((a, b) => a.name.localeCompare(b.name));
    for (const f of families) {
      lines.push(`# HELP ${f.name} ${f.help}`);
      lines.push(`# TYPE ${f.name} ${f.type}`);
      for (const s of f.samples) {
        lines.push(
          `${f.name}${s.suffix}${labelString(s.labels)} ${formatValue(s.value)}`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }
}

function formatValue(v: number): string {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 1e9) / 1e9);
}

export class Counter {
  private readonly values = new Map<string, number>();
  constructor(
    public readonly name: string,
    public readonly help: string,
  ) {}

  inc(labels: LabelValues = {}, by = 1): void {
    const key = JSON.stringify(sortedLabels(labels));
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  family(): MetricFamily {
    const samples: MetricFamily["samples"] = [];
    for (const [key, value] of [...this.values.entries()].sort()) {
      const labels = JSON.parse(key) as [string, string][];
      samples.push({ labels, suffix: "", value });
    }
    return { name: this.name, help: this.help, type: "counter", samples };
  }
}

export class Gauge {
  private readonly values = new Map<string, number>();
  constructor(
    public readonly name: string,
    public readonly help: string,
  ) {}

  set(labels: LabelValues, value: number): void {
    this.values.set(JSON.stringify(sortedLabels(labels)), value);
  }

  family(): MetricFamily {
    const samples: MetricFamily["samples"] = [];
    for (const [key, value] of [...this.values.entries()].sort()) {
      const labels = JSON.parse(key) as [string, string][];
      samples.push({ labels, suffix: "", value });
    }
    return { name: this.name, help: this.help, type: "gauge", samples };
  }
}

export class Histogram {
  private readonly series = new Map<
    string,
    {
      labels: [string, string][];
      buckets: [number, number][];
      sum: number;
      count: number;
    }
  >();

  constructor(
    public readonly name: string,
    public readonly help: string,
    public readonly bucketBounds: number[],
  ) {}

  observe(labels: LabelValues, value: number): void {
    const key = JSON.stringify(sortedLabels(labels));
    let s = this.series.get(key);
    if (!s) {
      s = {
        labels: sortedLabels(labels),
        buckets: this.bucketBounds.map((b) => [b, 0]),
        sum: 0,
        count: 0,
      };
      this.series.set(key, s);
    }
    s.sum += value;
    s.count += 1;
    for (const b of s.buckets) {
      if (value <= b[0]) b[1] += 1;
    }
  }

  family(): MetricFamily {
    const samples: MetricFamily["samples"] = [];
    for (const s of [...this.series.values()]) {
      for (const [bound, cumulative] of s.buckets) {
        samples.push({
          labels: [...s.labels, ["le", String(bound)]],
          suffix: "_bucket",
          value: cumulative,
        });
      }
      samples.push({
        labels: [...s.labels, ["le", "+Inf"]],
        suffix: "_bucket",
        value: s.count,
      });
      samples.push({ labels: s.labels, suffix: "_sum", value: s.sum });
      samples.push({ labels: s.labels, suffix: "_count", value: s.count });
    }
    return { name: this.name, help: this.help, type: "histogram", samples };
  }
}

/** 全局注册表（API 进程单例；测试可自建独立 Registry） */
export const registry = new Registry();

/** 惯用桶：秒级延迟（查询/索引/Agent） */
export const LATENCY_SECONDS_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];

// ---- Step 12 指标面（设计 §14.2：区分简单查询与 Agent 查询） ----
export const metrics = {
  queryRequests: registry.counter(
    "kb_query_requests_total",
    "查询请求总数（route 区分 exact/semantic/agent；mode 区分 answer/partial/refusal）",
  ),
  queryDuration: registry.histogram(
    "kb_query_duration_seconds",
    "查询端到端延迟（秒）",
    LATENCY_SECONDS_BUCKETS,
  ),
  queryErrors: registry.counter(
    "kb_query_errors_total",
    "查询失败数（status_class 区分 4xx/5xx）",
  ),
  degraded: registry.counter(
    "kb_degraded_total",
    "降级计数（kind 区分 rerank_degraded/agent_degraded）",
  ),
  indexJobs: registry.counter(
    "kb_index_jobs_total",
    "索引/摄入任务计数（type 区分 scan/index_version/apply_tombstone/reindex_doc_acl/rebuild/wiki_*；status 区分 ok/failed）",
  ),
  jobBacklog: registry.gauge("kb_job_backlog", "任务积压存量（type 分维度）"),
  revocations: registry.counter(
    "kb_revocation_propagation_total",
    "撤权/删除传播计数（kind 区分 acl_replaced/tombstone/retire；invalidate_tenant 为缓存兜底广播）",
  ),
  aclDenied: registry.counter(
    "kb_acl_denied_total",
    "PDP 拒绝数（查询期候选复核 + 证据打开复核）",
  ),
  generationTokens: registry.counter(
    "kb_generation_tokens_total",
    "生成 token 计量（direction 区分 input/output；model 为提供方模型名）",
  ),
  agentCost: registry.counter(
    "kb_agent_cost_estimate_usd_total",
    "Agent 成本估算累计（美元）",
  ),
  securityAudit: registry.counter(
    "kb_security_audit_events_total",
    "安全审计事件计数（action 区分；不含内容）",
  ),
  cacheHits: registry.counter(
    "kb_query_cache_hits_total",
    "安全查询缓存命中数",
  ),
  httpRequests: registry.counter(
    "kb_http_requests_total",
    "HTTP 请求数（route 为路由模式而非原始路径；status_class 区分 2xx/4xx/5xx）",
  ),
  httpDuration: registry.histogram(
    "kb_http_duration_seconds",
    "HTTP 响应延迟（秒；Fastify elapsedTime）",
    LATENCY_SECONDS_BUCKETS,
  ),
};
