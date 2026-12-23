/**
 * Wiki 审核队列（admin，ADR-0004）：高风险/冲突 claim 人工审核。
 * approve → claim 生效并进入检索；reject → 废弃退出回答。
 * 决策落 wiki_review_decision 与安全审计。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { WIKI_CLAIM_STATE_LABELS } from "@/lib/constants";
import { formatTime, shortId } from "@/lib/format";
import { ApiErrorState, EmptyState, Pager } from "@/components/ui";
import { WikiReviewDecision } from "./WikiReviewDecision";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 10;
const FETCH_LIMIT = 100;

interface ReviewItem {
  claim_id: string;
  page_id: string;
  entity_name: string;
  text: string;
  risk: "low" | "high";
  state: string;
  created_at: string;
  sources: { doc_id: string; version_id: string; role: string }[];
}

export default async function AdminWikiReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ offset?: string }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);
  try {
    const data = await apiJson<{ queue: ReviewItem[] }>(
      `/wiki/review?limit=${FETCH_LIMIT}`,
      { token: session.access_token },
    );
    const queue = data.queue ?? [];
    const total = queue.length;
    const maxOffset = Math.max(
      0,
      Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE,
    );
    const pageOffset = Math.min(offset, maxOffset);
    const pageItems = queue.slice(pageOffset, pageOffset + PAGE_SIZE);
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">Wiki 审核队列</h1>
          <p className="page-sub">
            高权威来源（policy/regulatory）或敏感主题的 claim
            必须人工审核后才参与 事实回答；低风险 claim
            自动发布。冲突项（数值不一致）也在此裁决。
          </p>
        </div>
        <nav className="tabs" aria-label="Wiki 子页">
          <a href="/admin/wiki">页面总览</a>
          <Link href="/admin/wiki/review" aria-current="page">
            审核队列
          </Link>
          <Link href="/admin/wiki/invalidated">失效视图</Link>
        </nav>
        <p className="muted" style={{ fontSize: 12 }}>
          当前筛选共 {total} 条（最多加载最近 {FETCH_LIMIT} 条）
        </p>
        {total === 0 ? (
          <EmptyState
            title="审核队列为空"
            hint="高风险或冲突 claim 编译后会出现在这里。"
          />
        ) : (
          pageItems.map((item) => (
            <div className="card" key={item.claim_id}>
              <div className="version-head">
                <span
                  className={`badge ${item.risk === "high" ? "danger" : "warn"}`}
                >
                  {item.risk === "high" ? "高风险" : "低风险"}
                </span>
                <span className="badge muted">
                  {WIKI_CLAIM_STATE_LABELS[item.state] ?? item.state}
                </span>
                <strong>{item.entity_name}</strong>
                <span className="muted">
                  页面 {shortId(item.page_id, 10, 4)}
                </span>
                <span className="badge muted">
                  {formatTime(item.created_at)}
                </span>
              </div>
              <p style={{ margin: "8px 0" }}>{item.text}</p>
              <p className="muted" style={{ margin: "6px 0" }}>
                来源：
                {item.sources
                  .map(
                    (s) =>
                      `${shortId(s.doc_id, 18, 6)}@${shortId(s.version_id, 12, 4)}（${
                        s.role === "required" ? "必需" : "支撑"
                      }）`,
                  )
                  .join(" · ")}
              </p>
              <WikiReviewDecision claimId={item.claim_id} />
            </div>
          ))
        )}
        {total > PAGE_SIZE ? (
          <Pager
            offset={pageOffset}
            limit={PAGE_SIZE}
            total={total}
            baseParams={{}}
            basePath="/admin/wiki/review"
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
