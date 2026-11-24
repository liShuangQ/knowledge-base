/**
 * 文档治理（admin）：文档列表 + 选中文档的治理操作——
 * 业务属性（domain/authority）、ACL 规则集编辑（PUT /documents/:id/acl，变更后提升
 * 授权代际）、版本撤版/重建索引、删除文档。全部走真实管理 API。
 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { AUTHORITY_LABELS } from "@/lib/constants";
import { formatTime } from "@/lib/format";
import type { DocumentDetail, DocumentListItem } from "@/lib/types";
import { AdminDocOps } from "./AdminDocOps";
import { ApiErrorState, EmptyState, StatusBadge } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ doc?: string }>;
}) {
  const session = await requireSession();
  const { doc: selected } = await searchParams;
  try {
    const list = await apiJson<{ items: DocumentListItem[]; total: number }>(
      "/documents?limit=200",
      { token: session.access_token },
    );
    let detail: DocumentDetail | null = null;
    if (selected) {
      detail = await apiJson<DocumentDetail>(
        `/documents/${encodeURIComponent(selected)}`,
        { token: session.access_token },
      ).catch((err) => {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      });
    }
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">文档治理</h1>
          <p className="page-sub">
            全部文档的业务属性、ACL 与版本操作（仅 kb-admin）
          </p>
        </div>
        <div className="grid-2">
          <div className="card" style={{ overflowX: "auto" }}>
            <h2 className="card-title">
              文档（{list.total}）
              <span className="hint">点击行选中后进行治理</span>
            </h2>
            {list.items.length === 0 ? (
              <EmptyState title="租户内暂无文档" hint="可先由用户上传文档。" />
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>文档 ID</th>
                    <th>业务域</th>
                    <th>权威级别</th>
                    <th>最新状态</th>
                    <th>更新时间</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((d) => (
                    <tr key={d.doc_id}>
                      <td className="mono">
                        <a href={`/admin?doc=${encodeURIComponent(d.doc_id)}`}>
                          {d.doc_id}
                        </a>
                      </td>
                      <td>{d.domain ?? "—"}</td>
                      <td>
                        {AUTHORITY_LABELS[d.authority_level] ??
                          d.authority_level}
                      </td>
                      <td>
                        <StatusBadge status={d.latest_status} small />
                      </td>
                      <td className="muted">{formatTime(d.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {detail ? (
            <AdminDocOps doc={detail} tenantId={session.me?.tenant_id ?? ""} />
          ) : (
            <div className="card">
              <p className="muted">在左侧选择一个文档进行治理操作。</p>
            </div>
          )}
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
