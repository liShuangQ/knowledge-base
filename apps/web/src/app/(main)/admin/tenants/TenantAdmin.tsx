"use client";

/**
 * P1-13：租户管理控制台（kb-platform）。
 * 列表（状态/配额/用量）+ 禁用/启用 + 配额编辑。
 * 禁用后果明示（该租户全部登录即刻失效）——破坏性操作需确认。
 */
import { useCallback, useEffect, useState } from "react";
import type { TenantListItem } from "@/lib/types";
import { formatDate } from "@/lib/format";

const PAGE_SIZE = 20;

export function TenantAdmin({
  initialItems,
}: {
  initialItems: TenantListItem[];
}) {
  const [items, setItems] = useState(initialItems);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [quotaBytes, setQuotaBytes] = useState("");
  const [quotaFiles, setQuotaFiles] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/proxy/admin/platform/tenants", {
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { items: TenantListItem[] };
      setItems(body.items ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "列表刷新失败");
    }
  }, []);

  useEffect(() => {
    if (error) {
      const t = setTimeout(() => setError(null), 4000);
      return () => clearTimeout(t);
    }
  }, [error]);

  async function toggleStatus(t: TenantListItem) {
    if (t.status === "active") {
      const ok = window.confirm(
        `禁用租户「${t.name}」？\n\n该租户的全部用户将立即无法登录与使用（已有登录即刻失效），文档与数据保留。`,
      );
      if (!ok) return;
    }
    setBusy(`status:${t.tenant_id}`);
    try {
      const res = await fetch(
        `/api/proxy/admin/platform/tenants/${encodeURIComponent(t.tenant_id)}/status`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            status: t.status === "active" ? "disabled" : "active",
          }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await reload();
      setNotice(
        t.status === "active"
          ? `已禁用 ${t.name}——该租户登录即刻失效`
          : `已启用 ${t.name}`,
      );
      setTimeout(() => setNotice(null), 4000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  async function saveQuota(t: TenantListItem) {
    const bytes = Number(quotaBytes);
    const files = Number(quotaFiles);
    if (!Number.isInteger(bytes) || bytes < 1) {
      setError("总容量必须是正整数（字节）");
      return;
    }
    if (!Number.isInteger(files) || files < 1) {
      setError("文件数上限必须是正整数");
      return;
    }
    setBusy(`quota:${t.tenant_id}`);
    try {
      const res = await fetch(
        `/api/proxy/admin/quotas/${encodeURIComponent(t.tenant_id)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            quota_total_bytes: bytes,
            quota_max_files: files,
          }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await reload();
      setEditing(null);
      setNotice(`已更新 ${t.name} 的配额`);
      setTimeout(() => setNotice(null), 4000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "配额更新失败");
    } finally {
      setBusy(null);
    }
  }

  function startEdit(t: TenantListItem) {
    setEditing(t.tenant_id);
    setQuotaBytes(String(t.quota_total_bytes));
    setQuotaFiles(String(t.quota_max_files));
  }

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery
    ? items.filter(
        (t) =>
          t.tenant_id.toLowerCase().includes(normalizedQuery) ||
          t.name.toLowerCase().includes(normalizedQuery),
      )
    : items;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageItems = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  return (
    <div className="card">
      <h2 className="card-title">
        租户列表
        <span className="hint">
          平台级视图（kb-platform）· 用量 = 全部版本字节数/文件数
        </span>
      </h2>
      {notice ? <div className="alert ok">{notice}</div> : null}
      {error ? <div className="alert warn">{error}</div> : null}
      <div className="idm-toolbar">
        <div className="idm-search">
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="按租户 ID 或名称搜索"
            aria-label="搜索租户"
          />
          {query ? (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => {
                setQuery("");
                setPage(1);
              }}
            >
              清除
            </button>
          ) : null}
        </div>
        <span className="muted">
          共 {filtered.length} 个租户 · 第 {currentPage}/{totalPages} 页
        </span>
      </div>
      {pageItems.length === 0 ? (
        <p className="muted">没有匹配的租户。</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>租户</th>
                <th>状态</th>
                <th>用量 / 容量</th>
                <th>文件 / 上限</th>
                <th>创建时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((t) => {
                const pct =
                  t.quota_total_bytes > 0
                    ? Math.min(100, (t.used_bytes / t.quota_total_bytes) * 100)
                    : 0;
                return (
                  <tr key={t.tenant_id}>
                    <td>
                      <div className="mono" style={{ fontSize: 12 }}>
                        {t.tenant_id}
                      </div>
                      <div>{t.name}</div>
                    </td>
                    <td>
                      <span
                        className={`badge ${t.status === "active" ? "ok" : "muted"}`}
                      >
                        {t.status === "active" ? "活跃" : "已禁用"}
                      </span>
                    </td>
                    <td>
                      {editing === t.tenant_id ? (
                        <input
                          type="number"
                          value={quotaBytes}
                          onChange={(e) => setQuotaBytes(e.target.value)}
                          style={{ width: 130 }}
                          aria-label="总容量（字节）"
                        />
                      ) : (
                        <div>
                          <div style={{ fontVariantNumeric: "tabular-nums" }}>
                            {formatBytesLocal(t.used_bytes)} /{" "}
                            {formatBytesLocal(t.quota_total_bytes)}
                          </div>
                          <div className="quota-bar">
                            <i style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      )}
                    </td>
                    <td>
                      {editing === t.tenant_id ? (
                        <input
                          type="number"
                          value={quotaFiles}
                          onChange={(e) => setQuotaFiles(e.target.value)}
                          style={{ width: 90 }}
                          aria-label="文件数上限"
                        />
                      ) : (
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>
                          {t.used_files.toLocaleString()} /{" "}
                          {t.quota_max_files.toLocaleString()}
                        </span>
                      )}
                    </td>
                    <td className="muted" style={{ fontSize: 12 }}>
                      {formatDate(t.created_at)}
                    </td>
                    <td>
                      <div className="tenant-actions">
                        {editing === t.tenant_id ? (
                          <>
                            <button
                              type="button"
                              className="btn small"
                              disabled={busy === `quota:${t.tenant_id}`}
                              onClick={() => void saveQuota(t)}
                            >
                              {busy === `quota:${t.tenant_id}`
                                ? "保存中…"
                                : "保存"}
                            </button>
                            <button
                              type="button"
                              className="btn small ghost"
                              onClick={() => setEditing(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn small ghost"
                              onClick={() => startEdit(t)}
                            >
                              编辑配额
                            </button>
                            <button
                              type="button"
                              className={`btn small ${t.status === "active" ? "danger" : ""}`}
                              disabled={busy === `status:${t.tenant_id}`}
                              onClick={() => void toggleStatus(t)}
                            >
                              {busy === `status:${t.tenant_id}`
                                ? "处理中…"
                                : t.status === "active"
                                  ? "禁用"
                                  : "启用"}
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {filtered.length > 0 ? (
        <div className="pager">
          <span className="pager-info">
            第 {currentPage} / {totalPages} 页 · 共 {filtered.length} 条
          </span>
          <div className="pager-btns">
            <button
              type="button"
              className={`btn small${currentPage <= 1 ? " disabled" : ""}`}
              disabled={currentPage <= 1}
              onClick={() => {
                setEditing(null);
                setPage(Math.max(1, currentPage - 1));
              }}
            >
              上一页
            </button>
            <button
              type="button"
              className={`btn small${currentPage >= totalPages ? " disabled" : ""}`}
              disabled={currentPage >= totalPages}
              onClick={() => {
                setEditing(null);
                setPage(Math.min(totalPages, currentPage + 1));
              }}
            >
              下一页
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function formatBytesLocal(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}
