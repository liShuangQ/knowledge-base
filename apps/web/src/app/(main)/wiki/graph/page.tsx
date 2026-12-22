/**
 * P1-10 ③：文档 ↔ Wiki 关系图页（服务端取数 + 客户端 SVG 交互图）。
 * 页面只负责读取已按当前主体过滤的图数据；节点/边的可见性事实仍由 API 裁决。
 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type { WikiGraphView } from "@/lib/types";
import { ApiErrorState } from "@/components/ui";
import { WikiGraphCanvas } from "./WikiGraphCanvas";

export const dynamic = "force-dynamic";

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
  const { docs, pages } = graph;

  return (
    <div>
      <div className="page-head">
        <Link href="/wiki" className="page-back">
          ← 返回 Wiki 知识库
        </Link>
        <h1 className="page-title">文档与知识页关系图</h1>
        <p className="page-sub">
          蓝：文档 · 紫：知识页 · 连线 =
          溯源关系；搜索、缩放、拖拽并点击节点查看关系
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
        <WikiGraphCanvas graph={graph} />
      )}
    </div>
  );
}
