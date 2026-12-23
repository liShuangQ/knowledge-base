/**
 * 工作台（角色自适应落地页，方案 A）：
 * - 普通用户（ask-first）：大搜索 +「每个答案都有出处」可信叙事 + 最近更新 +
 *   快捷操作；权限上下文折叠为「我能看什么？」次级层（不再平铺调试字段）
 * - kb-admin（task-first）：今日任务（等你的事/最近更新）+ 顶部保留提问框
 *   （角色是倾向不是牢笼）+ 权限上下文折叠
 * - e2e 锚点：.nav-user-name / .nav-user-sub 保留在「我能看什么？」卡内（auth.spec 断言）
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
import { isAdminRole, resolveBehavior } from "@/lib/roles";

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
      `/admin/feedback?status=open&limit=${QUEUE_LIMIT}`,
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

/** 权限上下文（折叠为次级层）：e2e 锚点 nav-user-name / nav-user-sub 在此 */
function PermContext({ me }: { me: MeInfo }) {
  return (
    <details className="card home-perm">
      <summary>
        <span>我能看什么？</span>
        <span className="hint">点开查看权限范围 · 由服务端 PDP 统一裁决</span>
      </summary>
      <div className="kv">
        <span>
          <span className="k">主体：</span>
          <span className="mono nav-user-name">{me.principal_id}</span>
        </span>
        <span className="nav-user-sub">
          <span className="k">上下文：</span>
          租户 {me.tenant_id} · {me.group_ids.join(" / ") || "无组"} · 密级{" "}
          {me.classification_clearance} · 代际 {me.authz_generation}
        </span>
      </div>
      <p className="muted home-note">
        未授权内容不进入检索结果、答案与日志；授权代际提升后缓存立即失效。
      </p>
    </details>
  );
}

/** 提问框（GET /ask?q=…，问答页接收预填；两种落地页都保留） */
function AskBar({ big }: { big?: boolean }) {
  return (
    <form
      className={`card home-ask${big ? " home-ask-big" : ""}`}
      action="/ask"
      method="get"
    >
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
  );
}

/** 最近更新列表（两种落地共用；服务端 PDP 已过滤，本页不做权限判断） */
function RecentList({ items }: { items: DocumentListItem[] }) {
  if (items.length === 0) {
    return (
      <EmptyState title="暂无可见文档" hint="文档不存在、未授权或尚未上传。" />
    );
  }
  return (
    <ul className="home-list">
      {items.map((doc) => (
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
              {AUTHORITY_LABELS[doc.authority_level] ?? doc.authority_level}
            </div>
          </div>
          <div className="home-list-meta">
            <StatusBadge status={doc.latest_status} />
            <div className="muted home-time">{formatTime(doc.updated_at)}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export default async function HomePage() {
  const session = await requireSession();
  const me = session.me;
  if (!me) {
    return <ApiErrorState code="401" message="会话已过期，请重新登录" />;
  }
  const isAdmin = isAdminRole(me.roles);
  const behavior = resolveBehavior(me.roles);
  try {
    const recent = await apiJson<{ items: DocumentListItem[]; total: number }>(
      `/documents?limit=${RECENT_LIMIT}`,
      { token: session.access_token },
    );
    const todos = isAdmin ? await loadTodoCounts(session.access_token) : null;
    const total = recent.total;
    const items = recent.items;

    /* ---------------- 普通用户落地：问答优先（搜索即首页） ---------------- */
    if (behavior.landing === "ask-first") {
      return (
        <div>
          <div className="hero-band ask-hero">
            <h1 className="page-title">问你的知识库，每个答案都有出处</h1>
            <p className="page-sub">
              答案只引用你权限内、且通过引用校验的文档证据；来源更新后答案自动失效。
            </p>
          </div>
          <AskBar big />
          <div className="home-grid">
            <div className="card">
              <h2 className="card-title">
                最近更新
                <span className="hint">你的身份可见 · 按更新时间倒序</span>
              </h2>
              <RecentList items={items} />
              <p className="home-more">
                <Link className="muted-link" href="/documents">
                  查看全部文档 →
                </Link>
              </p>
            </div>
            <div className="stack-home">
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
              <PermContext me={me} />
            </div>
          </div>
        </div>
      );
    }

    /* ---------------- 管理员落地：今日任务 ---------------- */
    return (
      <div>
        <div className="page-head split">
          <div>
            <h1 className="page-title">
              {greeting()}，{displayName(me)}
            </h1>
            <p className="page-sub">
              今日任务：{totalOf(todos)} 项治理待办 · 知识库共有 {total} 份文档
            </p>
          </div>
          <AskBar />
        </div>

        <div className="home-grid">
          <div className="card">
            <h2 className="card-title">
              等你的事
              <span className="hint">
                按优先级 · 各队列前 {QUEUE_LIMIT} 条内计数
              </span>
            </h2>
            <div className="todo-row">
              <span>质量复核 · 待裁决</span>
              <span className="todo-num">{todos?.review ?? "—"}</span>
            </div>
            <div className="todo-row">
              <span>反馈队列 · 待审核</span>
              <span className="todo-num">{todos?.feedback ?? "—"}</span>
            </div>
            <div className="todo-row">
              <span>Wiki · 含待审 claim 的页面</span>
              <span className="todo-num">{todos?.wikiPages ?? "—"}</span>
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

          <div className="card">
            <h2 className="card-title">
              最近更新
              <span className="hint">你的身份可见 · 按更新时间倒序</span>
            </h2>
            <RecentList items={items} />
            <p className="home-more">
              <Link className="muted-link" href="/documents">
                查看全部文档 →
              </Link>
            </p>
          </div>
        </div>

        <PermContext me={me} />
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

function totalOf(todos: TodoCounts | null): number {
  if (!todos) return 0;
  return (todos.review ?? 0) + (todos.feedback ?? 0) + (todos.wikiPages ?? 0);
}
