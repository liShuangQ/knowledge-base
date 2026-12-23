/**
 * 运营指标（kb-admin）：查询/反馈/文档/系统健康的真实聚合。
 * 页面只做展示；权限、租户边界和聚合口径由服务端裁决。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatBytes, formatTime } from "@/lib/format";
import {
  METRICS_RANGE_LABELS,
  type MetricsOverviewView,
  type MetricsRangeKey,
} from "@/lib/metrics";
import {
  MetricsTrendChart,
  type ChartPoint,
} from "@/components/MetricsTrendChart";
import { ApiErrorState, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

interface SearchParams {
  range?: string;
  tenant_id?: string;
}

const RANGE_KEYS = Object.keys(METRICS_RANGE_LABELS) as MetricsRangeKey[];

function isRange(value: string | undefined): value is MetricsRangeKey {
  return Boolean(value && RANGE_KEYS.includes(value as MetricsRangeKey));
}

function pct(value: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((value / total) * 1000) / 10}%`;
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

export default async function MetricsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const range: MetricsRangeKey = isRange(params.range) ? params.range : "7d";
  const requestedTenant = params.tenant_id?.trim() || undefined;
  const isPlatform = session.me?.roles?.includes("kb-platform") ?? false;

  try {
    const qs = new URLSearchParams({ range });
    if (requestedTenant && isPlatform) qs.set("tenant_id", requestedTenant);
    const [data, tenants] = await Promise.all([
      apiJson<MetricsOverviewView>(`/admin/metrics/overview?${qs.toString()}`, {
        token: session.access_token,
      }),
      isPlatform
        ? apiJson<{
            items: {
              tenant_id: string;
              name: string;
              status: string;
              used_files: number;
            }[];
          }>("/admin/platform/tenants", { token: session.access_token }).catch(
            () => null,
          )
        : Promise.resolve(null),
    ]);

    const queryPoints: ChartPoint[] = data.queries.trend.map((p) => ({
      label: p.bucket,
      value: p.queries,
    }));
    const feedbackPoints: ChartPoint[] = data.feedback.trend.map((p) => ({
      label: p.bucket,
      value: p.total,
    }));
    const docPoints: ChartPoint[] = data.documents.trend.map((p) => ({
      label: p.bucket,
      value: p.created,
    }));
    const allTenants =
      tenants?.items.filter(
        (t) =>
          t.used_files > 0 ||
          t.status !== "active" ||
          t.tenant_id === session.me?.tenant_id ||
          t.tenant_id === data.tenant.tenant_id,
      ) ?? [];
    const tenantOptions = allTenants.slice(0, 50);
    const tenantHref = (id?: string) => {
      const h = new URLSearchParams({ range });
      if (id) h.set("tenant_id", id);
      return `/admin/metrics?${h.toString()}`;
    };
    const activeSpaces = data.documents.spaces
      .filter((s) => s.documents > 0 || s.storage_bytes > 0)
      .sort(
        (a, b) =>
          b.documents - a.documents || b.storage_bytes - a.storage_bytes,
      );
    const emptySpaceCount = data.documents.spaces.length - activeSpaces.length;

    return (
      <div>
        <div className="page-head split">
          <div>
            <h1 className="page-title">运营指标</h1>
            <p className="page-sub">
              查询、反馈与知识库使用情况 · 仅聚合计数，不展示问题与答案内容
            </p>
          </div>
          <div className="metrics-range" aria-label="时间范围">
            {RANGE_KEYS.map((key) => (
              <a
                key={key}
                href={(() => {
                  const h = new URLSearchParams({ range: key });
                  if (requestedTenant && isPlatform)
                    h.set("tenant_id", requestedTenant);
                  return `/admin/metrics?${h.toString()}`;
                })()}
                className={key === range ? "active" : undefined}
              >
                {METRICS_RANGE_LABELS[key]}
              </a>
            ))}
          </div>
        </div>

        {isPlatform ? (
          <div className="card metrics-tenant-bar">
            <div>
              <strong>{data.tenant.name}</strong>
              <span className="mono muted"> {data.tenant.tenant_id}</span>
            </div>
            <form
              className="metrics-tenant-switch"
              method="get"
              action="/admin/metrics"
            >
              <input type="hidden" name="range" value={range} />
              <label htmlFor="metrics-tenant">平台视图：切换租户</label>
              <select
                id="metrics-tenant"
                name="tenant_id"
                defaultValue={data.tenant.tenant_id}
              >
                <option value={session.me?.tenant_id}>
                  当前登录租户（{session.me?.tenant_id}）
                </option>
                {tenantOptions.map((t) => (
                  <option key={t.tenant_id} value={t.tenant_id}>
                    {t.name}（{t.tenant_id}）
                  </option>
                ))}
              </select>
              <button className="btn small" type="submit">
                切换
              </button>
            </form>
            <div className="metrics-tenant-links">
              <Link
                href={tenantHref()}
                className={
                  data.tenant.tenant_id === session.me?.tenant_id
                    ? "active"
                    : undefined
                }
              >
                当前登录租户
              </Link>
            </div>
          </div>
        ) : null}

        <div className="metrics-grid">
          <MetricCard
            label="查询总量"
            value={data.queries.total.toLocaleString()}
            detail={`${data.range.days} 天 · 活跃主体 ${data.queries.active_principals.toLocaleString()}`}
          />
          <MetricCard
            label="正常回答"
            value={pct(data.queries.by_mode.answer, data.queries.total)}
            detail={`${data.queries.by_mode.answer.toLocaleString()} 次`}
            tone="ok"
          />
          <MetricCard
            label="部分 / 拒答 / 降级"
            value={`${data.queries.by_mode.partial} / ${data.queries.by_mode.refusal} / ${data.queries.by_mode.degraded}`}
            detail="模式分布"
            tone={data.queries.by_mode.degraded > 0 ? "warn" : undefined}
          />
          <MetricCard
            label="反馈总量"
            value={data.feedback.total.toLocaleString()}
            detail={`${data.feedback.queries_with_feedback.toLocaleString()} 条查询有反馈`}
          />
          <MetricCard
            label="文档总数"
            value={data.documents.total.toLocaleString()}
            detail={`已发布 ${data.documents.published.toLocaleString()} · 区间新建 ${data.documents.created_in_range.toLocaleString()}`}
          />
          <MetricCard
            label="存储用量"
            value={formatBytes(data.documents.storage_bytes)}
            detail={`${data.documents.spaces.length} 个空间 · 全部版本合计`}
          />
          <MetricCard
            label="待复核 / 失败"
            value={`${data.documents.pending_review} / ${data.documents.failed}`}
            detail="按各文档最新版本统计"
            tone={data.documents.failed > 0 ? "warn" : undefined}
          />
          <MetricCard
            label="任务告警"
            value={`${data.system.jobs.failed + data.system.jobs.dead} 失败/死信`}
            detail={`待处理 ${data.system.jobs.pending.toLocaleString()} · outbox 待分发 ${data.system.outbox.unprocessed.toLocaleString()}`}
            tone={
              data.system.jobs.dead > 0 || data.system.outbox.unprocessed > 10
                ? "warn"
                : undefined
            }
          />
        </div>

        <div className="metrics-chart-grid">
          <MetricsTrendChart
            title="查询趋势"
            subtitle={`${data.range.days} 天 · 每日查询量`}
            points={queryPoints}
          />
          <MetricsTrendChart
            title="反馈趋势"
            subtitle="每日反馈总量"
            points={feedbackPoints}
            accent="var(--color-cyan)"
          />
          <MetricsTrendChart
            title="文档新增趋势"
            subtitle="每日新建文档数"
            points={docPoints}
            accent="var(--ok)"
          />
        </div>

        <div className="metrics-detail-grid">
          <div className="card">
            <h2 className="card-title">
              查询结构
              <span className="hint">按路由与回答模式</span>
            </h2>
            <div className="metrics-breakdown">
              {[
                ["精确查询", data.queries.by_route.exact],
                ["语义检索", data.queries.by_route.semantic],
                ["Agent 深度回答", data.queries.by_route.agent],
              ].map(([label, value]) => (
                <div className="metric-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{Number(value).toLocaleString()}</strong>
                  <span className="muted">
                    {pct(Number(value), data.queries.total)}
                  </span>
                </div>
              ))}
              <div className="metric-divider" />
              {[
                ["回答", data.queries.by_mode.answer],
                ["部分回答", data.queries.by_mode.partial],
                ["拒答", data.queries.by_mode.refusal],
                ["降级摘录", data.queries.by_mode.degraded],
              ].map(([label, value]) => (
                <div className="metric-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{Number(value).toLocaleString()}</strong>
                  <span className="muted">
                    {pct(Number(value), data.queries.total)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">
              反馈分布
              <span className="hint">同一查询可按类型多次反馈</span>
            </h2>
            <div className="metrics-breakdown">
              {[
                ["有帮助", data.feedback.by_type.helpful],
                ["无帮助", data.feedback.by_type.not_helpful],
                ["内容过期", data.feedback.by_type.outdated],
              ].map(([label, value]) => (
                <div className="metric-row" key={String(label)}>
                  <span>{label}</span>
                  <strong>{Number(value).toLocaleString()}</strong>
                  <span className="muted">
                    {pct(Number(value), data.feedback.total)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">
              空间分布
              <span className="hint">
                有文档的空间 · 共 {data.documents.spaces.length} 个空间
              </span>
            </h2>
            {activeSpaces.length === 0 ? (
              <EmptyState
                title="暂无空间数据"
                hint="创建空间并上传文档后显示。"
              />
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>空间</th>
                      <th>文档</th>
                      <th>存储</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeSpaces.map((s) => (
                      <tr key={s.space_id}>
                        <td>
                          {s.name}
                          {s.is_default ? (
                            <span className="tag">默认</span>
                          ) : null}
                        </td>
                        <td>{s.documents.toLocaleString()}</td>
                        <td>{formatBytes(s.storage_bytes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {emptySpaceCount > 0 ? (
              <p className="muted metrics-space-note">
                已隐藏 {emptySpaceCount} 个暂无文档的空间 ·{" "}
                <Link href="/admin/spaces">前往空间管理</Link>
              </p>
            ) : null}
          </div>
        </div>

        <div className="card">
          <h2 className="card-title">
            指标口径
            <span className="hint">
              数据生成时间 {formatTime(data.generated_at)} ·{" "}
              {data.range.timezone}
            </span>
          </h2>
          <ul className="metrics-definitions">
            <li>活跃主体：{data.definitions.active_principals}</li>
            <li>最新状态：{data.definitions.latest_status}</li>
            <li>存储用量：{data.definitions.storage_bytes}</li>
            <li>
              反馈只展示三种现有类型的绝对值与占比，不计算自定义满意度指数。
            </li>
            <li>
              技术级指标（trace、P50/P95、token、任务队列）继续保留在
              <Link href="/admin/ops"> 运维页</Link>。
            </li>
          </ul>
        </div>
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
