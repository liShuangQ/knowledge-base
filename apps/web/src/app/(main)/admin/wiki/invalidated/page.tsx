/**
 * Wiki 失效视图（admin，ADR-0004）：stale/conflict/deprecated claim 与原因码。
 * 只显示 claim id/实体/原因/时间——不回显已失效来源内容。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import {
  WIKI_CLAIM_STATE_LABELS,
  wikiInvalidReasonLabel,
} from "@/lib/constants";
import { formatTime, shortId } from "@/lib/format";
import { ApiErrorState, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

interface InvalidatedItem {
  claim_id: string;
  page_id: string;
  entity_name: string;
  state: string;
  invalid_reason: string | null;
  invalidated_at: string | null;
}

const STATE_TONES: Record<string, string> = {
  stale: "warn",
  conflict: "danger",
  deprecated: "muted",
};

const STATES = ["stale", "conflict", "deprecated"];

export default async function AdminWikiInvalidatedPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  const session = await requireSession();
  const sp = await searchParams;
  const state = sp.state ?? "";
  try {
    const data = await apiJson<{ claims: InvalidatedItem[] }>(
      `/wiki/invalidated?limit=100${state ? `&state=${state}` : ""}`,
      { token: session.access_token },
    );
    return (
      <div>
        <nav className="tabs" aria-label="Wiki 子页">
          <Link href="/admin/wiki">页面总览</Link>
          <Link href="/admin/wiki/review">审核队列</Link>
          <Link href="/admin/wiki/invalidated" aria-current="page">
            失效视图
          </Link>
        </nav>
        <p className="page-sub">
          来源更新/删除/撤版/撤权后 claim
          立即失效；重编或审核裁决可恢复部分状态。
        </p>
        <div className="form-row" style={{ margin: "12px 0" }}>
          <Link
            href="/admin/wiki/invalidated"
            className={`badge ${state ? "muted" : "ok"}`}
          >
            全部
          </Link>
          {STATES.map((s) => (
            <Link
              key={s}
              href={`/admin/wiki/invalidated?state=${s}`}
              className={`badge ${state === s ? "ok" : "muted"}`}
            >
              {WIKI_CLAIM_STATE_LABELS[s] ?? s}
            </Link>
          ))}
        </div>
        {data.claims.length === 0 ? (
          <EmptyState
            title="暂无失效 claim"
            hint="来源变化后失效项会出现在这里。"
          />
        ) : (
          data.claims.map((c) => (
            <div className="card" key={c.claim_id}>
              <div className="version-head">
                <span className={`badge ${STATE_TONES[c.state] ?? "muted"}`}>
                  {WIKI_CLAIM_STATE_LABELS[c.state] ?? c.state}
                </span>
                <strong>{c.entity_name}</strong>
                <span className="muted">页面 {shortId(c.page_id, 10, 4)}</span>
                <span className="badge danger">
                  {wikiInvalidReasonLabel(c.invalid_reason)}
                </span>
                <span className="badge muted">
                  {formatTime(c.invalidated_at ?? "")}
                </span>
              </div>
              <p className="muted mono" style={{ margin: "6px 0 0" }}>
                {c.claim_id}
              </p>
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
