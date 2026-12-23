/**
 * Wiki 血缘视图（admin，ADR-0004）：claim → 必需/支撑来源（版本/block/chunk）
 * 与依赖边。用于复核"这条结论从哪来"以及影响分析（哪个来源版本支撑哪个 claim）。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import {
  WIKI_CLAIM_STATE_LABELS,
  WIKI_PAGE_STATUS_LABELS,
} from "@/lib/constants";
import { shortId } from "@/lib/format";
import { ApiErrorState, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

interface Lineage {
  page: {
    page_id: string;
    entity_name: string;
    security_domain: string;
    status: string;
    page_version: number;
    compiler: string;
  };
  claims: {
    claim_id: string;
    text: string;
    state: string;
    risk: string;
    review_status: string;
    sources: {
      doc_id: string;
      version_id: string;
      role: string;
      block_ids: string[];
      chunk_ids: string[];
      page: number | null;
    }[];
  }[];
  edges: {
    source_doc_id: string;
    source_version_id: string;
    target_type: string;
    target_id: string;
  }[];
}

const STATE_TONES: Record<string, string> = {
  active: "ok",
  draft: "muted",
  stale: "warn",
  conflict: "danger",
  deprecated: "muted",
};

const REVIEW_STATUS_LABELS: Record<string, string> = {
  auto_published: "自动发布",
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
};

export default async function AdminWikiLineagePage({
  searchParams,
}: {
  searchParams: Promise<{ pageId?: string }>;
}) {
  const session = await requireSession();
  const sp = await searchParams;
  const pageId = sp.pageId ?? "";
  if (!pageId) {
    return (
      <EmptyState
        title="未指定 Wiki 页面"
        hint="从页面总览点击「查看血缘」进入。"
      />
    );
  }
  try {
    const data = await apiJson<Lineage>(
      `/wiki/pages/${encodeURIComponent(pageId)}/lineage`,
      { token: session.access_token },
    );
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">Wiki 血缘</h1>
          <p className="page-sub">claim 到来源版本、块与 chunk 的溯源关系</p>
        </div>
        <nav className="tabs" aria-label="Wiki 子页">
          <a href="/admin/wiki">页面总览</a>
          <Link href="/admin/wiki/review">审核队列</Link>
          <Link href="/admin/wiki/invalidated">失效视图</Link>
        </nav>
        <div className="card">
          <div className="version-head">
            <span
              className={`badge ${STATE_TONES[data.page.status] ?? "muted"}`}
            >
              {WIKI_PAGE_STATUS_LABELS[data.page.status] ?? data.page.status}
            </span>
            <strong>{data.page.entity_name}</strong>
            <span className="muted">安全域 {data.page.security_domain}</span>
            <span className="badge muted">v{data.page.page_version}</span>
          </div>
          <p className="muted" style={{ margin: "6px 0 0" }}>
            编译器 <span className="mono">{data.page.compiler}</span> · 页面{" "}
            <span className="mono">{data.page.page_id}</span>
          </p>
        </div>
        <h2 className="section-title">claim 与来源血缘</h2>
        {data.claims.length === 0 ? (
          <EmptyState title="该页面暂无 claim" />
        ) : (
          data.claims.map((c) => (
            <div className="card" key={c.claim_id}>
              <div className="version-head">
                <span className={`badge ${STATE_TONES[c.state] ?? "muted"}`}>
                  {WIKI_CLAIM_STATE_LABELS[c.state] ?? c.state}
                </span>
                <span className="badge muted">
                  {c.risk === "high" ? "高风险" : "低风险"}
                </span>
                <span className="badge muted">
                  {REVIEW_STATUS_LABELS[c.review_status] ?? c.review_status}
                </span>
                <span className="muted mono">{shortId(c.claim_id, 12, 4)}</span>
              </div>
              <p style={{ margin: "8px 0" }}>{c.text}</p>
              <ul className="muted" style={{ margin: 0, paddingLeft: 18 }}>
                {c.sources.map((s, i) => (
                  <li key={i}>
                    {s.role === "required" ? "必需" : "支撑"}来源：
                    <span className="mono">{shortId(s.doc_id, 20, 6)}</span>@
                    <span className="mono">{shortId(s.version_id, 14, 4)}</span>
                    {s.page !== null ? ` · 第 ${s.page} 页` : ""} · 块{" "}
                    {s.block_ids.length} · chunk {s.chunk_ids.length}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
        <h2 className="section-title">依赖边（来源版本 → 派生物）</h2>
        <div className="card">
          {data.edges.length === 0 ? (
            <p className="muted">暂无依赖边。</p>
          ) : (
            <ul className="muted" style={{ margin: 0, paddingLeft: 18 }}>
              {data.edges.map((e, i) => (
                <li key={i}>
                  <span className="mono">
                    {shortId(e.source_doc_id, 20, 6)}
                  </span>
                  @
                  <span className="mono">
                    {shortId(e.source_version_id, 12, 4)}
                  </span>
                  {" → "}
                  {e.target_type === "page" ? "页面" : "claim"}{" "}
                  <span className="mono">{shortId(e.target_id, 12, 4)}</span>
                </li>
              ))}
            </ul>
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
