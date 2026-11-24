/**
 * 身份与权限（admin）：用户与用户组管理（产品化 P0-1，ADR-0006）。
 * 页面本身只做视图切换；数据与操作在客户端面板里经 BFF 代理完成。
 * 本页不做任何权限判断：管理区壳（layout）只管显隐，对象归属、可写字段、
 * 变更是否即时生效全部由服务端裁决。
 */
import Link from "next/link";
import { GroupsPanel, UsersPanel } from "./IdentityPanels";

export const dynamic = "force-dynamic";

interface SearchParams {
  tab?: string;
}

export default async function IdentityAdminPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tab = (await searchParams).tab === "groups" ? "groups" : "users";
  return (
    <div>
      <div className="page-head">
        <h1 className="page-title">身份与权限</h1>
        <p className="page-sub">
          管理本租户的用户与用户组。授权按用户组批量继承：先建组、拉人，再到授权矩阵里给组授权。
        </p>
      </div>
      <nav className="tabs" aria-label="身份管理视图">
        <Link
          href="/admin/identity"
          className={tab === "users" ? "active" : undefined}
        >
          用户
        </Link>
        <Link
          href="/admin/identity?tab=groups"
          className={tab === "groups" ? "active" : undefined}
        >
          用户组
        </Link>
        <Link href="/admin/access">授权矩阵 →</Link>
      </nav>
      {tab === "users" ? <UsersPanel /> : <GroupsPanel />}
    </div>
  );
}
