/**
 * P1-10 ③：文档 ↔ Wiki 关系图页（服务端取数 + 纯 SVG 自绘二部图）。
 * 左列文档节点（按贡献知识点数排序）、右列页面节点（按可见知识点数）、
 * 中间连线（透明度=权重归一）。点击节点跳转对应详情。
 * 无图可视化库依赖（硬规则 6：引入库须评审——纯 SVG 足够表达二部图）。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type { WikiGraphView } from "@/lib/types";
import { ApiErrorState } from "@/components/ui";

export const dynamic = "force-dynamic";

const W = 900;
const H = 640;
const PAD = 24;
const COL_W = 260; // 节点宽
const GAP = 30; // 节点垂直间距

export default async function WikiGraphPage() {
  const session = await requireSession();
  try {
    const data = await apiJson<WikiGraphView>(
      "/wiki/graph?maxDocs=24&maxPages=24",
      {
        token: session.access_token,
      },
    );
    return <WikiGraph graph={data} />;
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}

function WikiGraph({ graph }: { graph: WikiGraphView }) {
  const { docs, pages, edges } = graph;
  const n = Math.max(docs.length, pages.length);
  const height = Math.max(H, PAD * 2 + n * GAP);
  const leftX = PAD;
  const rightX = W - PAD - COL_W;
  const yOf = (i: number) => PAD + i * GAP + GAP / 2;
  const maxWeight = Math.max(1, ...edges.map((e) => e.weight));

  const docY = new Map(docs.map((d, i) => [d.doc_id, yOf(i)]));
  const pageY = new Map(pages.map((p, i) => [p.page_id, yOf(i)]));

  return (
    <div>
      <div className="page-head">
        <Link href="/wiki" className="page-back">
          ← 返回 Wiki 知识库
        </Link>
        <h1 className="page-title">文档与知识页关系图</h1>
        <p className="page-sub">
          左：文档（按贡献知识点数）· 右：知识页 · 连线 =
          溯源关系；你无权查看的文档不出现在图里
        </p>
      </div>
      {docs.length === 0 || pages.length === 0 ? (
        <div className="state-block empty">
          <div className="state-title">暂无可展示的关系</div>
          <div className="state-hint">
            知识页从已发布文档汇编而来——发布文档后，这里会出现文档与知识页的溯源关系
          </div>
          <div style={{ marginTop: 10 }}>
            <Link className="btn" href="/upload">
              上传文档
            </Link>
          </div>
        </div>
      ) : (
        <div className="card" style={{ overflowX: "auto" }}>
          <svg
            viewBox={`0 0 ${W} ${height}`}
            width="100%"
            role="img"
            aria-label="文档与知识页关系图"
            style={{ minWidth: 760, display: "block" }}
          >
            {/* 连线（先画，压在节点下层） */}
            {edges.map((e) => {
              const y1 = docY.get(e.doc_id);
              const y2 = pageY.get(e.page_id);
              if (y1 === undefined || y2 === undefined) return null;
              const alpha = 0.15 + (e.weight / maxWeight) * 0.5;
              return (
                <line
                  key={`${e.doc_id}-${e.page_id}`}
                  x1={leftX + COL_W}
                  y1={y1}
                  x2={rightX}
                  y2={y2}
                  stroke={`rgba(99, 91, 255, ${alpha.toFixed(2)})`}
                  strokeWidth={Math.min(6, 1 + e.weight * 0.5)}
                />
              );
            })}
            {/* 文档节点（左列） */}
            {docs.map((d, i) => (
              <a
                key={d.doc_id}
                href={`/documents/${encodeURIComponent(d.doc_id)}`}
              >
                <g>
                  <rect
                    x={leftX}
                    y={yOf(i) - 12}
                    width={COL_W}
                    height={24}
                    rx={6}
                    fill="rgba(10, 37, 64, 0.04)"
                    stroke="rgba(10, 37, 64, 0.25)"
                  />
                  <text
                    x={leftX + 8}
                    y={yOf(i) - 2}
                    fontSize="11"
                    fill="#0a2540"
                  >
                    {truncate(d.filename ?? d.doc_id, 22)}
                  </text>
                  <text
                    x={leftX + 8}
                    y={yOf(i) + 10}
                    fontSize="9"
                    fill="#635f6b"
                  >
                    {d.claim_count} 个知识点
                  </text>
                </g>
              </a>
            ))}
            {/* 页面节点（右列） */}
            {pages.map((p, i) => (
              <a
                key={p.page_id}
                href={`/wiki?select=${encodeURIComponent(p.page_id)}`}
              >
                <g>
                  <rect
                    x={rightX}
                    y={yOf(i) - 12}
                    width={COL_W}
                    height={24}
                    rx={6}
                    fill="rgba(99, 91, 255, 0.08)"
                    stroke="rgba(99, 91, 255, 0.45)"
                  />
                  <text
                    x={rightX + 8}
                    y={yOf(i) - 2}
                    fontSize="11"
                    fill="#0a2540"
                  >
                    {truncate(
                      p.title ?? p.entity_name ?? "知识页（标题不可见）",
                      20,
                    )}
                  </text>
                  <text
                    x={rightX + 8}
                    y={yOf(i) + 10}
                    fontSize="9"
                    fill="#635f6b"
                  >
                    {p.visible_claims} 条可见
                  </text>
                </g>
              </a>
            ))}
          </svg>
          <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
            共 {docs.length} 篇文档 · {pages.length} 个知识页 · {edges.length}{" "}
            条溯源关系 （图按当前权限过滤；点节点可跳详情）
          </p>
        </div>
      )}
    </div>
  );
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
