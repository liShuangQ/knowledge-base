/**
 * 工作台（登录落地页，信息架构方向A）：
 * - 快捷提问（GET /ask?q=…，由问答页接收预填）
 * - 最近更新（/documents 前 5，服务端 PDP 已过滤，本页不做权限判断）
 * - 治理待办（仅 kb-admin；计数为各队列接口前 100 条内的真实条数）
 * - 权限上下文（/me 真实字段）
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { AUTHORITY_LABELS } from "@/lib/constants";
import { formatTime } from "@/lib/format";
import type {
  DocumentListItem,
  FeedbackReviewItem,
  MeInfo,
  QualityReviewItem,
} from "@/lib/types";
import { ApiErrorState, EmptyState, StatusBadge } from "@/components/ui";

export const dynamic = "force-dynamic";

const RECENT_LIMIT = 5;
const QUEUE_LIMIT = 100;

interface TodoCounts {
  review?: number;
  feedback?: number;
  wikiPages?: number;
}

interface WikiPageLite {
  claim_counts?: { draft?: number };
}

/** 拉取各待办队列计数；单个队列失败不影响其余（失败显示 —） */
async function loadTodoCounts(token: string): Promise<TodoCounts> {
  const out: TodoCounts = {};
  await Promise.all([
    apiJson<{ items: QualityReviewItem[] }>(
      `/admin/quality-review?status=pending&limit=${QUEUE_LIMIT}`,
      { token },
    )
      .then((d) => {
        out.review = d.items.length;
      })
      .catch(() => undefined),
    apiJson<{ items: FeedbackReviewItem[] }>(
      `/admin/feedback?limit=${QUEUE_LIMIT}`,
      {
        token,
      },
    )
      .then((d) => {
        out.feedback = d.items.length;
      })
      .catch(() => undefined),
    apiJson<{ pages: WikiPageLite[] }>(
      `/wiki/admin/pages?limit=${QUEUE_LIMIT}`,
      {
        token,
      },
    )
      .then((d) => {
        out.wikiPages = d.pages.filter(
          (p) => (p.claim_counts?.draft ?? 0) > 0,
        ).length;
      })
      .catch(() => undefined),
  ]);
  return out;
}

function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? "上午好" : h < 18 ? "下午好" : "晚上好";
}

function displayName(me: MeInfo): string {
  // principal_id 形如 user:alice-sub；仅去掉主体类型前缀做展示，不造显示名
  return me.principal_id.replace(/^user:/, "");
}

function SearchIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </svg>
  );
}

export default async function HomePage() {
  const session = await requireSession();
  const me = session.me;
  if (!me) {
    return <ApiErrorState code="401" message="会话已过期，请重新登录" />;
  }
  const isAdmin = me.roles.includes("kb-admin");
  try {
    const recent = await apiJson<{ items: DocumentListItem[]; total: number }>(
      `/documents?limit=${RECENT_LIMIT}`,
      { token: session.access_token },
    );
    const todos = isAdmin ? await loadTodoCounts(session.access_token) : null;
    return (
      <div>
        <div className="page-head split">
          <div>
            <h1 className="page-title">
              {greeting()}，{displayName(me)}
            </h1>
            <p className="page-sub">
              这是你的知识库工作台：从这里提问、找文档，或处理治理待办。
            </p>
          </div>
          <div className="ctx-badges" aria-label="当前身份上下文">
            {isAdmin ? <span className="badge-ctx brand">kb-admin</span> : null}
            <span className="badge-ctx">租户 {me.tenant_id}</span>
            <span className="badge-ctx">
              组 {me.group_ids.length > 0 ? me.group_ids.join(" / ") : "—"}
            </span>
            <span className="badge-ctx">
              密级 {me.classification_clearance}
            </span>
          </div>
        </div>

        <form className="card home-ask" action="/ask" method="get">
          <span className="home-ask-icon" aria-hidden="true">
            <SearchIcon />
          </span>
          <input
            name="q"
            type="text"
            placeholder="向知识库提问，例如：差旅住宿报销上限是多少？"
            aria-label="向知识库提问"
          />
          <button className="btn" type="submit">
            提问
          </button>
        </form>

        <div className="home-grid">
          <div className="card">
            <h2 className="card-title">
              最近更新
              <span className="hint">你的身份可见 · 按更新时间倒序</span>
            </h2>
            {recent.items.length === 0 ? (
              <EmptyState
                title="暂无可见文档"
                hint="文档不存在、未授权或尚未上传。"
              />
            ) : (
              <ul className="home-list">
                {recent.items.map((doc) => (
                  <li key={doc.doc_id}>
                    <div>
                      <Link
                        className="home-list-link"
                        href={`/documents/${encodeURIComponent(doc.doc_id)}`}
                      >
                        {doc.latest_filename || doc.doc_id}
                      </Link>
                      <div className="mono muted home-list-sub">
                        {doc.doc_id} · {doc.domain ?? "—"} ·{" "}
                        {AUTHORITY_LABELS[doc.authority_level] ??
                          doc.authority_level}
                      </div>
                    </div>
                    <div className="home-list-meta">
                      <StatusBadge status={doc.latest_status} />
                      <div className="muted home-time">
                        {formatTime(doc.updated_at)}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="home-more">
              <Link className="muted-link" href="/documents">
                查看全部文档 →
              </Link>
            </p>
          </div>

          <div className="stack-home">
            {todos ? (
              <div className="card">
                <h2 className="card-title">
                  治理待办
                  <span className="hint">各队列前 {QUEUE_LIMIT} 条内计数</span>
                </h2>
                <div className="todo-row">
                  <span>质量复核 · 待裁决</span>
                  <span className="todo-num">{todos.review ?? "—"}</span>
                </div>
                <div className="todo-row">
                  <span>反馈队列 · 待审核</span>
                  <span className="todo-num">{todos.feedback ?? "—"}</span>
                </div>
                <div className="todo-row">
                  <span>Wiki · 含待审 claim 的页面</span>
                  <span className="todo-num">{todos.wikiPages ?? "—"}</span>
                </div>
                <div className="todo-actions">
                  <Link className="btn small" href="/admin/review">
                    打开质量复核
                  </Link>
                  <Link className="btn small ghost" href="/admin/feedback">
                    反馈队列
                  </Link>
                </div>
              </div>
            ) : null}

            <div className="card">
              <h2 className="card-title">快捷操作</h2>
              <div className="home-actions">
                <Link className="btn" href="/upload">
                  上传文档
                </Link>
                <Link className="btn ghost" href="/documents">
                  浏览文档库
                </Link>
                <Link className="btn ghost" href="/ask">
                  知识问答
                </Link>
              </div>
            </div>

            <div className="card">
              <h2 className="card-title">
                你的权限上下文
                <span className="hint">由服务端 PDP 统一裁决</span>
              </h2>
              <div className="kv">
                <span>
                  <span className="k">主体：</span>
                  <span className="mono nav-user-name">{me.principal_id}</span>
                </span>
                <span className="nav-user-sub">
                  <span className="k">上下文：</span>
                  租户 {me.tenant_id} · {me.group_ids.join(" / ") || "无组"} ·
                  密级 {me.classification_clearance} · 代际{" "}
                  {me.authz_generation}
                </span>
              </div>
              <p className="muted home-note">
                未授权内容不进入检索结果、答案与日志；授权代际提升后缓存立即失效。
              </p>
            </div>
          </div>
        </div>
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
