"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function LogoutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn small ghost"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await fetch("/api/auth/logout", { method: "POST" }).catch(
          () => undefined,
        );
        router.push("/login");
        router.refresh();
      }}
    >
      {busy ? "登出中…" : "退出"}
    </button>
  );
}
