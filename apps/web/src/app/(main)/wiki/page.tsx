/**
 * P1-10 ①：Wiki 用户阅读面（图谱/列表/正文）。
 * 服务端取数（token 不出客户端）；零可见 claim 的页面不出列表；
 * 详情按 claim 级权限动态投影（标题交集投影防敏感实体名泄露）。
 * /wiki → 知识关系图（默认）；/wiki?view=trace → 溯源图；
 * /wiki?view=list → 列表；/wiki?select=<pageId> → 正文。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type {
  WikiGraphView,
  WikiKnowledgeGraphView,
  WikiPageItem,
  WikiPageProjection,
} from "@/lib/types";
import { ApiErrorState, Pager } from "@/components/ui";
import { WikiGraphCanvas } from "./graph/WikiGraphCanvas";
import { WikiRelationCanvas } from "./relations/WikiRelationCanvas";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 12;

const STATUS_BADGE: Record<string, string> = {
  active: "ok",
  published: "ok",
  stale: "warn",
  conflict: "danger",
  draft: "muted",
  deprecated: "muted",
};

const STATUS_LABELS: Record<string, string> = {
  active: "生效",
  published: "已发布",
  stale: "来源已更新",
  conflict: "存在冲突",
  draft: "草稿",
  deprecated: "已废弃",
};

export default async function WikiPage({
  searchParams,
}: {
  searchParams: Promise<{
    select?: string;
    q?: string;
    view?: string;
    offset?: string;
  }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const selected = params.select;
  const view = selected
    ? "list"
    : params.view === "list"
      ? "list"
      : params.view === "trace"
        ? "trace"
        : "relations";
  const offset = Math.max(0, Number.parseInt(params.offset ?? "0", 10) || 0);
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
    if (view === "trace") {
      const graph = await apiJson<WikiGraphView>(
        "/wiki/graph?maxDocs=40&maxPages=40",
        { token: session.access_token },
      );
      return <WikiTraceViewPage graph={graph} />;
    }
    if (view === "relations") {
      const graph = await apiJson<WikiKnowledgeGraphView>(
        "/wiki/knowledge-graph?maxPages=60",
        { token: session.access_token },
      );
      return <WikiRelationsViewPage graph={graph} />;
    }
    const q = params.q?.trim() || undefined;
    const data = await apiJson<{ pages: WikiPageItem[] }>(
      q
        ? `/wiki/pages?limit=50&q=${encodeURIComponent(q)}`
        : "/wiki/pages?limit=50",
      { token: session.access_token },
    );
    return (
      <WikiList
        pages={data.pages ?? []}
        q={q ?? ""}
        selected={selected}
        offset={offset}
      />
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}

function WikiHeader({ view }: { view: "relations" | "trace" | "list" }) {
  return (
    <>
      <div className="page-head">
        <h1 className="page-title">Wiki 知识库</h1>
        <p className="page-sub">
          从已发布文档自动汇编的知识网络——概念彼此关联，每个知识点都可溯源到原文档
        </p>
      </div>
      <nav className="tabs" aria-label="Wiki 视图">
        <Link href="/wiki" className={view === "relations" ? "active" : ""}>
          知识关系图
        </Link>
        <Link
          href="/wiki?view=trace"
          className={view === "trace" ? "active" : ""}
        >
          溯源关系图
        </Link>
        <Link
          href="/wiki?view=list"
          className={view === "list" ? "active" : ""}
        >
          知识页列表
        </Link>
      </nav>
    </>
  );
}

function WikiRelationsViewPage({ graph }: { graph: WikiKnowledgeGraphView }) {
  const empty = graph.nodes.length === 0;
  return (
    <div>
      <WikiHeader view="relations" />
      {empty ? (
        <div className="state-block empty">
          <div className="state-title">暂无可展示的知识关系图</div>
          <div className="state-hint">
            知识页从已发布文档汇编而来——发布文档后，这里会出现概念节点与它们之间的关系
          </div>
          <div className="row-actions" style={{ justifyContent: "center" }}>
            <Link className="btn" href="/upload">
              上传文档
            </Link>
            <Link className="btn ghost" href="/wiki?view=list">
              查看知识页列表
            </Link>
          </div>
        </div>
      ) : (
        <>
          <WikiRelationCanvas graph={graph} />
          <div className="card" style={{ marginTop: 16 }}>
            <h2 className="card-title">
              什么是 Wiki 知识关系图？
              <span className="hint">自动汇编 · 彼此关联 · 逐条溯源</span>
            </h2>
            <p className="muted" style={{ fontSize: 13, lineHeight: 1.7 }}>
              每个节点是一个由已发布文档汇编出的知识页，连线表示知识页之间的关系：
              实线是知识点正文中相互提及，虚线是共享同一业务编号。图只展示当前身份有权看到的知识页，
              标题在页面存在无权查看内容时会被隐藏。
              <Link href="/wiki?view=trace" className="wiki-inline-link">
                查看文档溯源关系 →
              </Link>
            </p>
          </div>
        </>
      )}
    </div>
  );
}

function WikiTraceViewPage({ graph }: { graph: WikiGraphView }) {
  const empty = graph.docs.length === 0 || graph.pages.length === 0;
  return (
    <div>
      <WikiHeader view="trace" />
      {empty ? (
        <div className="state-block empty">
          <div className="state-title">暂无可展示的溯源关系</div>
          <div className="state-hint">
            知识页从已发布文档汇编而来——发布文档后，这里会出现文档与知识页的溯源关系
          </div>
          <div className="row-actions" style={{ justifyContent: "center" }}>
            <Link className="btn" href="/upload">
              上传文档
            </Link>
            <Link className="btn ghost" href="/wiki?view=list">
              查看知识页列表
            </Link>
          </div>
        </div>
      ) : (
        <>
          <WikiGraphCanvas graph={graph} />
          <div className="card" style={{ marginTop: 16 }}>
            <h2 className="card-title">
              什么是 Wiki 溯源关系图？
              <span className="hint">自动汇编 · 逐条溯源 · 权限到条</span>
            </h2>
            <p className="muted" style={{ fontSize: 13, lineHeight: 1.7 }}>
              蓝色节点是已发布文档，紫色节点是由其知识点汇编出的知识页；连线表示来源关系。
              点击节点可查看关联文档或知识页，图按当前身份权限实时过滤。
              <Link href="/wiki" className="wiki-inline-link">
                查看知识关系图 →
              </Link>
            </p>
          </div>
        </>
      )}
    </div>
  );
}

function WikiList({
  pages,
  q,
  selected,
  offset,
}: {
  pages: WikiPageItem[];
  q: string;
  selected?: string;
  offset: number;
}) {
  const total = pages.length;
  const maxOffset = Math.max(
    0,
    Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE,
  );
  const pageOffset = Math.min(offset, maxOffset);
  const pageItems = pages.slice(pageOffset, pageOffset + PAGE_SIZE);
  return (
    <div>
      <WikiHeader view="list" />
      {selected ? (
        <div className="alert warn">
          该页面不存在或当前对你不可见（内容可能已更新或权限已变化）
        </div>
      ) : null}
      <form className="wiki-search" method="get" action="/wiki">
        <input type="hidden" name="view" value="list" />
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
      {total === 0 ? (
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
        <>
          <div className="wiki-grid">
            {pageItems.map((p) => (
              <Link
                key={p.page_id}
                href={`/wiki?select=${encodeURIComponent(p.page_id)}`}
                className="wiki-card"
              >
                <div className="wiki-card-head">
                  <span className="wiki-card-title">
                    {p.title ?? p.entity_name ?? "知识页（标题不可见）"}
                  </span>
                  <span
                    className={`badge ${STATUS_BADGE[p.status] ?? "muted"}`}
                  >
                    {STATUS_LABELS[p.status] ?? p.status}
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
          {total > PAGE_SIZE ? (
            <Pager
              offset={pageOffset}
              limit={PAGE_SIZE}
              total={total}
              baseParams={{ view: "list", q: q || undefined }}
              basePath="/wiki"
            />
          ) : null}
        </>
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
          <Link href="/wiki" className="wiki-inline-link">
            查看知识图谱 →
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
