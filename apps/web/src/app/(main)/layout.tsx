/** 应用壳（角色自适应信息架构，方案 A）：左侧边栏导航 + 顶栏（面包屑/用户菜单）。
 *  治理待办徽标：管理员会话时服务端并行取三队列计数（前 100 条内真实条数，口径与
 *  工作台待办一致），失败静默降级为不显示——徽标是提醒增强，不阻塞导航渲染。 */
import { Sidebar } from "@/components/Sidebar";
import { Topbar } from "@/components/Topbar";
import { requireSession } from "@/lib/auth";
import { apiJson } from "@/lib/api";
import { isAdminRole } from "@/lib/roles";
import type { FeedbackReviewItem, QualityReviewItem } from "@/lib/types";

export const dynamic = "force-dynamic";

/** 治理待办计数（各队列前 100 条内真实条数；全部失败返 undefined，不显示徽标） */
async function loadGovTodoCount(token: string): Promise<number | undefined> {
  const out = await Promise.all([
    apiJson<{ items: QualityReviewItem[] }>(
      "/admin/quality-review?status=pending&limit=100",
      {
        token,
      },
    )
      .then((d) => d.items.length)
      .catch(() => undefined),
    apiJson<{ items: FeedbackReviewItem[] }>("/admin/feedback?limit=100", {
      token,
    })
      .then((d) => d.items.length)
      .catch(() => undefined),
    apiJson<{ pages: { claim_counts?: { draft?: number } }[] }>(
      "/wiki/admin/pages?limit=100",
      {
        token,
      },
    )
      .then(
        (d) => d.pages.filter((p) => (p.claim_counts?.draft ?? 0) > 0).length,
      )
      .catch(() => undefined),
  ]);
  if (out.every((v) => v === undefined)) return undefined;
  return out.reduce<number>((acc, v) => acc + (v ?? 0), 0);
}

export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  const isAdmin = isAdminRole(session.me?.roles);
  const govTodoCount = isAdmin
    ? await loadGovTodoCount(session.access_token)
    : undefined;
  return (
    <div className="shell">
      <Sidebar me={session.me} govTodoCount={govTodoCount} />
      <div className="app-col">
        <Topbar me={session.me} />
        <main className="app-main">{children}</main>
      </div>
    </div>
  );
}
