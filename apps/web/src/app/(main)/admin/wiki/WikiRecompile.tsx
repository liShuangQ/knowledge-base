"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody } from "@/lib/types";

/** 影响范围重编（POST /wiki/recompile）：指定 doc_id 或全量已发布版本 */
export function WikiRecompile() {
  const router = useRouter();
  const [docId, setDocId] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function recompile() {
    setBusy(true);
    setError(null);
    setMsg(null);
    const res = await apiCall<ApiErrorBody & { enqueued: number }>(
      "wiki/recompile",
      {
        method: "POST",
        body: jsonBody(docId.trim() ? { doc_id: docId.trim() } : {}),
      },
    );
    setBusy(false);
    if (res.ok) {
      setMsg(
        `已入队 ${res.data.enqueued} 个编译任务（异步执行，稍后刷新查看）`,
      );
      setTimeout(() => router.refresh(), 1500);
    } else {
      setError(res.data?.error?.message ?? `重编失败（HTTP ${res.status}）`);
    }
  }

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="form-row" style={{ margin: 0 }}>
        <div className="field" style={{ margin: 0, flex: 2 }}>
          <input
            type="text"
            value={docId}
            onChange={(e) => setDocId(e.target.value)}
            placeholder="doc_id（留空 = 全量已发布版本重编）"
          />
        </div>
        <button
          className="btn small"
          type="button"
          disabled={busy}
          onClick={() => void recompile()}
        >
          {busy ? "入队中…" : "触发重编"}
        </button>
      </div>
      {msg ? (
        <p className="muted" style={{ margin: "8px 0 0" }}>
          {msg}
        </p>
      ) : null}
      {error ? (
        <div className="alert danger" role="alert" style={{ marginTop: 8 }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
