/**
 * P1-10 ①：Wiki 用户阅读面（列表/正文）。
 * 服务端取数（token 不出客户端）；零可见 claim 的页面不出列表；
 * 详情按 claim 级权限动态投影（标题交集投影防敏感实体名泄露）。
 * /wiki → 列表；/wiki?select=<pageId> → 该页正文（同页返回，避免独立路由
 * 的 404 语义分裂——投影端点 404 与「无权」同形）。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type { WikiPageItem, WikiPageProjection } from "@/lib/types";
import { ApiErrorState } from "@/components/ui";

export const dynamic = "force-dynamic";

const STATUS_BADGE: Record<string, string> = {
  active: "ok",
  deprecated: "muted",
};

export default async function WikiPage({
  searchParams,
}: {
  searchParams: Promise<{ select?: string; q?: string }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const selected = params.select;
  try {
    // 详情视图：优先取投影（选中页）
    if (selected) {
      const projection = await apiJson<WikiPageProjection>(
        `/wiki/pages/${encodeURIComponent(selected)}`,
        { token: session.access_token },
      ).catch((err) => {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      });
      if (projection) {
        return <WikiDetail projection={projection} />;
      }
      // 选中页不可见/不存在 → 落回列表并提示
    }
    const q = params.q?.trim() || undefined;
    const data = await apiJson<{ pages: WikiPageItem[] }>(
      q
        ? `/wiki/pages?limit=50&q=${encodeURIComponent(q)}`
        : "/wiki/pages?limit=50",
      { token: session.access_token },
    );
    return (
      <WikiList pages={data.pages ?? []} q={q ?? ""} selected={selected} />
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}

function WikiList({
  pages,
  q,
  selected,
}: {
  pages: WikiPageItem[];
  q: string;
  selected?: string;
}) {
  return (
    <div>
      <div className="page-head">
        <h1 className="page-title">Wiki 知识库</h1>
        <p className="page-sub">
          从已发布文档自动汇编的知识页——每条知识都可溯源到原文档
        </p>
      </div>
      {selected ? (
        <div className="alert warn">
          该页面不存在或当前对你不可见（内容可能已更新或权限已变化）
        </div>
      ) : null}
      <form className="wiki-search" method="get" action="/wiki">
        <input
          type="search"
          name="q"
          defaultValue={q}
          placeholder="搜索知识页标题（实体名）"
          aria-label="搜索知识页"
        />
        <button className="btn" type="submit">
          搜索
        </button>
      </form>
      {pages.length === 0 ? (
        <div className="state-block empty">
          <div className="state-title">
            {q ? "没有匹配的知识页" : "暂无知识页"}
          </div>
          <div className="state-hint">
            {q
              ? "换个关键词试试；标题投影需页面全部内容对你可见"
              : "知识页从已发布文档自动汇编——上传并发布文档后，相关实体的知识页会自动出现"}
          </div>
          <div style={{ marginTop: 10 }}>
            <Link className="btn" href="/upload">
              上传文档
            </Link>
          </div>
        </div>
      ) : (
        <div className="wiki-grid">
          {pages.map((p) => (
            <Link
              key={p.page_id}
              href={`/wiki?select=${encodeURIComponent(p.page_id)}`}
              className="wiki-card"
            >
              <div className="wiki-card-head">
                <span className="wiki-card-title">
                  {p.title ?? p.entity_name ?? "知识页（标题不可见）"}
                </span>
                <span className={`badge ${STATUS_BADGE[p.status] ?? "muted"}`}>
                  {p.status === "active" ? "生效" : p.status}
                </span>
              </div>
              <div className="wiki-card-meta">
                可见知识点 {p.visible_claims}/{p.total_active_claims}
                {p.visible_claims < p.total_active_claims
                  ? "（部分内容无权查看）"
                  : ""}
                <span className="mono muted" style={{ fontSize: 11 }}>
                  {" "}
                  · v{p.page_version}
                </span>
              </div>
            </Link>
          ))}
        </div>
      )}
      <div className="card" style={{ marginTop: 16 }}>
        <h2 className="card-title">
          什么是 Wiki 知识库？
          <span className="hint">自动汇编 · 逐条溯源 · 权限到条</span>
        </h2>
        <p className="muted" style={{ fontSize: 13, lineHeight: 1.7 }}>
          系统从已发布的文档中提取关键事实（知识点），按实体自动汇编成知识页。
          你看到的每条知识点都标注了原文档来源；只能看到你有权限的文档贡献的知识点
          （标题在你无法看到全部内容时会被隐藏）。
          <Link href="/wiki/graph" className="wiki-inline-link">
            查看文档与知识页的关系图 →
          </Link>
        </p>
      </div>
    </div>
  );
}

function WikiDetail({ projection }: { projection: WikiPageProjection }) {
  const title =
    projection.title ?? projection.entity_name ?? "知识页（标题不可见）";
  return (
    <div>
      <div className="page-head">
        <Link href="/wiki" className="page-back">
          ← 返回列表
        </Link>
        <h1 className="page-title">{title}</h1>
        <p className="page-sub">
          {projection.title
            ? `共 ${projection.claims.length} 条可见知识点`
            : "标题对你不可见（存在无权查看的知识点）"}
        </p>
      </div>
      <div className="card">
        {projection.summary ? (
          <p className="wiki-summary">{projection.summary}</p>
        ) : null}
        <ol className="wiki-claims">
          {projection.claims.map((c) => (
            <li key={c.claim_id} className="wiki-claim">
              <p className="wiki-claim-text">{c.text}</p>
              <div className="wiki-claim-sources">
                来源：
                {c.sources.map((s) => (
                  <Link
                    key={`${s.doc_id}/${s.version_id}`}
                    href={`/documents/${encodeURIComponent(s.doc_id)}`}
                    className="wiki-src"
                  >
                    {shortDocId(s.doc_id)}
                  </Link>
                ))}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

function shortDocId(docId: string): string {
  // doc:upload-30fe589d-fd… → 取前 2 段压缩展示（详情页有完整信息）
  const parts = docId.split("-");
  return parts.length > 2 ? `${parts.slice(0, 2).join("-")}…` : docId;
}
