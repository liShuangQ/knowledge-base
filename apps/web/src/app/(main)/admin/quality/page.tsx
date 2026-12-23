/**
 * 质量运营看板（kb-admin）：评测趋势/回归、在线查询质量、反馈分诊与文档质量。
 * 页面只做展示；聚合口径与租户边界由 /admin/quality/overview 服务端裁决。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatTime } from "@/lib/format";
import { FEEDBACK_TYPE_LABELS } from "@/lib/constants";
import { METRICS_RANGE_LABELS, type MetricsRangeKey } from "@/lib/metrics";
import type { QualityOverviewView } from "@/lib/types";
import {
  MetricsTrendChart,
  type ChartPoint,
} from "@/components/MetricsTrendChart";
import { ApiErrorState, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";
export const metadata = { title: "质量运营 · 企业知识库" };

const RANGE_KEYS = Object.keys(METRICS_RANGE_LABELS) as MetricsRangeKey[];

function pct(value: number | null | undefined): string {
  return value === null || value === undefined
    ? "-"
    : `${(value * 100).toFixed(1)}%`;
}

function delta(value: number | null | undefined, isMs = false): string {
  if (value === null || value === undefined) return "—";
  const sign = value > 0 ? "+" : "";
  return isMs
    ? `${sign}${Math.round(value)}ms`
    : `${sign}${(value * 100).toFixed(1)}pp`;
}

function deltaTone(value: number | null | undefined, invert = false): string {
  if (value === null || value === undefined || value === 0) return "muted";
  const good = invert ? value < 0 : value > 0;
  return good ? "ok" : "danger";
}

function MetricCard({
  label,
  value,
  detail,
  tone,
}: {
  label: string;
  value: string;
  detail?: string;
  tone?: "warn" | "ok";
}) {
  return (
    <div className={`metric-card${tone ? ` ${tone}` : ""}`}>
      <span className="metric-card-label">{label}</span>
      <strong className="metric-card-value">{value}</strong>
      {detail ? <span className="metric-card-detail">{detail}</span> : null}
    </div>
  );
}

export default async function QualityPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; tenant_id?: string }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const range: MetricsRangeKey = RANGE_KEYS.includes(
    params.range as MetricsRangeKey,
  )
    ? (params.range as MetricsRangeKey)
    : "7d";
  const requestedTenant = params.tenant_id?.trim() || undefined;
  const isPlatform = session.me?.roles?.includes("kb-platform") ?? false;

  try {
    const qs = new URLSearchParams({ range });
    if (requestedTenant && isPlatform) qs.set("tenant_id", requestedTenant);
    const data = await apiJson<QualityOverviewView>(
      `/admin/quality/overview?${qs.toString()}`,
      { token: session.access_token },
    );
    const latest = data.eval.latest;
    const latestTotals = latest?.totals ?? null;
    const latestSet = latest
      ? data.eval.by_case_set.find((s) => s.case_set_id === latest.case_set_id)
      : null;
    const recallPoints: ChartPoint[] = data.eval.trend
      .filter((p) => p.recallAt5 !== null)
      .map((p) => ({
        label: formatTime(p.created_at).slice(5, 16),
        value: Math.round((p.recallAt5 ?? 0) * 1000) / 10,
      }));
    const answerPoints: ChartPoint[] = data.eval.trend
      .filter((p) => p.answerCorrect !== null)
      .map((p) => ({
        label: formatTime(p.created_at).slice(5, 16),
        value: Math.round((p.answerCorrect ?? 0) * 1000) / 10,
      }));
    const latencyPoints: ChartPoint[] = data.eval.trend
      .filter((p) => p.p95Ms !== null)
      .map((p) => ({
        label: formatTime(p.created_at).slice(5, 16),
        value: Math.round(p.p95Ms ?? 0),
      }));
    const rangeHref = (key: MetricsRangeKey) => {
      const h = new URLSearchParams({ range: key });
      if (requestedTenant && isPlatform) h.set("tenant_id", requestedTenant);
      return `/admin/quality?${h.toString()}`;
    };

    return (
      <div>
        <div className="page-head split">
          <div>
            <h1 className="page-title">质量运营</h1>
            <p className="page-sub">
              评测趋势、在线查询质量、反馈分诊与知识库健康度 ·
              仅聚合指标，不展示问题与答案原文
            </p>
          </div>
          <div className="metrics-range" aria-label="时间范围">
            {RANGE_KEYS.map((key) => (
              <a
                key={key}
                href={rangeHref(key)}
                className={key === range ? "active" : undefined}
              >
                {METRICS_RANGE_LABELS[key]}
              </a>
            ))}
          </div>
        </div>

        <div className="card">
          <div className="kv">
            <span>
              <span className="k">租户：</span>
              <span>
                {data.tenant.name}{" "}
                <span className="mono muted">{data.tenant.tenant_id}</span>
              </span>
            </span>
            <span>
              <span className="k">统计窗口：</span>
              {formatTime(data.range.from)} → {formatTime(data.range.to)}
            </span>
            <span>
              <span className="k">快捷入口：</span>
              <span>
                <Link href="/admin/eval">评测中心</Link> ·{" "}
                <Link href="/admin/feedback">反馈队列</Link> ·{" "}
                <Link href="/admin/metrics">运营指标</Link>
              </span>
            </span>
          </div>
        </div>

        {data.alerts.length > 0 ? (
          <div className="card">
            <h2 className="card-title">
              待关注
              <span className="hint">{data.alerts.length} 条确定性告警</span>
            </h2>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {data.alerts.map((a) => (
                <li key={a.code} style={{ marginBottom: 6 }}>
                  <span
                    className={`badge ${a.severity === "warn" ? "warn" : "muted"}`}
                  >
                    {a.severity === "warn" ? "需关注" : "提示"}
                  </span>{" "}
                  <strong>{a.title}</strong>
                  <span className="muted"> — {a.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="metrics-grid">
          <MetricCard
            label="最近评测状态"
            value={latest ? latest.status : "—"}
            detail={
              latest
                ? `${latest.case_set_name} · ${latest.provider} · ${formatTime(latest.created_at)}`
                : "尚未运行评测"
            }
            tone={
              latest?.status === "passed" ? "ok" : latest ? "warn" : undefined
            }
          />
          <MetricCard
            label="Recall@5"
            value={pct(latestTotals?.recallAt5)}
            detail={
              latestSet?.delta
                ? `较上次 ${delta(latestSet.delta.recallAt5)}`
                : "暂无上次对比"
            }
          />
          <MetricCard
            label="答案正确率"
            value={pct(latestTotals?.answerCorrect)}
            detail={
              latestSet?.delta
                ? `较上次 ${delta(latestSet.delta.answerCorrect)}`
                : "真实 provider 才有语义判定"
            }
          />
          <MetricCard
            label="拒答正确率"
            value={pct(latestTotals?.refusalCorrect)}
            detail={
              latestSet?.delta
                ? `较上次 ${delta(latestSet.delta.refusalCorrect)}`
                : "expect_mode=refusal 切片"
            }
          />
          <MetricCard
            label="引用可打开 / 安全"
            value={latestTotals ? pct(latestTotals.citationOpenRate) : "—"}
            detail={
              latestTotals
                ? `泄露 ${latestTotals.leaks} · 注入/must_not ${latestTotals.injectionLeaks}`
                : "—"
            }
            tone={
              latestTotals &&
              (latestTotals.citationOpenRate < 1 ||
                latestTotals.leaks > 0 ||
                latestTotals.injectionLeaks > 0)
                ? "warn"
                : "ok"
            }
          />
          <MetricCard
            label="在线查询 P95"
            value={
              data.queries.p95_ms === null
                ? "—"
                : `${Math.round(data.queries.p95_ms)} ms`
            }
            detail={`近 ${data.range.days} 天 ${data.queries.total.toLocaleString()} 次查询`}
            tone={
              data.queries.p95_ms !== null && data.queries.p95_ms > 5000
                ? "warn"
                : undefined
            }
          />
          <MetricCard
            label="待分诊反馈"
            value={data.feedback.open_count.toLocaleString()}
            detail={`负反馈率 ${pct(data.feedback.negative_rate)} · 已入库 ${data.feedback.by_status.promoted}`}
            tone={data.feedback.open_count > 20 ? "warn" : undefined}
          />
          <MetricCard
            label="文档质量"
            value={`${data.documents.published} 已发布`}
            detail={`待复核 ${data.documents.pending_review} · 失败 ${data.documents.failed}`}
            tone={data.documents.failed > 0 ? "warn" : undefined}
          />
        </div>

        <div className="metrics-chart-grid">
          <MetricsTrendChart
            title="评测 Recall@5 趋势"
            subtitle="最近 20 次评测运行（%）"
            points={recallPoints}
          />
          <MetricsTrendChart
            title="评测答案正确率趋势"
            subtitle="真实 provider 运行（%）"
            points={answerPoints}
            accent="var(--ok)"
          />
          <MetricsTrendChart
            title="评测 P95 延迟趋势"
            subtitle="单次运行 P95（ms）"
            points={latencyPoints}
            accent="var(--color-cyan)"
          />
        </div>

        <div className="card">
          <h2 className="card-title">
            用例集最近结果
            <span className="hint">同用例集最近两次运行对比</span>
          </h2>
          {data.eval.by_case_set.length === 0 ? (
            <EmptyState
              title="暂无评测运行"
              hint="到评测中心触发一次运行后，这里会出现基线。"
            />
          ) : (
            <div className="table-scroll">
              <table className="table table-wide">
                <thead>
                  <tr>
                    <th>用例集</th>
                    <th>最近状态</th>
                    <th>Recall@5</th>
                    <th>答案正确率</th>
                    <th>拒答正确率</th>
                    <th>引用可打开</th>
                    <th>P95</th>
                    <th>较上次</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.eval.by_case_set.map((s) => (
                    <tr key={s.case_set_id}>
                      <td>
                        {s.name}
                        <span className="hint"> · {s.latest.provider}</span>
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            s.latest.status === "passed"
                              ? "ok"
                              : s.latest.status === "failed" ||
                                  s.latest.status === "error"
                                ? "danger"
                                : "muted"
                          }`}
                        >
                          {s.latest.status}
                        </span>
                      </td>
                      <td className="mono">
                        {pct(s.latest.totals?.recallAt5)}
                      </td>
                      <td className="mono">
                        {pct(s.latest.totals?.answerCorrect)}
                      </td>
                      <td className="mono">
                        {pct(s.latest.totals?.refusalCorrect)}
                      </td>
                      <td className="mono">
                        {pct(s.latest.totals?.citationOpenRate)}
                      </td>
                      <td className="mono">
                        {s.latest.totals
                          ? `${Math.round(s.latest.totals.p95Ms)}ms`
                          : "—"}
                      </td>
                      <td className="mono">
                        <span
                          className={`badge ${deltaTone(s.delta?.recallAt5)}`}
                        >
                          R@5 {delta(s.delta?.recallAt5)}
                        </span>{" "}
                        <span
                          className={`badge ${deltaTone(s.delta?.answerCorrect)}`}
                        >
                          Ans {delta(s.delta?.answerCorrect)}
                        </span>{" "}
                        <span
                          className={`badge ${deltaTone(s.delta?.p95Ms, true)}`}
                        >
                          P95 {delta(s.delta?.p95Ms, true)}
                        </span>
                      </td>
                      <td>
                        <Link
                          className="btn ghost"
                          href={`/admin/eval/runs/${encodeURIComponent(s.latest.run_id)}`}
                        >
                          详情
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {latest?.slices && latest.slices.length > 0 ? (
          <div className="card">
            <h2 className="card-title">
              最近一次评测分切片
              <span className="hint">{latest.case_set_name}</span>
            </h2>
            <div className="table-scroll table-scroll-y">
              <table className="table">
                <thead>
                  <tr>
                    <th>切片</th>
                    <th>n</th>
                    <th>Recall@5</th>
                    <th>答案正确率</th>
                    <th>拒答正确率</th>
                    <th>P95</th>
                  </tr>
                </thead>
                <tbody>
                  {latest.slices.map((s) => (
                    <tr key={s.slice}>
                      <td>{s.slice}</td>
                      <td>{s.n}</td>
                      <td className="mono">{pct(s.recallAt5)}</td>
                      <td className="mono">{pct(s.answerCorrect)}</td>
                      <td className="mono">{pct(s.refusalCorrect)}</td>
                      <td className="mono">{Math.round(s.p95Ms)}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        <div className="metrics-detail-grid">
          <div className="card">
            <h2 className="card-title">
              在线查询质量
              <span className="hint">近 {data.range.days} 天</span>
            </h2>
            <div className="metrics-breakdown">
              <div className="metric-row">
                <span>查询总量</span>
                <strong>{data.queries.total.toLocaleString()}</strong>
                <span className="muted">
                  活跃主体 {data.queries.active_principals}
                </span>
              </div>
              <div className="metric-row">
                <span>正常 / 部分 / 拒答 / 降级</span>
                <strong>
                  {data.queries.by_mode.answer} / {data.queries.by_mode.partial}{" "}
                  / {data.queries.by_mode.refusal} /{" "}
                  {data.queries.by_mode.degraded}
                </strong>
                <span className="muted">
                  拒答 {pct(data.queries.refusal_rate)} · 降级{" "}
                  {pct(data.queries.degraded_rate)}
                </span>
              </div>
              <div className="metric-row">
                <span>平均证据 / 平均 claim</span>
                <strong>
                  {data.queries.average_evidence} /{" "}
                  {data.queries.average_claims}
                </strong>
                <span className="muted">
                  丢弃 claim {data.queries.dropped_claims}
                </span>
              </div>
              <div className="metric-row">
                <span>延迟 P50 / P95 / P99</span>
                <strong className="mono">
                  {data.queries.p50_ms === null
                    ? "—"
                    : Math.round(data.queries.p50_ms)}{" "}
                  /{" "}
                  {data.queries.p95_ms === null
                    ? "—"
                    : Math.round(data.queries.p95_ms)}{" "}
                  /{" "}
                  {data.queries.p99_ms === null
                    ? "—"
                    : Math.round(data.queries.p99_ms)}{" "}
                  ms
                </strong>
              </div>
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">
              反馈分诊
              <span className="hint">
                近 {data.range.days} 天分诊状态；当前待处理{" "}
                {data.feedback.open_count} 条
              </span>
            </h2>
            <div className="metrics-breakdown">
              <div className="metric-row">
                <span>待处理 / 已解决 / 已忽略 / 已入库</span>
                <strong>
                  {data.feedback.by_status.open} /{" "}
                  {data.feedback.by_status.resolved} /{" "}
                  {data.feedback.by_status.dismissed} /{" "}
                  {data.feedback.by_status.promoted}
                </strong>
              </div>
              <div className="metric-row">
                <span>有帮助 / 没帮助 / 过时</span>
                <strong>
                  {data.feedback.by_type.helpful} /{" "}
                  {data.feedback.by_type.not_helpful} /{" "}
                  {data.feedback.by_type.outdated}
                </strong>
                <span className="muted">
                  负反馈率 {pct(data.feedback.negative_rate)}
                </span>
              </div>
            </div>
            {data.feedback.recent_open.length > 0 ? (
              <ul style={{ marginBottom: 0, paddingLeft: 20 }}>
                {data.feedback.recent_open.map((f) => (
                  <li key={f.feedback_id} style={{ marginBottom: 4 }}>
                    <span className="badge muted">
                      {FEEDBACK_TYPE_LABELS[f.feedback_type] ?? f.feedback_type}
                    </span>{" "}
                    <span className="badge muted">{f.query_mode}</span>{" "}
                    <span className="mono muted">
                      {f.feedback_id.slice(0, 12)}…
                    </span>{" "}
                    <span className="muted">{formatTime(f.created_at)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">暂无待处理反馈。</p>
            )}
            <p style={{ marginBottom: 0 }}>
              <Link href="/admin/feedback" className="btn ghost">
                去反馈队列处理 →
              </Link>
            </p>
          </div>

          <div className="card">
            <h2 className="card-title">
              口径说明
              <span className="hint">告警阈值可复核</span>
            </h2>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {Object.entries(data.definitions).map(([k, v]) => (
                <li key={k} style={{ marginBottom: 6 }}>
                  <span className="mono">{k}</span>：{v}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={err.code} message={err.message} />;
    }
    throw err;
  }
}
