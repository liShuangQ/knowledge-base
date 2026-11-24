import { Sidebar } from "@/components/Sidebar";
import { Topbar } from "@/components/Topbar";
import { requireSession } from "@/lib/auth";

/** 应用壳（信息架构方向A）：左侧边栏导航 + 顶栏（面包屑/用户菜单） */
export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  return (
    <div className="shell">
      <Sidebar me={session.me} />
      <div className="app-col">
        <Topbar me={session.me} />
        <main className="app-main">{children}</main>
      </div>
    </div>
  );
}
