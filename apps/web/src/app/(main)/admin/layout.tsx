import { requireSession } from "@/lib/auth";
import { Forbidden } from "@/components/ui";

/**
 * 管理区壳（信息架构方向A）：只承担 ACL 显隐（页面/接口权限仍在服务端 PDP）。
 * 页面标题由各子页页头承担；主导航由侧边栏「知识治理 / 平台」分组承担，
 * 不再有页内一级 tabs。/admin/wiki 的软导航规避见 Sidebar.tsx 头注释。
 */
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  if (!session.me?.roles.includes("kb-admin")) {
    return <Forbidden />;
  }
  return <>{children}</>;
}
