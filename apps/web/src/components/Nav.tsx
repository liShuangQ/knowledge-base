/** 顶部导航：页面入口 + 当前用户/租户/组/权限上下文 + 登出 */
import Link from "next/link";
import type { MeInfo } from "@/lib/types";
import { LogoutButton } from "./LogoutButton";

export function Nav({ me }: { me: MeInfo | null }) {
  const isAdmin = me?.roles.includes("kb-admin") ?? false;
  return (
    <header className="nav">
      <div className="nav-inner">
        <Link className="nav-brand" href="/documents">
          企业知识库
        </Link>
        <nav className="nav-links" aria-label="主导航">
          <Link href="/documents">文档</Link>
          <Link href="/upload">上传</Link>
          <Link href="/ask">问答</Link>
          {isAdmin ? <Link href="/admin">管理</Link> : null}
        </nav>
        {me ? (
          <div className="nav-user">
            <div
              className="nav-user-meta"
              title={`${me.principal_id} · 授权代际 ${me.authz_generation}`}
            >
              <span className="nav-user-name">{me.principal_id}</span>
              <span className="nav-user-sub">
                租户 {me.tenant_id}
                {me.group_ids.length > 0
                  ? ` · ${me.group_ids.join(" / ")}`
                  : ""}
                {` · 密级 ${me.classification_clearance}`}
                {isAdmin ? " · kb-admin" : ""}
              </span>
            </div>
            <LogoutButton />
          </div>
        ) : null}
      </div>
    </header>
  );
}
