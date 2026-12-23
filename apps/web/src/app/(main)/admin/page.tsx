/**
 * 文档治理（admin）：文档列表（筛选 / 搜索 / 分页）+ 选中文档的治理操作——
 * 业务属性（domain/authority）、所属空间与移动、ACL 规则集编辑（PUT /documents/:id/acl，
 * 变更后提升授权代际）、版本撤版/重建索引、删除文档。全部走真实管理 API。
 * 批量移动与批量删除在文档库页面（勾选后批量操作），这里只做单篇治理。
 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { AUTHORITY_LABELS, STATUS_LABELS } from "@/lib/constants";
import { formatTime } from "@/lib/format";
import type { DocumentDetail, DocumentListItem, SpaceView } from "@/lib/types";
import { GOV_SECTIONS } from "@/lib/roles";
import { AdminDocOps } from "./AdminDocOps";
import { ApiErrorState, EmptyState, Pager, StatusBadge } from "@/components/ui";
import Link from "next/link";

export const dynamic = "force-dynamic";

const LIMIT = 20;

interface SearchParams {
  doc?: string;
  q?: string;
  status?: string;
  space_id?: string;
  offset?: string;
}

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const { doc: selected } = params;
  const q = params.q?.trim() || undefined;
  const status = params.status?.trim() || undefined;
  const spaceId = params.space_id?.trim() || undefined;
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);
  /** 选中文档时要带着当前筛选条件，治理面板里的操作不会把列表重置回第一页 */
  const listParams: Record<string, string | undefined> = {
    q,
    status,
    space_id: spaceId,
    offset: offset > 0 ? String(offset) : undefined,
  };
  try {
    const qs = new URLSearchParams({
      limit: String(LIMIT),
      offset: String(offset),
    });
    if (q) qs.set("q", q);
    if (status) qs.set("status", status);
    if (spaceId) qs.set("space_id", spaceId);
    const [list, spacesRes] = await Promise.all([
      apiJson<{ items: DocumentListItem[]; total: number }>(
        `/documents?${qs.toString()}`,
        {
          token: session.access_token,
        },
      ),
      apiJson<{ items: SpaceView[] }>("/spaces", {
        token: session.access_token,
      }).catch(() => null),
    ]);
    const spaces = spacesRes?.items ?? [];
    let detail: DocumentDetail | null = null;
    if (selected) {
      detail = await apiJson<DocumentDetail>(
        `/documents/${encodeURIComponent(selected)}`,
        {
          token: session.access_token,
        },
      ).catch((err) => {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      });
    }
    const selectHref = (docId: string) => {
      const h = new URLSearchParams({ doc: docId });
      for (const [k, v] of Object.entries(listParams)) {
        if (v) h.set(k, v);
      }
      return `/admin?${h.toString()}`;
    };
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">文档治理</h1>
          <p className="page-sub">
            全部文档的业务属性、空间、ACL 与版本操作（仅
            kb-admin）；批量操作在文档库勾选后进行
          </p>
        </div>
        {/* 治理中心总览：收拢后的子区快速入口（子区清单事实源 lib/roles.ts GOV_SECTIONS） */}
        <nav className="gov-hub" aria-label="治理中心子区">
          {GOV_SECTIONS.map((s) => (
            <Link key={s.href} className="gov-hub-item" href={s.href}>
              {s.label}
            </Link>
          ))}
        </nav>
        <div className={`grid-2${detail ? " has-detail" : ""}`}>
          <div className="card">
            <form method="get" action="/admin" className="form-row">
              <div className="field" style={{ flex: "1.4 1 0" }}>
                <label htmlFor="gov-q">
                  搜索<span className="hint">文件名或文档 ID 子串</span>
                </label>
                <input
                  id="gov-q"
                  type="text"
                  name="q"
                  defaultValue={q ?? ""}
                  placeholder="如 报销制度.md"
                />
              </div>
              <div className="field">
                <label htmlFor="gov-status">最新版本状态</label>
                <select
                  id="gov-status"
                  name="status"
                  defaultValue={status ?? ""}
                >
                  <option value="">全部</option>
                  {Object.entries(STATUS_LABELS).map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="gov-space">空间</label>
                <select
                  id="gov-space"
                  name="space_id"
                  defaultValue={spaceId ?? ""}
                >
                  <option value="">全部空间</option>
                  {spaces.map((s) => (
                    <option key={s.space_id} value={s.space_id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ flex: "0 0 auto" }}>
                <label>&nbsp;</label>
                <button className="btn" type="submit">
                  筛选
                </button>
              </div>
            </form>
            <h2 className="card-title">
              文档（{list.total}）
              <span className="hint">点击文档选中后进行治理</span>
            </h2>
            {list.items.length === 0 ? (
              <EmptyState
                title="没有匹配的文档"
                hint="换个条件，或可先由用户上传文档。"
              />
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>文档 ID / 文件名</th>
                      <th>空间</th>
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
                          <a href={selectHref(d.doc_id)}>{d.doc_id}</a>
                          {d.latest_filename ? (
                            <div className="muted">{d.latest_filename}</div>
                          ) : null}
                        </td>
                        <td className="sp-col">{d.space_name}</td>
                        <td className="nowrap">{d.domain ?? "—"}</td>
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
              </div>
            )}
            <Pager
              offset={offset}
              limit={LIMIT}
              total={list.total}
              baseParams={{ ...listParams, doc: selected }}
              basePath="/admin"
            />
          </div>
          {detail ? (
            <div className="admin-doc-detail">
              <AdminDocOps doc={detail} />
            </div>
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
