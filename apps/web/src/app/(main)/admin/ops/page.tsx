/** 运维（admin）：任务队列（含死信重试）、outbox、租户配额、索引重建、授权代际操作 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatBytes, formatTime } from "@/lib/format";
import type { JobItem, QuotaInfo } from "@/lib/types";
import { OpsActions, QuotaForm, RetryButton } from "./OpsActions";
import { ApiErrorState } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function OpsPage() {
  const session = await requireSession();
  const tenantId = session.me?.tenant_id ?? "";
  try {
    const [jobs, quota] = await Promise.all([
      apiJson<{ items: JobItem[] }>("/admin/jobs?limit=100", {
        token: session.access_token,
      }),
      apiJson<QuotaInfo>(`/admin/quotas/${encodeURIComponent(tenantId)}`, {
        token: session.access_token,
      }),
    ]);
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">运维</h1>
          <p className="page-sub">任务队列、租户配额、索引重建与授权代际操作</p>
        </div>
        <div className="card">
          <h2 className="card-title">
            授权代际与索引重建
            <span className="hint">authz_generation 操作入口（缓存失效）</span>
          </h2>
          <OpsActions
            tenantId={tenantId}
            isPlatform={session.me?.roles?.includes("kb-platform") ?? false}
          />
        </div>

        <div className="card" style={{ overflowX: "auto" }}>
          <h2 className="card-title">任务队列（最近 100）</h2>
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>类型</th>
                <th>状态</th>
                <th>尝试</th>
                <th>下次执行</th>
                <th>最近错误</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {jobs.items.map((j) => (
                <tr key={j.id}>
                  <td>{j.id}</td>
                  <td className="mono">{j.job_type}</td>
                  <td>
                    <span
                      className={`badge ${
                        j.status === "succeeded"
                          ? "ok"
                          : j.status === "failed" || j.status === "dead"
                            ? "danger"
                            : j.status === "running"
                              ? "info"
                              : "muted"
                      }`}
                    >
                      {j.status}
                    </span>
                  </td>
                  <td>
                    {j.attempts}/{j.max_attempts}
                  </td>
                  <td className="muted">{formatTime(j.next_attempt_at)}</td>
                  <td className="muted" style={{ maxWidth: 280 }}>
                    {j.last_error ?? "—"}
                  </td>
                  <td>
                    <RetryButton id={j.id} dead={j.status === "dead"} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h2 className="card-title">租户配额（{tenantId}）</h2>
          <p className="muted">
            已用 {formatBytes(quota.used_bytes)} /{" "}
            {formatBytes(quota.quota_total_bytes)} · 文件 {quota.used_files} /{" "}
            {quota.quota_max_files}
          </p>
          <QuotaForm tenantId={tenantId} quota={quota} />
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
