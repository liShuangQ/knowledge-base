/** 质量复核队列（admin）：低置信度解析结果的人工裁决（通过→进入索引 / 驳回→失败） */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatTime } from "@/lib/format";
import type { QualityReviewItem } from "@/lib/types";
import { ReviewDecision } from "./ReviewDecision";
import { ApiErrorState, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

const TABS: { key: string; label: string }[] = [
  { key: "pending", label: "待复核" },
  { key: "approved", label: "已通过" },
  { key: "rejected", label: "已驳回" },
];

export default async function ReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const session = await requireSession();
  const { status } = await searchParams;
  const current = TABS.some((t) => t.key === status) ? status! : "pending";
  try {
    const data = await apiJson<{ items: QualityReviewItem[] }>(
      `/admin/quality-review?status=${current}&limit=100`,
      { token: session.access_token },
    );
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">质量复核</h1>
          <p className="page-sub">
            低置信度与 OCR 回退版本的人工裁决（通过→索引 / 驳回→失败）
          </p>
        </div>
        <nav className="tabs" aria-label="复核状态">
          {TABS.map((t) => (
            <Link
              key={t.key}
              href={`/admin/review?status=${t.key}`}
              className={t.key === current ? "active" : ""}
            >
              {t.label}
            </Link>
          ))}
        </nav>
        {data.items.length === 0 ? (
          <EmptyState
            title={
              current === "pending" ? "待复核队列为空" : "没有该状态的条目"
            }
            hint="低置信度解析（如模糊扫描件 OCR）会进入待复核队列。"
          />
        ) : (
          data.items.map((item) => (
            <div className="card" key={item.id}>
              <div className="version-head">
                <span className="mono">#{item.id}</span>
                <span className="mono">{item.doc_id}</span>
                <span className="muted">版本 {item.version_id}</span>
                <span className="badge muted">
                  {formatTime(item.created_at)}
                </span>
                {item.status !== "pending" ? (
                  <span
                    className={`badge ${item.status === "approved" ? "ok" : "danger"}`}
                  >
                    {item.status === "approved" ? "已通过" : "已驳回"}
                  </span>
                ) : null}
              </div>
              {item.reasons.length > 0 ? (
                <ul style={{ margin: "6px 0", paddingLeft: 20 }}>
                  {item.reasons.map((r, i) => (
                    <li key={i}>
                      <span className="badge warn">{r.code}</span>{" "}
                      <span className="muted">{r.detail ?? ""}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="kv">
                {Object.entries(item.metrics).map(([k, v]) => (
                  <span key={k}>
                    <span className="k">{k}：</span>
                    {v}
                  </span>
                ))}
              </div>
              {item.note ? (
                <p className="muted">裁决备注：{item.note}</p>
              ) : null}
              {item.status === "pending" ? (
                <ReviewDecision id={item.id} />
              ) : (
                <p className="muted" style={{ fontSize: 12 }}>
                  裁决人 {item.decided_by ?? "—"} ·{" "}
                  {formatTime(item.decided_at)}
                </p>
              )}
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
