"use client";

/**
 * P0-5：顶栏通知铃铛（客户端轮询）。
 * 每 30s 拉未读数（轻量）；点开拉列表；单条/全部标记已读。
 * 通知点击带 doc_id 时跳文档详情。红线：后端已保证无内容字段。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { NotificationItem } from "@/lib/types";

const POLL_MS = 30_000;
const TYPE_ICONS: Record<string, string> = {
  quality_review_required: "🧐",
  document_published: "✅",
  document_parse_failed: "⚠️",
};

export function NotificationBell() {
  const router = useRouter();
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const pollUnread = useCallback(async () => {
    try {
      const res = await fetch("/api/proxy/notifications?limit=1", {
        headers: { accept: "application/json" },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { unread: number };
      setUnread(body.unread ?? 0);
    } catch {
      // 轮询失败静默（下次重试）
    }
  }, []);

  useEffect(() => {
    void pollUnread();
    const timer = setInterval(() => void pollUnread(), POLL_MS);
    return () => clearInterval(timer);
  }, [pollUnread]);

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [open]);

  async function loadList() {
    setLoading(true);
    try {
      const res = await fetch("/api/proxy/notifications?limit=30", {
        headers: { accept: "application/json" },
      });
      if (res.ok) {
        const body = (await res.json()) as {
          items: NotificationItem[];
          unread: number;
        };
        setItems(body.items ?? []);
        setUnread(body.unread ?? 0);
      }
    } catch {
      // 列表加载失败保留旧数据
    } finally {
      setLoading(false);
    }
  }

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) void loadList();
  }

  async function markRead(id: number) {
    await fetch(`/api/proxy/notifications/${id}/read`, { method: "PUT" }).catch(
      () => undefined,
    );
    setItems((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n)),
    );
    setUnread((u) => Math.max(0, u - 1));
  }

  async function markAllRead() {
    await fetch("/api/proxy/notifications/read-all", { method: "PUT" }).catch(
      () => undefined,
    );
    setItems((prev) => prev.map((n) => ({ ...n, read: true })));
    setUnread(0);
  }

  function onItem(n: NotificationItem) {
    if (!n.read) void markRead(n.id);
    if (n.doc_id) {
      setOpen(false);
      router.push(`/documents/${encodeURIComponent(n.doc_id)}`);
    }
  }

  return (
    <div className="notif-root" ref={rootRef}>
      <button
        type="button"
        className="notif-bell"
        aria-label={`通知（未读 ${unread}）`}
        onClick={toggle}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {unread > 0 ? (
          <span className="notif-badge">{unread > 99 ? "99+" : unread}</span>
        ) : null}
      </button>
      {open ? (
        <div className="notif-panel" role="dialog" aria-label="通知列表">
          <div className="notif-head">
            <span className="notif-title">通知</span>
            {unread > 0 ? (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void markAllRead()}
              >
                全部已读
              </button>
            ) : null}
          </div>
          <div className="notif-list">
            {loading && items.length === 0 ? (
              <p className="muted notif-empty">加载中…</p>
            ) : items.length === 0 ? (
              <p className="muted notif-empty">
                暂无通知——文档发布、待复核、解析失败会出现在这里
              </p>
            ) : (
              items.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className={`notif-item${n.read ? "" : " unread"}`}
                  onClick={() => onItem(n)}
                >
                  <span className="notif-ic" aria-hidden="true">
                    {TYPE_ICONS[n.type] ?? "📄"}
                  </span>
                  <span className="notif-body">
                    <span className="notif-text">{n.title}</span>
                    <span className="notif-time">
                      {new Date(n.created_at).toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </span>
                  {!n.read ? (
                    <span className="notif-dot" aria-hidden="true" />
                  ) : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
