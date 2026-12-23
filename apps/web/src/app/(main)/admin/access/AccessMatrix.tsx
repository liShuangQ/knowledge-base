"use client";

/**
 * 授权矩阵：行 = 文档（分页），列 = 主体（默认前几个用户组，可加用户列），
 * 格 = 该文档对该主体的规则。
 *
 * 数据与写入全部经 BFF 代理：读 POST /admin/acl/lookup，单格写 PUT /documents/:id/acl，
 * 批量写 POST /admin/acl/batch。本组件不做任何权限判断——服务端 PDP 与管理面校验裁决一切。
 *
 * 写入语义是「整体替换一篇文档的规则集」：改一格时提交的是该文档完整的规则列表
 * （其余规则原样保留）。所以格子里的值、以及写回的，都只是文档自己的规则；
 * 所属空间的空间级规则（产品化 P0-2，ADR-0007）在格子下方标成「继承允许 / 继承拒绝」，
 * 只读不回写——回写会把继承来的规则固化成文档级规则，空间规则撤掉之后仍然生效。
 * 经用户组成员关系继承的授权不占格子，随成员关系自动生效。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type {
  AclEntry,
  AclLookupItem,
  ApiErrorBody,
  DocumentListItem,
  IdentityGroup,
  IdentityUser,
  SpaceView,
} from "@/lib/types";

const PAGE = 20;
const DEFAULT_GROUP_COLUMNS = 6;
const MAX_COLUMNS = 8;

interface Column {
  type: "user" | "group";
  principal_id: string;
  label: string;
  removable: boolean;
}

type CellValue = "none" | "allow" | "deny";

type Call<T> = { ok: boolean; status: number; data: T };

function errText(res: Call<unknown>, fallback: string): string {
  const error = (res.data as ApiErrorBody | undefined)?.error;
  return error?.message ?? `${fallback}（HTTP ${res.status}）`;
}

function ruleOf(
  entries: AclEntry[] | undefined,
  col: Column,
): AclEntry | undefined {
  return entries?.find(
    (e) => e.principal_type === col.type && e.principal_id === col.principal_id,
  );
}

/** 把某主体的规则换成新值（none = 移除）；返回新数组，不动入参 */
function withRule(
  entries: AclEntry[],
  col: Column,
  value: CellValue,
): AclEntry[] {
  const rest = entries.filter(
    (e) =>
      !(e.principal_type === col.type && e.principal_id === col.principal_id),
  );
  if (value === "none") return rest;
  return [
    ...rest,
    {
      principal_type: col.type,
      principal_id: col.principal_id,
      effect: value,
      security_domain: null,
    },
  ];
}

/** 写入成功后的生效说明：把「什么立即生效、什么异步收敛」讲清楚 */
function propagationText(bumped: number, docs: number): string {
  return (
    `已保存 ${docs} 篇文档的授权规则，立即生效：授权判定已按新规则执行，` +
    `${bumped} 名用户的查询缓存已失效。检索索引的更新已异步入队——` +
    `收敛之前，新授予的权限可能暂时搜不到，撤销与拒绝则立即生效（只会少暴露，不会多暴露）。`
  );
}

export function AccessMatrix() {
  const [columns, setColumns] = useState<Column[] | null>(null);
  const [docs, setDocs] = useState<DocumentListItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [acl, setAcl] = useState<Record<string, AclEntry[]>>({});
  /** 所属空间的空间级规则（只读）：标在格子下方，永不参与写回 */
  const [inherited, setInherited] = useState<Record<string, AclEntry[]>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [spaces, setSpaces] = useState<SpaceView[]>([]);
  const [spaceFilter, setSpaceFilter] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    tone: "ok" | "danger";
    text: string;
  } | null>(null);
  const [batchPrincipal, setBatchPrincipal] = useState("");
  const [batchValue, setBatchValue] = useState<CellValue>("allow");
  const [userQuery, setUserQuery] = useState("");
  const [userHits, setUserHits] = useState<IdentityUser[]>([]);
  const [tick, setTick] = useState(0);
  const loadSeq = useRef(0);
  const filterKeyRef = useRef("");

  // 列：默认前几个用户组
  useEffect(() => {
    void (async () => {
      const res = await apiCall<{ items: IdentityGroup[] } & ApiErrorBody>(
        "admin/identity/groups",
      );
      if (res.ok) {
        setColumns(
          (res.data.items ?? []).slice(0, DEFAULT_GROUP_COLUMNS).map((g) => ({
            type: "group" as const,
            principal_id: g.principal_id,
            label: g.name,
            removable: true,
          })),
        );
      } else {
        setColumns([]);
        setNotice({ tone: "danger", text: errText(res, "加载用户组失败") });
      }
    })();
  }, []);

  // 空间筛选项（管理员看得到本租户全部空间）
  useEffect(() => {
    void (async () => {
      const res = await apiCall<{ items: SpaceView[] } & ApiErrorBody>(
        "spaces",
      );
      if (res.ok) setSpaces(res.data.items ?? []);
    })();
  }, []);

  const loadDocs = useCallback(async () => {
    const seq = ++loadSeq.current;
    const filterKey = `${query}\u0000${spaceFilter}\u0000${offset}`;
    if (filterKey !== filterKeyRef.current) {
      filterKeyRef.current = filterKey;
      setDocs(null);
    }
    const qs = new URLSearchParams({
      limit: String(PAGE),
      offset: String(offset),
    });
    if (query) qs.set("q", query);
    if (spaceFilter) qs.set("space_id", spaceFilter);
    const res = await apiCall<
      { items: DocumentListItem[]; total: number } & ApiErrorBody
    >(`documents?${qs.toString()}`);
    if (seq !== loadSeq.current) return;
    if (!res.ok) {
      setDocs(null);
      setNotice({ tone: "danger", text: errText(res, "加载文档失败") });
      return;
    }
    const items = res.data.items ?? [];
    setDocs(items);
    setTotal(res.data.total ?? 0);
    setSelected([]);
    if (items.length === 0) return;
    const lookup = await apiCall<{ items: AclLookupItem[] } & ApiErrorBody>(
      "admin/acl/lookup",
      {
        method: "POST",
        body: jsonBody({ doc_ids: items.map((d) => d.doc_id) }),
      },
    );
    if (seq !== loadSeq.current) return;
    if (!lookup.ok) {
      setNotice({ tone: "danger", text: errText(lookup, "加载授权规则失败") });
      return;
    }
    const items2 = lookup.data.items ?? [];
    setMissing(
      items2.filter((item) => !item.exists).map((item) => item.doc_id),
    );
    setAcl((prev) => {
      const next = { ...prev };
      for (const item of items2) {
        if (item.exists) next[item.doc_id] = item.own;
      }
      return next;
    });
    setInherited((prev) => {
      const next = { ...prev };
      for (const item of items2) {
        next[item.doc_id] = item.exists ? item.inherited : [];
      }
      return next;
    });
  }, [query, offset, tick, spaceFilter]);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  // 加用户列：按用户名/姓名搜索（防抖）
  useEffect(() => {
    const term = userQuery.trim();
    if (!term) {
      setUserHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        const res = await apiCall<{ items: IdentityUser[] } & ApiErrorBody>(
          `admin/identity/users?max=6&search=${encodeURIComponent(term)}`,
        );
        if (res.ok) setUserHits(res.data.items ?? []);
      })();
    }, 250);
    return () => clearTimeout(timer);
  }, [userQuery]);

  const reload = () => setTick((n) => n + 1);

  async function applyCell(
    doc: DocumentListItem,
    col: Column,
    value: CellValue,
  ) {
    if (value === "deny") {
      const ok = window.confirm(
        `把「${col.label}」对文档 ${doc.doc_id} 设为「拒绝」？拒绝优先于任何允许规则，保存后立即不可见。`,
      );
      if (!ok) return;
    }
    setBusy(true);
    const res = await apiCall<{ bumped: number } & ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/acl`,
      {
        method: "PUT",
        body: jsonBody({
          entries: withRule(acl[doc.doc_id] ?? [], col, value),
        }),
      },
    );
    setBusy(false);
    if (res.ok) {
      setNotice({ tone: "ok", text: propagationText(res.data.bumped ?? 0, 1) });
      reload();
    } else {
      setNotice({ tone: "danger", text: errText(res, "保存失败") });
    }
  }

  async function applyBatch() {
    const col = (columns ?? []).find((c) => c.principal_id === batchPrincipal);
    if (!col || selected.length === 0) return;
    const verb =
      batchValue === "allow"
        ? "设为「允许」"
        : batchValue === "deny"
          ? "设为「拒绝」（拒绝优先于任何允许，保存后立即不可见）"
          : "移除规则";
    if (
      !window.confirm(
        `把「${col.label}」对选中的 ${selected.length} 篇文档${verb}？`,
      )
    ) {
      return;
    }
    setBusy(true);
    const res = await apiCall<
      { applied: number; bumped: number } & ApiErrorBody
    >("admin/acl/batch", {
      method: "POST",
      body: jsonBody({
        changes: selected.map((docId) => ({
          doc_id: docId,
          entries: withRule(acl[docId] ?? [], col, batchValue),
        })),
      }),
    });
    setBusy(false);
    if (res.ok) {
      setNotice({
        tone: "ok",
        text: propagationText(
          res.data.bumped ?? 0,
          res.data.applied ?? selected.length,
        ),
      });
      reload();
    } else {
      setNotice({ tone: "danger", text: errText(res, "批量保存失败") });
    }
  }

  const pageIds = (docs ?? []).map((d) => d.doc_id);
  const allSelected =
    pageIds.length > 0 && pageIds.every((id) => selected.includes(id));

  if (columns === null || docs === null) {
    return (
      <div className="state-block" role="status">
        <span className="spinner" aria-hidden />
        加载授权矩阵…
      </div>
    );
  }

  return (
    <div>
      <div className="alert info">
        <strong>规则语义</strong>
        ：拒绝优先——任一「拒绝」规则即不可见，它盖过所有允许；
        没有任何「允许」规则也不可见（默认拒绝）。「—」表示文档自己没有设置规则，
        修改保存后立即生效。 格子下方的<strong>「继承允许 / 继承拒绝」</strong>
        来自文档所属空间的空间级规则， 只读：把格子设成「—」不会取消它，要改请到{" "}
        <a href="/admin/spaces">空间管理</a>
        。经用户组成员关系继承的授权不占格子；要调整某人的组，去{" "}
        <a href="/admin/identity">身份与权限</a>。
      </div>
      {notice ? (
        <div
          className={`alert ${notice.tone}`}
          role={notice.tone === "ok" ? "status" : "alert"}
        >
          {notice.text}
        </div>
      ) : null}

      <div className="card">
        <div className="idm-toolbar">
          <form
            className="idm-search"
            onSubmit={(e) => {
              e.preventDefault();
              setOffset(0);
              setQuery(search.trim());
            }}
          >
            <input
              type="text"
              aria-label="搜索文档"
              placeholder="按文件名或文档 ID 搜索"
              value={search}
              maxLength={255}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn" type="submit">
              搜索
            </button>
          </form>
          <select
            aria-label="按空间筛选"
            value={spaceFilter}
            onChange={(e) => {
              setOffset(0);
              setSpaceFilter(e.target.value);
            }}
          >
            <option value="">全部空间</option>
            {spaces.map((s) => (
              <option key={s.space_id} value={s.space_id}>
                {s.name}
              </option>
            ))}
          </select>
          <form
            className="idm-search"
            onSubmit={(e) => {
              e.preventDefault();
            }}
          >
            <input
              type="text"
              aria-label="添加用户列"
              placeholder="加一列用户：输入用户名或姓名"
              value={userQuery}
              maxLength={100}
              onChange={(e) => setUserQuery(e.target.value)}
              autoComplete="off"
            />
            {userHits.length > 0 ? (
              <div className="idm-picker" aria-label="匹配的用户">
                {userHits.map((u) => {
                  const present = columns.some(
                    (c) => c.principal_id === u.principal_id,
                  );
                  return (
                    <button
                      key={u.id}
                      type="button"
                      disabled={present || columns.length >= MAX_COLUMNS}
                      onClick={() => {
                        setColumns((prev) => [
                          ...(prev ?? []),
                          {
                            type: "user" as const,
                            principal_id: u.principal_id,
                            label: u.username,
                            removable: true,
                          },
                        ]);
                        setUserQuery("");
                        setUserHits([]);
                      }}
                    >
                      <span className="mono">{u.username}</span>
                      <span className="muted">
                        {" "}
                        {u.last_name} {u.first_name}
                        {present ? " · 已在矩阵中" : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </form>
        </div>

        {selected.length > 0 ? (
          <div className="idm-batch" role="region" aria-label="批量授权">
            <span>
              已选 <strong>{selected.length}</strong> 篇文档
            </span>
            <label className="hint" htmlFor="mx-batch-principal">
              把
            </label>
            <select
              id="mx-batch-principal"
              value={batchPrincipal}
              onChange={(e) => setBatchPrincipal(e.target.value)}
            >
              <option value="">选择主体…</option>
              {columns.map((c) => (
                <option key={c.principal_id} value={c.principal_id}>
                  {c.type === "group" ? "用户组 " : "用户 "}
                  {c.label}
                </option>
              ))}
            </select>
            <label className="hint" htmlFor="mx-batch-value">
              设为
            </label>
            <select
              id="mx-batch-value"
              value={batchValue}
              onChange={(e) => setBatchValue(e.target.value as CellValue)}
            >
              <option value="allow">允许</option>
              <option value="deny">拒绝</option>
              <option value="none">不设置（移除规则）</option>
            </select>
            <button
              className="btn"
              disabled={busy || !batchPrincipal}
              onClick={() => void applyBatch()}
            >
              {busy ? "保存中…" : "应用到选中文档"}
            </button>
            <button
              className="btn ghost"
              onClick={() => setSelected([])}
              disabled={busy}
            >
              取消选择
            </button>
          </div>
        ) : null}

        {docs.length === 0 ? (
          <div className="state-block empty">
            <div className="state-title">没有匹配的文档</div>
            <div className="state-hint">换个关键词，或先上传文档。</div>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table matrix">
              <thead>
                <tr>
                  <th className="matrix-check">
                    <input
                      type="checkbox"
                      aria-label="选择本页全部文档"
                      checked={allSelected}
                      onChange={(e) =>
                        setSelected(e.target.checked ? pageIds : [])
                      }
                    />
                  </th>
                  <th className="matrix-doc">文档</th>
                  {columns.map((col) => (
                    <th key={col.principal_id} className="matrix-col">
                      <span
                        className={`badge ${col.type === "group" ? "info" : "muted"}`}
                      >
                        {col.type === "group" ? "组" : "用户"}
                      </span>{" "}
                      {col.label}
                      {col.removable ? (
                        <button
                          type="button"
                          className="mx-remove-col"
                          aria-label={`移除列 ${col.label}`}
                          title="移除这一列"
                          disabled={busy}
                          onClick={() =>
                            setColumns((prev) =>
                              (prev ?? []).filter(
                                (c) => c.principal_id !== col.principal_id,
                              ),
                            )
                          }
                        >
                          ×
                        </button>
                      ) : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => {
                  const exists = !missing.includes(doc.doc_id);
                  return (
                    <tr key={doc.doc_id}>
                      <td className="matrix-check">
                        <input
                          type="checkbox"
                          aria-label={`选择文档 ${doc.doc_id}`}
                          checked={selected.includes(doc.doc_id)}
                          disabled={!exists}
                          onChange={(e) =>
                            setSelected((prev) =>
                              e.target.checked
                                ? [...prev, doc.doc_id]
                                : prev.filter((id) => id !== doc.doc_id),
                            )
                          }
                        />
                      </td>
                      <td className="matrix-doc">
                        <a
                          className="muted-link"
                          href={`/documents/${encodeURIComponent(doc.doc_id)}`}
                        >
                          {doc.latest_filename || doc.doc_id}
                        </a>
                        <div className="mono muted">{doc.doc_id}</div>
                        {doc.space_name ? (
                          <div className="muted">空间 {doc.space_name}</div>
                        ) : null}
                      </td>
                      {columns.map((col) => {
                        const rule = ruleOf(acl[doc.doc_id], col);
                        const fromSpace = ruleOf(inherited[doc.doc_id], col);
                        const value: CellValue = rule ? rule.effect : "none";
                        return (
                          <td key={col.principal_id} className="matrix-cell">
                            <select
                              className={`matrix-select ${value}`}
                              aria-label={`${doc.doc_id} 对 ${col.label} 的授权`}
                              value={value}
                              disabled={busy || !exists}
                              title={
                                rule?.security_domain
                                  ? `该规则带业务域限制（${rule.security_domain}），改动会清除业务域限制`
                                  : undefined
                              }
                              onChange={(e) =>
                                void applyCell(
                                  doc,
                                  col,
                                  e.target.value as CellValue,
                                )
                              }
                            >
                              <option value="none">—</option>
                              <option value="allow">允许</option>
                              <option value="deny">拒绝</option>
                            </select>
                            {fromSpace ? (
                              <div
                                className={`mx-inherit ${fromSpace.effect}`}
                                title="继承自文档所属空间的空间级规则（只读）。设成「—」不会取消它；要改请到空间管理。"
                              >
                                继承
                                {fromSpace.effect === "allow" ? "允许" : "拒绝"}
                              </div>
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="pager">
          <span className="pager-info">
            第 {Math.floor(offset / PAGE) + 1} 页 · 共 {total} 篇文档
            {columns.length < MAX_COLUMNS
              ? " · 可在上方加用户列"
              : ` · 最多 ${MAX_COLUMNS} 列`}
          </span>
          <div className="pager-btns">
            {offset > 0 ? (
              <button
                className="btn small"
                onClick={() => setOffset(Math.max(0, offset - PAGE))}
              >
                上一页
              </button>
            ) : (
              <span className="btn small disabled">上一页</span>
            )}
            {offset + PAGE < total ? (
              <button
                className="btn small"
                onClick={() => setOffset(offset + PAGE)}
              >
                下一页
              </button>
            ) : (
              <span className="btn small disabled">下一页</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
