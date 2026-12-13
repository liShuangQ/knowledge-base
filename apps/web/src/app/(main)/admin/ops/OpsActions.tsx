"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody } from "@/lib/types";

export function OpsActions({
  tenantId,
  isPlatform,
}: {
  tenantId: string;
  /** ADR-0009：索引重建是平台操作（全局代际翻转），仅 kb-platform 显示入口 */
  isPlatform: boolean;
}) {
  const router = useRouter();
  const [principalIds, setPrincipalIds] = useState("");
  const [groupId, setGroupId] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function bump() {
    setNote(null);
    setError(null);
    const ids = principalIds
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0 && !groupId.trim()) {
      setError("请填写主体 ID（逗号分隔）或组 ID 至少一项");
      return;
    }
    const res = await apiCall<{ bumped: number } & ApiErrorBody>(
      "admin/authz/bump",
      {
        method: "POST",
        body: jsonBody({
          tenant_id: tenantId,
          ...(ids.length > 0 ? { principal_ids: ids } : {}),
          ...(groupId.trim() ? { group_id: groupId.trim() } : {}),
        }),
      },
    );
    if (res.ok) {
      setNote(
        `已提升 ${res.data.bumped} 个主体的授权代际（其缓存策略立即失效）`,
      );
      setPrincipalIds("");
      setGroupId("");
      router.refresh();
    } else {
      setError(res.data?.error?.message ?? `操作失败（HTTP ${res.status}）`);
    }
  }

  async function rebuild() {
    setNote(null);
    setError(null);
    const res = await apiCall<{ job_id: number } & ApiErrorBody>(
      "admin/index/rebuild",
      { method: "POST", body: jsonBody({}) },
    );
    if (res.ok) {
      setNote(
        `索引蓝绿重建任务 #${res.data.job_id} 已入队（building→ready→active 无空窗）`,
      );
      router.refresh();
    } else {
      setError(res.data?.error?.message ?? `操作失败（HTTP ${res.status}）`);
    }
  }

  return (
    <div>
      {note ? (
        <div className="alert ok" role="status">
          {note}
        </div>
      ) : null}
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}
      <div className="form-row">
        <div className="field">
          <label>
            主体 ID
            <span className="hint">逗号分隔，如 user:xxx</span>
          </label>
          <input
            type="text"
            value={principalIds}
            onChange={(e) => setPrincipalIds(e.target.value)}
            placeholder="user:alice-sub, user:bob-sub"
          />
        </div>
        <div className="field">
          <label>
            组 ID
            <span className="hint">与主体 ID 二选一或同时</span>
          </label>
          <input
            type="text"
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            placeholder="group:finance"
          />
        </div>
        <div className="field" style={{ flex: "0 0 auto" }}>
          <label>&nbsp;</label>
          <button className="btn" type="button" onClick={() => void bump()}>
            提升授权代际
          </button>
        </div>
      </div>
      {isPlatform ? (
        <div className="row-actions">
          <button
            className="btn ghost"
            type="button"
            onClick={() => void rebuild()}
          >
            触发索引蓝绿重建…
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function RetryButton({ id, dead }: { id: number; dead: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (!dead) return <span className="muted">—</span>;
  return (
    <button
      type="button"
      className="btn small ghost"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await apiCall(`admin/jobs/${id}/retry`, { method: "POST" });
        setBusy(false);
        router.refresh();
      }}
    >
      {busy ? "重试中…" : "重试"}
    </button>
  );
}

export function QuotaForm({
  tenantId,
  quota,
}: {
  tenantId: string;
  quota: {
    quota_total_bytes: number;
    quota_max_files: number;
    recycle_retention_days: number;
  };
}) {
  const router = useRouter();
  const [bytes, setBytes] = useState(String(quota.quota_total_bytes));
  const [files, setFiles] = useState(String(quota.quota_max_files));
  const [retention, setRetention] = useState(
    String(quota.recycle_retention_days),
  );
  const [note, setNote] = useState<string | null>(null);
  return (
    <div>
      {note ? (
        <div className="alert ok" role="status">
          {note}
        </div>
      ) : null}
      <div className="form-row">
        <div className="field">
          <label>总字节配额</label>
          <input
            type="text"
            value={bytes}
            onChange={(e) => setBytes(e.target.value)}
          />
        </div>
        <div className="field">
          <label>文件数配额</label>
          <input
            type="text"
            value={files}
            onChange={(e) => setFiles(e.target.value)}
          />
        </div>
        <div className="field">
          <label>
            回收站保留期（天）
            <span className="hint">
              到期清除尚未实现，保留期只用于回收站展示
            </span>
          </label>
          <input
            type="text"
            value={retention}
            onChange={(e) => setRetention(e.target.value)}
          />
        </div>
        <div className="field" style={{ flex: "0 0 auto" }}>
          <label>&nbsp;</label>
          <button
            className="btn small"
            type="button"
            onClick={async () => {
              const res = await apiCall<ApiErrorBody>(
                `admin/quotas/${encodeURIComponent(tenantId)}`,
                {
                  method: "PUT",
                  body: jsonBody({
                    quota_total_bytes: Number.parseInt(bytes, 10) || undefined,
                    quota_max_files: Number.parseInt(files, 10) || undefined,
                    recycle_retention_days:
                      Number.parseInt(retention, 10) || undefined,
                  }),
                },
              );
              if (res.ok) {
                setNote("配额已更新");
                router.refresh();
              } else {
                setNote(res.data?.error?.message ?? "保存失败");
              }
            }}
          >
            保存配额
          </button>
        </div>
      </div>
    </div>
  );
}
