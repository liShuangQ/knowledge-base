"use client";

/**
 * 侧边栏导航（角色自适应信息架构，方案 A）。
 * - 用户区：所有登录用户（知识问答 / 文档库；上传是动作按钮在顶部）
 * - 治理区：仅 kb-admin，收拢为「治理中心」单一入口（/admin）+ 待办徽标；
 *   进入 /admin/* 后在入口下展开治理子区（子区清单事实源：lib/roles.ts GOV_SECTIONS）
 * - /admin 根页本身仍是文档治理工作页（顶部带治理中心总览卡），未做路由迁移——
 *   e2e 13 处 goto("/admin") 不受影响
 * - ACL 语义不变：本组件只做显隐；页面与接口权限仍由服务端 PDP 统一裁决
 * - /admin/wiki 用原生 <a>：prod 构建下 Next 软导航到该页被静默中止
 *   （直链/整页加载正常，详见 admin/wiki/_components/WikiOverview.tsx 头注释）
 * - e2e（auth.spec）以 .nav-links 断言「治理中心」入口仅 kb-admin 可见
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { MeInfo } from "@/lib/types";
import { GOV_SECTIONS, isAdminRole } from "@/lib/roles";

function ItemIcon({ kind }: { kind: string }) {
  const paths: Record<string, React.ReactNode> = {
    ask: (
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    ),
    docs: (
      <>
        <path d="M4 19V5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2z" />
        <path d="M9 7h6M9 11h6" />
      </>
    ),
    gov: (
      <>
        <path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z" />
        <path d="m9 11.5 2 2 4-4.5" />
      </>
    ),
    review: (
      <>
        <rect x="3" y="3" width="18" height="18" rx="4" />
        <path d="m8.5 12 2.5 2.5 5-5" />
      </>
    ),
    feedback: (
      <>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        <path d="M8 9h8M8 12.5h5" />
      </>
    ),
    wiki: (
      <>
        <path d="M12 6.5C10 5 7 4.5 4 4.5v13c3 0 6 .5 8 2 2-1.5 5-2 8-2v-13c-3 0-6 .5-8 2z" />
        <path d="M12 6.5v13" />
      </>
    ),
    ops: <path d="M22 12h-4l-3 8-6-16-3 8H2" />,
    chart: (
      <>
        <path d="M4 19v-7" />
        <path d="M10 19V5" />
        <path d="M16 19v-10" />
        <path d="M3 19h18" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    users: (
      <>
        <circle cx="9" cy="8" r="3.2" />
        <path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" />
        <path d="M15.5 5.4a3.2 3.2 0 0 1 0 4.9" />
        <path d="M17.6 14.3c1.6.7 2.6 2.3 2.9 4.4" />
      </>
    ),
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V7.5a4 4 0 0 1 8 0V11" />
      </>
    ),
    folder: (
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.4H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    ),
    trash: (
      <>
        <path d="M4 7h16" />
        <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
        <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
        <path d="M10 11v6M14 11v6" />
      </>
    ),
  };
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[kind]}
    </svg>
  );
}

export function Sidebar({
  me,
  govTodoCount,
  onNavigate,
}: {
  me: MeInfo | null;
  govTodoCount?: number;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const isAdmin = isAdminRole(me?.roles);
  const govOpen = isAdmin;
  const isActive = (item: { href: string; exact?: boolean }) =>
    item.exact
      ? pathname === item.href
      : pathname === item.href || pathname.startsWith(`${item.href}/`);

  function navItem(item: {
    href: string;
    label: string;
    icon: string;
    exact?: boolean;
  }) {
    const cls = `sb-item${isActive(item) ? " on" : ""}`;
    if (item.href === "/admin/wiki") {
      // prod 软导航规避：见文件头注释
      return (
        <a
          key={item.href}
          href={item.href}
          className={cls}
          onClick={onNavigate}
        >
          <ItemIcon kind={item.icon} />
          {item.label}
        </a>
      );
    }
    return (
      <Link
        key={item.href}
        href={item.href}
        className={cls}
        onClick={onNavigate}
      >
        <ItemIcon kind={item.icon} />
        {item.label}
      </Link>
    );
  }

  return (
    <aside className="sidebar" id="app-sidebar">
      <div className="sb-head">
        <Link className="sb-brand" href="/" onClick={onNavigate}>
          <span className="sb-brand-mark" aria-hidden="true">
            <ItemIcon kind="docs" />
          </span>
          企业知识库
        </Link>
        <button
          type="button"
          className="sb-close"
          aria-label="关闭导航"
          onClick={onNavigate}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <Link className="sb-upload" href="/upload" onClick={onNavigate}>
        <ItemIcon kind="plus" />
        上传文档
      </Link>
      {/* e2e（auth.spec）以 .nav-links 断言「治理中心」入口仅 kb-admin 可见 */}
      <nav className="nav-links sb-nav" aria-label="主导航">
        {navItem({ href: "/", label: "知识问答", icon: "ask" })}
        {navItem({ href: "/documents", label: "文档库", icon: "docs" })}
        {navItem({ href: "/wiki", label: "Wiki 知识库", icon: "wiki" })}

        {isAdmin ? (
          <>
            <div className="sb-group-head">管理</div>
            <Link
              href="/admin"
              className={`sb-item${isActive({ href: "/admin", exact: true }) ? " on" : ""}`}
              onClick={onNavigate}
            >
              <ItemIcon kind="gov" />
              治理中心
              {typeof govTodoCount === "number" && govTodoCount > 0 ? (
                <span
                  className="sb-badge"
                  aria-label={`${govTodoCount} 项待办`}
                >
                  {govTodoCount > 99 ? "99+" : govTodoCount}
                </span>
              ) : null}
            </Link>
            {govOpen ? (
              <div className="sb-gov-children">
                {GOV_SECTIONS.map((s) => navItem(s))}
              </div>
            ) : null}
          </>
        ) : null}
      </nav>
      <div className="sb-foot">
        可信 RAG：答案逐条挂证据，失效即失效。
        <br />
        未授权内容不进入答案与日志。
      </div>
    </aside>
  );
}
