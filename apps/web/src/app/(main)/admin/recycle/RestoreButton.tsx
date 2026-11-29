"use client";

/**
 * 回收站的恢复按钮（产品化 P0-3 / ADR-0008）。
 * 只负责交互与呈现：谁能恢复、文档在不在、是否重复恢复全部由服务端裁决。
 */
import { useEffect, useState } from "react";
import { apiCall } from "@/lib/client";
import type { ApiErrorBody } from "@/lib/types";

/** 恢复成功后的提示经整页刷新带回（sessionStorage），只显示一次 */
export function RecycleNotice() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const raw = window.sessionStorage.getItem("kb.recycle.notice");
    if (!raw) return;
    window.sessionStorage.removeItem("kb.recycle.notice");
    try {
      setText(JSON.parse(raw) as string);
    } catch {
      // 不是我们写的内容：忽略
    }
  }, []);
  if (!text) return null;
  return (
    <div className="alert ok" role="status">
      {text}
    </div>
  );
}

export function RestoreButton({ docId }: { docId: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn small"
      type="button"
      disabled={busy}
      onClick={async () => {
        if (
          !window.confirm(
            `恢复文档 ${docId}？将取回原文件作为一个新版本重新走扫描、解析、发布——内容重新可见需要等发布完成。`,
          )
        ) {
          return;
        }
        setBusy(true);
        const res = await apiCall<{ version_id: string } & ApiErrorBody>(
          `admin/recycle/${encodeURIComponent(docId)}/restore`,
          {
            method: "POST",
          },
        );
        setBusy(false);
        if (res.ok) {
          window.sessionStorage.setItem(
            "kb.recycle.notice",
            JSON.stringify(
              `已恢复文档 ${docId}（新版本 ${res.data.version_id}），正在重新走扫描、解析与发布——完成后内容重新可见。`,
            ),
          );
          window.location.reload();
        } else {
          window.alert(res.data?.error?.message ?? "恢复失败");
        }
      }}
    >
      {busy ? "恢复中…" : "恢复"}
    </button>
  );
}
