/** 通用展示组件：状态徽标、加载/空态/错误态、分页 */
import Link from "next/link";
import { STATUS_TONES, statusLabel } from "@/lib/constants";

export function StatusBadge({
  status,
  small,
}: {
  status: string | null | undefined;
  small?: boolean;
}) {
  if (!status) return <span className="badge muted">—</span>;
  return (
    <span
      className={`badge ${STATUS_TONES[status] ?? "muted"}${small ? " small" : ""}`}
    >
      {statusLabel(status)}
    </span>
  );
}

export function Loading({ label = "加载中…" }: { label?: string }) {
  return (
    <div className="state-block" role="status">
      <span className="spinner" aria-hidden />
      {label}
    </div>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="state-block empty">
      <div className="state-title">{title}</div>
      {hint ? <div className="state-hint">{hint}</div> : null}
    </div>
  );
}

export function ErrorState({
  title,
  detail,
  action,
}: {
  title: string;
  detail?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="state-block error" role="alert">
      <div className="state-title">{title}</div>
      {detail ? <div className="state-hint">{detail}</div> : null}
      {action ? <div className="state-action">{action}</div> : null}
    </div>
  );
}

export function Forbidden({ detail }: { detail?: string }) {
  return (
    <ErrorState
      title="403 — 无权访问该页面"
      detail={detail ?? "此页面仅限 kb-admin 角色使用。"}
      action={
        <Link className="btn" href="/documents">
          返回文档列表
        </Link>
      }
    />
  );
}

export function NotFound({ what }: { what: string }) {
  return (
    <ErrorState
      title={`404 — ${what}不存在或无权访问`}
      detail="内容可能已被删除，或当前身份没有访问权限。"
      action={
        <Link className="btn" href="/documents">
          返回文档列表
        </Link>
      }
    />
  );
}

export function ApiErrorState({
  code,
  message,
}: {
  code: string;
  message: string;
}) {
  return <ErrorState title={`请求失败（${code}）`} detail={message} />;
}

export function Pager({
  offset,
  limit,
  total,
  baseParams,
  basePath,
}: {
  offset: number;
  limit: number;
  total: number;
  baseParams: Record<string, string | undefined>;
  basePath: string;
}) {
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  const href = (nextOffset: number) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(baseParams)) {
      if (v) qs.set(k, v);
    }
    if (nextOffset > 0) qs.set("offset", String(nextOffset));
    const q = qs.toString();
    return q ? `${basePath}?${q}` : basePath;
  };
  return (
    <div className="pager">
      <span className="pager-info">
        第 {page} / {pages} 页 · 共 {total} 条
      </span>
      <div className="pager-btns">
        {offset > 0 ? (
          <Link className="btn small" href={href(Math.max(0, offset - limit))}>
            上一页
          </Link>
        ) : (
          <span className="btn small disabled">上一页</span>
        )}
        {offset + limit < total ? (
          <Link className="btn small" href={href(offset + limit)}>
            下一页
          </Link>
        ) : (
          <span className="btn small disabled">下一页</span>
        )}
      </div>
    </div>
  );
}
