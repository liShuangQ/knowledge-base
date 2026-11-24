"use client";

/**
 * 用户菜单（信息架构方向A）：身份上下文收纳进头像下拉，不再平铺顶栏。
 * 内容为 /me 真实字段；登出复用 LogoutButton（BFF 会话删除）。
 */
import { useEffect, useRef, useState } from "react";
import type { MeInfo } from "@/lib/types";
import { LogoutButton } from "./LogoutButton";

export function AvatarMenu({ me }: { me: MeInfo }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, [open]);

  const isAdmin = me.roles.includes("kb-admin");
  const initial = (
    me.principal_id.replace(/^user:/, "")[0] ?? "用"
  ).toUpperCase();

  return (
    <div className="avatar-menu" ref={ref}>
      <button
        type="button"
        className="avatar-btn"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label="用户菜单"
        onClick={() => setOpen((v) => !v)}
      >
        {initial}
      </button>
      <div className="avatar-pop" hidden={!open}>
        <div className="avatar-id">
          <span
            className="avatar-btn"
            style={{ width: 40, height: 40 }}
            aria-hidden="true"
          >
            {initial}
          </span>
          <div>
            <div style={{ fontWeight: 600, fontSize: 14 }}>
              {me.principal_id}
            </div>
            {/* 类名不可用 nav-user-sub：该类是 e2e 断言锚点，须全页唯一（在工作台权限上下文卡上） */}
            <div className="avatar-role" style={{ fontSize: 12 }}>
              {isAdmin ? "管理员 · kb-admin" : "成员"}
            </div>
          </div>
        </div>
        <div className="kv avatar-kv">
          <span>
            <span className="k">租户：</span>
            {me.tenant_id}
          </span>
          <span>
            <span className="k">组：</span>
            {me.group_ids.length > 0 ? me.group_ids.join(" / ") : "—"}
          </span>
          <span>
            <span className="k">密级上限：</span>
            {me.classification_clearance}
          </span>
          <span>
            <span className="k">授权代际：</span>
            <span className="mono">{me.authz_generation}</span>
          </span>
        </div>
        <LogoutButton />
      </div>
    </div>
  );
}
