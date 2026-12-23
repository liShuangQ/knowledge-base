/**
 * 反馈待审核队列（admin）：只显示骨架与脱敏摘要；
 * 失效反馈（证据被删除/撤版/撤权）不回显摘要，仅显示失效原因。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import {
  FEEDBACK_TYPE_LABELS,
  INVALIDATED_REASON_LABELS,
} from "@/lib/constants";
import { formatTime, shortId } from "@/lib/format";
import type { FeedbackReviewItem } from "@/lib/types";
import { ApiErrorState, EmptyState, Pager } from "@/components/ui";
import { FeedbackTriage } from "./FeedbackTriage";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 10;
const FETCH_LIMIT = 100;

const TABS = [
  { key: "open", label: "待处理" },
  { key: "resolved", label: "已解决" },
  { key: "dismissed", label: "已忽略" },
  { key: "promoted", label: "已入库评测" },
  { key: "all", label: "全部" },
] as const;

const TYPE_TONES: Record<string, string> = {
  helpful: "ok",
  not_helpful: "danger",
  outdated: "warn",
};

const STATUS_LABELS: Record<string, string> = {
  open: "待处理",
  resolved: "已解决",
  dismissed: "已忽略",
  promoted: "已入库评测",
};

const STATUS_TONES: Record<string, string> = {
  open: "warn",
  resolved: "ok",
  dismissed: "muted",
  promoted: "info",
};

export default async function AdminFeedbackPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; offset?: string }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const requested = params.status?.trim();
  const current = TABS.some((t) => t.key === requested)
    ? (requested as (typeof TABS)[number]["key"])
    : "open";
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);
  try {
    const qs = new URLSearchParams({ limit: String(FETCH_LIMIT) });
    if (current !== "all") qs.set("status", current);
    const data = await apiJson<{ items: FeedbackReviewItem[] }>(
      `/admin/feedback?${qs.toString()}`,
      { token: session.access_token },
    );
    const items = data.items ?? [];
    const total = items.length;
    const maxOffset = Math.max(
      0,
      Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE,
    );
    const pageOffset = Math.min(offset, maxOffset);
    const pageItems = items.slice(pageOffset, pageOffset + PAGE_SIZE);
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">反馈队列</h1>
          <p className="page-sub mt-0">
            反馈只进入待审核队列，不直接作为评测金标准；系统仅保存脱敏摘要，
            不保存问题/回答/证据全文。证据失效后关联反馈自动失联并停止回显。
          </p>
        </div>
        <nav className="tabs" aria-label="反馈状态">
          {TABS.map((t) => (
            <Link
              key={t.key}
              href={`/admin/feedback?status=${t.key}`}
              className={t.key === current ? "active" : ""}
            >
              {t.label}
            </Link>
          ))}
        </nav>
        {total === 0 ? (
          <EmptyState
            title={current === "open" ? "暂无待处理反馈" : "没有该状态的反馈"}
            hint="用户在问答页提交的反馈会出现在这里。"
          />
        ) : (
          <>
            <p className="muted" style={{ fontSize: 12 }}>
              当前筛选共 {total} 条（最多加载最近 {FETCH_LIMIT} 条）
            </p>
            {pageItems.map((fb) => (
              <div className="card" key={fb.feedback_id}>
                <div className="version-head">
                  <span
                    className={`badge ${TYPE_TONES[fb.feedback_type] ?? "muted"}`}
                  >
                    {FEEDBACK_TYPE_LABELS[fb.feedback_type] ?? fb.feedback_type}
                  </span>
                  <span
                    className={`badge ${STATUS_TONES[fb.status] ?? "muted"}`}
                  >
                    {STATUS_LABELS[fb.status] ?? fb.status}
                  </span>
                  <span className="mono">{fb.principal_id}</span>
                  <span className="badge muted">{fb.query_mode}</span>
                  <span className="muted">
                    查询 {shortId(fb.query_id, 14, 8)}
                  </span>
                  <span className="badge muted">
                    {formatTime(fb.created_at)}
                  </span>
                  {fb.invalidated_reason ? (
                    <span className="badge danger">
                      已失效：
                      {INVALIDATED_REASON_LABELS[fb.invalidated_reason] ??
                        fb.invalidated_reason}
                    </span>
                  ) : (
                    <span className="badge ok">证据有效</span>
                  )}
                </div>
                {fb.invalidated_reason ? (
                  <p className="muted" style={{ margin: 0 }}>
                    关联证据已失效，反馈内容不再回显（含{" "}
                    {fb.evidence_ids.length} 条证据引用）。
                  </p>
                ) : (
                  <p style={{ margin: 0 }}>
                    问题摘要：{fb.question_summary || "（用户未附摘要）"}
                    <span className="muted" style={{ marginLeft: 8 }}>
                      引用证据 {fb.evidence_ids.length} 条
                    </span>
                  </p>
                )}
                {fb.resolution_note ? (
                  <p className="hint" style={{ marginBottom: 0 }}>
                    处理备注：{fb.resolution_note}
                    {fb.resolved_by ? ` · ${fb.resolved_by}` : ""}
                  </p>
                ) : null}
                <FeedbackTriage item={fb} />
              </div>
            ))}
            <Pager
              offset={pageOffset}
              limit={PAGE_SIZE}
              total={total}
              baseParams={{ status: current }}
              basePath="/admin/feedback"
            />
          </>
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
