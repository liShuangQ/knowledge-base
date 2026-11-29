"use client";

/**
 * 侧边栏导航（信息架构方向A：侧边栏控制台）。
 * - 分组：主要页面（全部用户）/ 知识治理（仅 kb-admin 可见）/ 平台（仅 kb-admin）
 * - ACL 语义：本组件只做显隐；页面与接口权限仍由服务端 PDP 统一裁决
 * - 上传是动作不是目的地：以侧边栏顶部主按钮呈现，而非导航项
 * - /admin/wiki 用原生 <a>：prod 构建下 Next 软导航到该页被静默中止
 *   （直链/整页加载正常，详见 admin/wiki/_components/WikiOverview.tsx 头注释）
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { MeInfo } from "@/lib/types";

function ItemIcon({ kind }: { kind: ItemKind }) {
  const paths: Record<ItemKind, React.ReactNode> = {
    home: (
      <>
        <path d="m3 11 9-8 9 8" />
        <path d="M5 9.8V21h14V9.8" />
      </>
    ),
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

type ItemKind =
  | "home"
  | "ask"
  | "docs"
  | "gov"
  | "review"
  | "feedback"
  | "wiki"
  | "ops"
  | "chart"
  | "users"
  | "lock"
  | "folder"
  | "trash"
  | "plus";

const USER_ITEMS: { href: string; label: string; icon: ItemKind }[] = [
  { href: "/", label: "工作台", icon: "home" },
  { href: "/ask", label: "知识问答", icon: "ask" },
  { href: "/documents", label: "文档库", icon: "docs" },
];

const GOV_ITEMS: {
  href: string;
  label: string;
  icon: ItemKind;
  /** /admin 是知识治理组的根页：仅精确匹配，避免吃掉 /admin/* 子页高亮 */
  exact?: boolean;
}[] = [
  { href: "/admin", label: "文档治理", icon: "gov", exact: true },
  { href: "/admin/review", label: "质量复核", icon: "review" },
  { href: "/admin/feedback", label: "反馈队列", icon: "feedback" },
];

export function Sidebar({ me }: { me: MeInfo | null }) {
  const pathname = usePathname();
  const isAdmin = me?.roles.includes("kb-admin") ?? false;
  const isActive = (item: { href: string; exact?: boolean }) =>
    item.exact
      ? pathname === item.href
      : pathname === item.href || pathname.startsWith(`${item.href}/`);

  function navItem(item: {
    href: string;
    label: string;
    icon: ItemKind;
    exact?: boolean;
  }) {
    const cls = `sb-item${isActive(item) ? " on" : ""}`;
    if (item.href === "/admin/wiki") {
      return (
        <a key={item.href} href={item.href} className={cls}>
          <ItemIcon kind={item.icon} />
          {item.label}
        </a>
      );
    }
    return (
      <Link key={item.href} href={item.href} className={cls}>
        <ItemIcon kind={item.icon} />
        {item.label}
      </Link>
    );
  }

  return (
    <aside className="sidebar">
      <Link className="sb-brand" href="/">
        <span className="sb-brand-mark" aria-hidden="true">
          <ItemIcon kind="docs" />
        </span>
        企业知识库
      </Link>
      <Link className="sb-upload" href="/upload">
        <ItemIcon kind="plus" />
        上传文档
      </Link>
      {/* nav-links：e2e（auth.spec）以该类断言「管理入口仅 kb-admin 可见」 */}
      <nav className="nav-links sb-nav" aria-label="主导航">
        {USER_ITEMS.map(navItem)}
        {isAdmin ? (
          <>
            <div className="sb-group-head">知识治理</div>
            {GOV_ITEMS.map(navItem)}
            {navItem({ href: "/admin/wiki", label: "Wiki 治理", icon: "wiki" })}
            {navItem({
              href: "/admin/recycle",
              label: "回收站",
              icon: "trash",
            })}
            <div className="sb-group-head">平台</div>
            {navItem({
              href: "/admin/spaces",
              label: "空间管理",
              icon: "folder",
            })}
            {navItem({
              href: "/admin/identity",
              label: "身份与权限",
              icon: "users",
            })}
            {navItem({
              href: "/admin/access",
              label: "授权矩阵",
              icon: "lock",
            })}
            {navItem({ href: "/admin/ops", label: "运维", icon: "ops" })}
            {navItem({ href: "/admin/eval", label: "评测中心", icon: "chart" })}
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
