/**
 * 文档列表：筛选（状态/业务域/空间）+ 搜索 + 分页。
 * 服务端渲染；越权文档在 API 侧已被 PDP 过滤（本页不做任何权限判断）。
 * 空间筛选项与列表里的空间名都来自 API：空间名只在文档本身可见时才随文档带出（ADR-0007 §6）。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { AUTHORITY_LABELS, STATUS_LABELS } from "@/lib/constants";
import { formatBytes, formatTime } from "@/lib/format";
import type { DocumentListItem, SpaceView } from "@/lib/types";
import { requireSession } from "@/lib/auth";
import { DocumentBatchBar } from "./DocumentBatchBar";
import { ApiErrorState, EmptyState, Pager, StatusBadge } from "@/components/ui";

export const dynamic = "force-dynamic";

const LIMIT = 20;

interface SearchParams {
  status?: string;
  domain?: string;
  q?: string;
  space_id?: string;
  family?: string;
  updated_from?: string;
  updated_to?: string;
  sort?: string;
  order?: string;
  scope?: string;
  tag?: string;
  offset?: string;
}

/** 实测文件家族（与 API 的 family 取值一致） */
const FAMILY_LABELS: Record<string, string> = {
  text: "文本（TXT / MD / CSV / HTML / 邮件…）",
  pdf: "PDF",
  ole: "Office 文档（Word / Excel / PowerPoint）",
  zip: "ZIP 压缩包",
  image: "图片",
};

/** 排序：字段与方向分开传，缺省是「更新时间、新的在前」 */
const SORT_FIELDS = [
  { value: "updated_at", label: "更新时间" },
  { value: "filename", label: "文件名" },
];

export default async function DocumentsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireSession();
  // 管理员才有批量操作入口；接口侧另有 requireAdmin
  const isAdmin = session.me?.roles.includes("kb-admin") ?? false;
  const params = await searchParams;
  const status = params.status?.trim() || undefined;
  const domain = params.domain?.trim() || undefined;
  const q = params.q?.trim() || undefined;
  const spaceId = params.space_id?.trim() || undefined;
  const family = params.family?.trim() || undefined;
  const updatedFrom = params.updated_from?.trim() || undefined;
  const updatedTo = params.updated_to?.trim() || undefined;
  const sort = params.sort === "filename" ? "filename" : undefined;
  const order = params.order === "asc" ? "asc" : undefined;
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);
  const tag = params.tag?.trim() || undefined;
  // 搜索位置：缺省按文件名 / 文档 ID；选「正文内容」走全文检索（按相关度，最多前 200 篇）
  const contentSearch = params.scope === "content";

  const qs = new URLSearchParams();
  qs.set("limit", String(LIMIT));
  qs.set("offset", String(offset));
  if (status) qs.set("status", status);
  if (domain) qs.set("domain", domain);
  if (q) qs.set("q", q);
  if (spaceId) qs.set("space_id", spaceId);
  if (family) qs.set("family", family);
  if (tag) qs.set("tag", tag);
  if (updatedFrom) qs.set("updated_from", updatedFrom);
  if (updatedTo) qs.set("updated_to", updatedTo);
  if (contentSearch) {
    // 全文检索固定按相关度排序，接口不接受排序参数
    qs.delete("sort");
    qs.delete("order");
  } else {
    if (sort) qs.set("sort", sort);
    if (order) qs.set("order", order);
  }
  const searching = contentSearch && Boolean(q);

  try {
    const [data, spacesRes] = await Promise.all([
      searching
        ? apiJson<{
            items: DocumentListItem[];
            total: number;
            relaxed: boolean;
          }>(`/documents/search?${qs.toString()}`, {
            token: session.access_token,
          })
        : apiJson<{ items: DocumentListItem[]; total: number }>(
            `/documents?${qs.toString()}`,
            { token: session.access_token },
          ),
      // 筛选项只是便利：取不到空间列表时筛选框只有「全部空间」，不影响文档列表本身
      apiJson<{ items: SpaceView[] }>("/spaces", {
        token: session.access_token,
      }).catch(() => null),
    ]);
    const spaces = spacesRes?.items ?? [];
    return (
      <div>
        <h1 className="page-title">文档</h1>
        <p className="page-sub">当前身份可见的知识库文档</p>

        <div className="card">
          <form method="get" className="form-row" action="/documents">
            <div className="field">
              <label htmlFor="filter-status">最新版本状态</label>
              <select
                id="filter-status"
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
              <label htmlFor="filter-domain">业务域</label>
              <input
                id="filter-domain"
                type="text"
                name="domain"
                defaultValue={domain ?? ""}
                placeholder="如 finance"
              />
            </div>
            <div className="field" style={{ flex: "1.4 1 0" }}>
              <label htmlFor="filter-q">
                搜索
                <span className="hint">
                  {contentSearch
                    ? "正文内容，按相关度排序"
                    : "文件名或文档 ID 子串"}
                </span>
              </label>
              <input
                id="filter-q"
                type="text"
                name="q"
                defaultValue={q ?? ""}
                placeholder={
                  contentSearch ? "如 住宿报销上限" : "如 报销制度.md"
                }
              />
            </div>
            <div className="field">
              <label htmlFor="filter-scope">搜索位置</label>
              <select
                id="filter-scope"
                name="scope"
                defaultValue={contentSearch ? "content" : "name"}
              >
                <option value="name">文件名 / 文档 ID</option>
                <option value="content">正文内容（全文检索）</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="filter-space">空间</label>
              <select
                id="filter-space"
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
            <div className="field">
              <label htmlFor="filter-tag">
                标签<span className="hint">精确匹配一个</span>
              </label>
              <input
                id="filter-tag"
                type="text"
                name="tag"
                defaultValue={tag ?? ""}
                maxLength={32}
                placeholder="如 财务"
              />
            </div>
            <div className="field">
              <label htmlFor="filter-family">类型</label>
              <select
                id="filter-family"
                name="family"
                defaultValue={family ?? ""}
              >
                <option value="">全部类型</option>
                {Object.entries(FAMILY_LABELS).map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: "1.4 1 280px" }}>
              <label htmlFor="filter-updated-from">
                更新日期
                <span className="hint">含两端</span>
              </label>
              <div className="form-row" style={{ gap: 6, flexWrap: "nowrap" }}>
                <input
                  id="filter-updated-from"
                  type="date"
                  name="updated_from"
                  defaultValue={updatedFrom ?? ""}
                  aria-label="更新日期起"
                />
                <input
                  id="filter-updated-to"
                  type="date"
                  name="updated_to"
                  defaultValue={updatedTo ?? ""}
                  aria-label="更新日期止"
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="filter-sort">排序</label>
              <select
                id="filter-sort"
                name="sort"
                defaultValue={sort ?? "updated_at"}
              >
                {SORT_FIELDS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="filter-order">方向</label>
              <select
                id="filter-order"
                name="order"
                defaultValue={order ?? "desc"}
              >
                <option value="desc">新的在前 / Z → A</option>
                <option value="asc">旧的在前 / A → Z</option>
              </select>
            </div>
            <div className="field" style={{ flex: "0 0 auto" }}>
              <label>&nbsp;</label>
              <button className="btn" type="submit">
                筛选
              </button>
            </div>
          </form>
        </div>

        {searching ? (
          <div className="alert info" role="status">
            按正文内容检索，结果按相关度排序，最多取前 200
            篇，再套用上面的筛选条件。
            {"relaxed" in data && data.relaxed
              ? " 没有同时包含全部关键词的文档，已放宽为包含任一关键词。"
              : ""}
          </div>
        ) : null}

        {isAdmin && !searching ? <DocumentBatchBar spaces={spaces} /> : null}

        {data.items.length === 0 ? (
          <EmptyState
            title="暂无可见文档"
            hint="文档不存在、未授权或尚未上传。可尝试清除筛选条件，或先上传文档。"
          />
        ) : (
          <div className="card" style={{ overflowX: "auto" }}>
            <table className="table table-wide">
              <thead>
                <tr>
                  {isAdmin && !searching ? (
                    <th className="matrix-check">选</th>
                  ) : null}
                  <th>文件名 / 文档 ID</th>
                  <th>空间</th>
                  <th>标签</th>
                  <th>业务域</th>
                  <th>权威级别</th>
                  <th>大小</th>
                  <th>版本数</th>
                  <th>最新状态</th>
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((doc) => (
                  <tr key={doc.doc_id}>
                    {isAdmin && !searching ? (
                      <td className="matrix-check">
                        <input
                          type="checkbox"
                          className="doc-pick"
                          value={doc.doc_id}
                          aria-label={`选择文档 ${doc.doc_id}`}
                        />
                      </td>
                    ) : null}
                    <td>
                      <Link
                        href={`/documents/${encodeURIComponent(doc.doc_id)}`}
                      >
                        {doc.latest_filename || doc.doc_id}
                      </Link>
                      <div className="mono muted">{doc.doc_id}</div>
                    </td>
                    <td className="sp-col">{doc.space_name}</td>
                    <td>
                      {(doc.tags ?? []).length === 0
                        ? "—"
                        : doc.tags!.map((t) => (
                            <span key={t} className="badge muted">
                              {t}
                            </span>
                          ))}
                    </td>
                    <td>{doc.domain ?? "—"}</td>
                    <td>
                      {AUTHORITY_LABELS[doc.authority_level] ??
                        doc.authority_level}
                    </td>
                    <td className="nowrap">
                      {doc.latest_size === null || doc.latest_size === undefined
                        ? "—"
                        : formatBytes(doc.latest_size)}
                    </td>
                    <td>{doc.version_count}</td>
                    <td>
                      <StatusBadge status={doc.latest_status} />
                    </td>
                    <td className="muted">{formatTime(doc.updated_at)}</td>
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
          baseParams={{
            status,
            domain,
            q,
            space_id: spaceId,
            family,
            updated_from: updatedFrom,
            updated_to: updatedTo,
            sort,
            order,
            scope: contentSearch ? "content" : undefined,
            tag,
          }}
          basePath="/documents"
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
