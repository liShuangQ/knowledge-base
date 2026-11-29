/**
 * 回收站（admin）：被删除（软删除）文档的登记列表与恢复（产品化 P0-3 / ADR-0008）。
 * 删除本身立即生效（阻断栅栏 + 墓碑）；恢复 = 取回原文件落一个新版本重新走发布管线，
 * 旧引用与已失效反馈不复活。本页不做任何权限判断：读写均由服务端裁决（kb-admin）。
 *
 * 到期清除（硬删除）第一版未实现：原文件照旧保留，「已过保留期」只是提示。
 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatTime } from "@/lib/format";
import type { RecycleItem } from "@/lib/types";
import { RecycleNotice, RestoreButton } from "./RestoreButton";
import { ApiErrorState, EmptyState, Pager } from "@/components/ui";

export const dynamic = "force-dynamic";

const LIMIT = 20;

interface SearchParams {
  q?: string;
  offset?: string;
}

export default async function RecyclePage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const q = params.q?.trim() || undefined;
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);

  const qs = new URLSearchParams();
  qs.set("limit", String(LIMIT));
  qs.set("offset", String(offset));
  if (q) qs.set("q", q);

  try {
    const data = await apiJson<{ items: RecycleItem[]; total: number }>(
      `/admin/recycle?${qs.toString()}`,
      { token: session.access_token },
    );
    return (
      <div>
        <h1 className="page-title">回收站</h1>
        <p className="page-sub">
          被删除的文档在此保留原文件（保留期默认 30 天，可在运维页调整）。
          删除本身立即生效：内容不可见、搜不到、引用打不开。
          恢复会把原文件作为一个新版本重新走扫描、解析与发布，旧引用不会复活。
          到期自动清除尚未实现——过期的条目仍可恢复。
        </p>
        <RecycleNotice />
        <div className="card">
          <form method="get" className="form-row" action="/admin/recycle">
            <div className="field" style={{ flex: "1.4 1 0" }}>
              <label htmlFor="recycle-q">
                搜索
                <span className="hint">文档 ID 或文件名子串</span>
              </label>
              <input
                id="recycle-q"
                type="text"
                name="q"
                defaultValue={q ?? ""}
                placeholder="如 报销制度.md"
              />
            </div>
            <div className="field" style={{ flex: "0 0 auto" }}>
              <label>&nbsp;</label>
              <button className="btn" type="submit">
                筛选
              </button>
            </div>
          </form>
        </div>
        {data.items.length === 0 ? (
          <EmptyState
            title="回收站是空的"
            hint="删除文档后会在这里保留原文件，直到保留期到期。"
          />
        ) : (
          <div className="card" style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  <th>文档</th>
                  <th>空间</th>
                  <th>删除人 / 原因</th>
                  <th>删除时间</th>
                  <th>保留期至</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={`${item.doc_id}-${item.deleted_at}`}>
                    <td>
                      <span className="mono">{item.doc_id}</span>
                      {item.original_filename ? (
                        <div className="muted">{item.original_filename}</div>
                      ) : null}
                    </td>
                    <td className="sp-col">{item.space_name ?? "—"}</td>
                    <td>
                      <span className="mono">{item.deleted_by}</span>
                      {item.reason ? (
                        <div className="muted">{item.reason}</div>
                      ) : null}
                    </td>
                    <td className="muted">{formatTime(item.deleted_at)}</td>
                    <td className={item.overdue ? "muted" : "nowrap"}>
                      {formatTime(item.due_at)}
                      {item.overdue ? "（已过保留期）" : ""}
                    </td>
                    <td>
                      {item.status === "restored" ? (
                        <span className="badge ok">已恢复</span>
                      ) : (
                        <span className="badge warn">回收站中</span>
                      )}
                    </td>
                    <td>
                      {item.status === "deleted" ? (
                        <RestoreButton docId={item.doc_id} />
                      ) : (
                        <span className="muted">
                          {item.restored_by
                            ? `由 ${item.restored_by} 恢复`
                            : "—"}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pager
          offset={offset}
          limit={LIMIT}
          total={data.total}
          baseParams={{ q }}
          basePath="/admin/recycle"
        />
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 401) {
        return <ApiErrorState code="401" message="会话已过期，请重新登录" />;
      }
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
