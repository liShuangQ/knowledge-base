"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import type { MeInfo } from "@/lib/types";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";

/** 应用壳：桌面为固定侧边栏；≤960px 改为抽屉导航，避免侧边栏被压成巨型顶栏。 */
export function AppShell({
  me,
  govTodoCount,
  children,
}: {
  me: MeInfo | null;
  govTodoCount?: number;
  children: ReactNode;
}) {
  const [navOpen, setNavOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    setNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 960px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) setNavOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.body.classList.add("nav-open");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("nav-open");
    };
  }, [navOpen]);

  return (
    <div className={`shell${navOpen ? " nav-open" : ""}`}>
      <Sidebar
        me={me}
        govTodoCount={govTodoCount}
        onNavigate={() => setNavOpen(false)}
      />
      {navOpen ? (
        <button
          type="button"
          className="nav-mask"
          aria-label="关闭导航"
          onClick={() => setNavOpen(false)}
        />
      ) : null}
      <div className="app-col">
        <Topbar
          me={me}
          navOpen={navOpen}
          onMenu={() => setNavOpen((value) => !value)}
        />
        <main className="app-main">{children}</main>
      </div>
    </div>
  );
}
