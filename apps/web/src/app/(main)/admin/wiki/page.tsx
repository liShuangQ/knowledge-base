/**
 * Wiki 管理总览（admin，ADR-0004）：页面清单（全状态）+ 影响范围重编入口。
 * claim 级审核队列在 /admin/wiki/review；失效视图在 /admin/wiki/invalidated；
 * 血缘视图从每行进入 /admin/wiki/lineage?pageId=…。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { WIKI_PAGE_STATUS_LABELS } from "@/lib/constants";
import { formatTime, shortId } from "@/lib/format";
import { ApiErrorState, EmptyState } from "@/components/ui";
import { WikiRecompile } from "./WikiRecompile";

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

export default async function AdminWikiPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>;
}) {
  const session = await requireSession();
  const sp = await searchParams;
  const status = sp.status ?? "";
  const q = sp.q ?? "";
  try {
    const data = await apiJson<{ pages: WikiPageItem[] }>(
      `/wiki/admin/pages?limit=100${status ? `&status=${status}` : ""}${
        q ? `&q=${encodeURIComponent(q)}` : ""
      }`,
      { token: session.access_token },
    );
    return (
      <div>
        <p className="page-sub mt-0">
          Wiki 是从已发布文档异步编译的派生知识层：claim
          是事实与权限的最小单元， 来源删除/更新/撤权后 claim 立即失效；所有
          Wiki 命中都回查当前原文。
        </p>
        <nav className="tabs" aria-label="Wiki 子页">
          <Link href="/admin/wiki" aria-current="page">
            页面总览
          </Link>
          <Link href="/admin/wiki/review">审核队列</Link>
          <Link href="/admin/wiki/invalidated">失效视图</Link>
        </nav>
        <div className="form-row" style={{ margin: "12px 0" }}>
          <Link
            href="/admin/wiki"
            className={`badge ${status ? "muted" : "ok"}`}
          >
            全部
          </Link>
          {FILTERS.filter((f) => f).map((f) => (
            <Link
              key={f}
              href={`/admin/wiki?status=${f}`}
              className={`badge ${status === f ? "ok" : "muted"}`}
            >
              {WIKI_PAGE_STATUS_LABELS[f] ?? f}
            </Link>
          ))}
        </div>
        <WikiRecompile />
        {data.pages.length === 0 ? (
          <EmptyState
            title="暂无 Wiki 页面"
            hint="文档发布后由 Wiki 编译器异步生成；若长期为空请检查 wiki 编译任务。"
          />
        ) : (
          data.pages.map((p) => (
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
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
