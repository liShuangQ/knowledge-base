"use client";

/** 顶栏（信息架构方向A）：面包屑 + 通知 + 用户菜单。主导航职责已移交侧边栏。 */
import type { MeInfo } from "@/lib/types";
import { AvatarMenu } from "./AvatarMenu";
import { Crumb } from "./Crumb";
import { NotificationBell } from "./NotificationBell";

export function Topbar({
  me,
  navOpen = false,
  onMenu,
}: {
  me: MeInfo | null;
  navOpen?: boolean;
  onMenu?: () => void;
}) {
  return (
    <header className="topbar">
      {onMenu ? (
        <button
          type="button"
          className="nav-toggle"
          aria-label={navOpen ? "关闭导航" : "打开导航"}
          aria-expanded={navOpen}
          aria-controls="app-sidebar"
          onClick={onMenu}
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
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
      ) : null}
      <Crumb />
      <div className="topbar-right">
        {me ? <NotificationBell /> : null}
        {me ? <AvatarMenu me={me} /> : null}
      </div>
    </header>
  );
}
