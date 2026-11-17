"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody } from "@/lib/types";

export function ReviewDecision({ id }: { id: number }) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(action: "approve" | "reject") {
    setBusy(action);
    setError(null);
    const res = await apiCall<ApiErrorBody>(
      `admin/quality-review/${id}/decision`,
      {
        method: "POST",
        body: jsonBody({ decision: action, note: note.trim() || undefined }),
      },
    );
    setBusy(null);
    if (res.ok) {
      router.refresh();
    } else {
      setError(res.data?.error?.message ?? `裁决失败（HTTP ${res.status}）`);
    }
  }

  return (
    <div style={{ marginTop: 10 }}>
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}
      <div className="form-row">
        <div className="field" style={{ margin: 0 }}>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="裁决备注（可选，≤1000 字）"
          />
        </div>
        <button
          className="btn small"
          type="button"
          disabled={busy !== null}
          onClick={() => void decide("approve")}
        >
          {busy === "approve" ? "处理中…" : "通过（进入索引）"}
        </button>
        <button
          className="btn small danger"
          type="button"
          disabled={busy !== null}
          onClick={() => void decide("reject")}
        >
          {busy === "reject" ? "处理中…" : "驳回（判失败）"}
        </button>
      </div>
    </div>
  );
}
