/**
 * Wiki 管理总览实现（admin，ADR-0004）。实现在 _components 而非 page.tsx：
 * page.tsx 保持薄包装——此前实现直接放在路由文件时，prod 构建把页面客户端
 * 入口退化成仅类型懒加载壳（chunk 内 `_.t(_,4785,23)`，无实现代码），软导航
 * 到本页被静默中止（直链/全量加载正常）。改变模块图形状规避该打包 bug。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { WIKI_PAGE_STATUS_LABELS } from "@/lib/constants";
import { formatTime, shortId } from "@/lib/format";
import { ApiErrorState, EmptyState, Pager } from "@/components/ui";
import { triggerRecompile } from "../actions";

export const dynamic = "force-dynamic";

interface WikiPageItem {
  page_id: string;
  entity_name: string;
  security_domain: string;
  status: string;
  page_version: number;
  review_status: string;
  compiler: string;
  updated_at: string;
  claim_counts: {
    active: number;
    stale: number;
    conflict: number;
    deprecated: number;
    draft: number;
  };
}

const STATUS_TONES: Record<string, string> = {
  published: "ok",
  draft: "muted",
  stale: "warn",
  conflict: "danger",
  deprecated: "muted",
};

const FILTERS = ["", "published", "draft", "stale", "conflict", "deprecated"];
const PAGE_SIZE = 10;
const FETCH_LIMIT = 100;

export default async function WikiOverview({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string; offset?: string }>;
}) {
  const session = await requireSession();
  const sp = await searchParams;
  const status = sp.status ?? "";
  const q = sp.q ?? "";
  const offset = Math.max(0, Number.parseInt(sp.offset ?? "0", 10) || 0);
  try {
    const data = await apiJson<{ pages: WikiPageItem[] }>(
      `/wiki/admin/pages?limit=${FETCH_LIMIT}${status ? `&status=${status}` : ""}${
        q ? `&q=${encodeURIComponent(q)}` : ""
      }`,
      { token: session.access_token },
    );
    const allPages = data.pages ?? [];
    const total = allPages.length;
    const maxOffset = Math.max(
      0,
      Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE,
    );
    const pageOffset = Math.min(offset, maxOffset);
    const pageItems = allPages.slice(pageOffset, pageOffset + PAGE_SIZE);
    const hrefFor = (nextStatus: string) => {
      const h = new URLSearchParams();
      if (nextStatus) h.set("status", nextStatus);
      if (q) h.set("q", q);
      const s = h.toString();
      return s ? `/admin/wiki?${s}` : "/admin/wiki";
    };
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">Wiki 治理</h1>
          <p className="page-sub mt-0">
            Wiki 是从已发布文档异步编译的派生知识层：claim
            是事实与权限的最小单元， 来源删除/更新/撤权后 claim 立即失效；所有
            Wiki 命中都回查当前原文。
          </p>
        </div>
        <nav className="tabs" aria-label="Wiki 子页">
          <a href="/admin/wiki" aria-current="page">
            页面总览
          </a>
          <Link href="/admin/wiki/review">审核队列</Link>
          <Link href="/admin/wiki/invalidated">失效视图</Link>
        </nav>
        <div className="form-row" style={{ margin: "12px 0" }}>
          <Link
            href={hrefFor("")}
            className={`badge ${status ? "muted" : "ok"}`}
          >
            全部
          </Link>
          {FILTERS.filter((f) => f).map((f) => (
            <Link
              key={f}
              href={hrefFor(f)}
              className={`badge ${status === f ? "ok" : "muted"}`}
            >
              {WIKI_PAGE_STATUS_LABELS[f] ?? f}
            </Link>
          ))}
        </div>
        <form
          method="get"
          action="/admin/wiki"
          className="idm-toolbar"
          style={{ marginBottom: 12 }}
        >
          {status ? <input type="hidden" name="status" value={status} /> : null}
          <div className="idm-search">
            <input
              type="search"
              name="q"
              defaultValue={q}
              placeholder="按实体名搜索"
              aria-label="搜索 Wiki 页面"
            />
            <button className="btn small" type="submit">
              搜索
            </button>
            {q ? (
              <Link className="btn small ghost" href={hrefFor(status)}>
                清除
              </Link>
            ) : null}
          </div>
          <span className="muted">
            共 {total} 个页面（最多加载最近 {FETCH_LIMIT} 条）
          </span>
        </form>
        <form
          action={triggerRecompile}
          className="card"
          style={{ marginBottom: 12 }}
        >
          <div className="form-row" style={{ margin: 0 }}>
            <div className="field" style={{ margin: 0, flex: 2 }}>
              <input
                type="text"
                name="doc_id"
                placeholder="doc_id（留空 = 全量已发布版本重编）"
              />
            </div>
            <button className="btn small" type="submit">
              触发重编
            </button>
          </div>
        </form>
        {total === 0 ? (
          <EmptyState
            title={q || status ? "没有匹配的 Wiki 页面" : "暂无 Wiki 页面"}
            hint={
              q || status
                ? "换个关键词或筛选条件再试。"
                : "文档发布后由 Wiki 编译器异步生成；若长期为空请检查 wiki 编译任务。"
            }
          />
        ) : (
          pageItems.map((p) => (
            <div className="card" key={p.page_id}>
              <div className="version-head">
                <span className={`badge ${STATUS_TONES[p.status] ?? "muted"}`}>
                  {WIKI_PAGE_STATUS_LABELS[p.status] ?? p.status}
                </span>
                <strong>{p.entity_name}</strong>
                <span className="muted">安全域 {p.security_domain}</span>
                <span className="badge muted">版本 v{p.page_version}</span>
                <span className="badge muted">{formatTime(p.updated_at)}</span>
                <span className="muted mono">{shortId(p.page_id, 10, 4)}</span>
              </div>
              <p className="muted" style={{ margin: "6px 0" }}>
                claim：生效 {p.claim_counts.active} · 待审{" "}
                {p.claim_counts.draft} · 过期 {p.claim_counts.stale} · 冲突{" "}
                {p.claim_counts.conflict} · 废弃 {p.claim_counts.deprecated}
                ；编译器 <span className="mono">{p.compiler}</span>
              </p>
              <div className="form-row" style={{ margin: 0 }}>
                <Link
                  className="btn small"
                  href={`/admin/wiki/lineage?pageId=${encodeURIComponent(p.page_id)}`}
                >
                  查看血缘
                </Link>
              </div>
            </div>
          ))
        )}
        {total > PAGE_SIZE ? (
          <Pager
            offset={pageOffset}
            limit={PAGE_SIZE}
            total={total}
            baseParams={{
              status: status || undefined,
              q: q || undefined,
            }}
            basePath="/admin/wiki"
          />
        ) : null}
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
