"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import { AUTHORITY_LABELS, statusLabel } from "@/lib/constants";
import type {
  AclEntry,
  ApiErrorBody,
  AclLookupItem,
  DocumentDetail,
  SpaceView,
} from "@/lib/types";

function Notes({ note }: { note: string | null }) {
  if (!note) return null;
  return (
    <div className="alert info" role="status">
      {note}
    </div>
  );
}

/** 操作成功后整页刷新时，结果提示经 sessionStorage 带回，只显示一次 */
const PENDING_NOTE_KEY = "kb.admin.docOps.note";

export function AdminDocOps({ doc }: { doc: DocumentDetail }) {
  const router = useRouter();
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 业务属性
  const [domain, setDomain] = useState(doc.domain ?? "");
  const [authority, setAuthority] = useState(doc.authority_level);

  // ACL 编辑：acl 是文档自己的规则（可编辑）；继承自空间的规则只读展示
  const [acl, setAcl] = useState<AclEntry[]>([]);
  const [inherited, setInherited] = useState<AclEntry[]>([]);
  const [aclLoaded, setAclLoaded] = useState(false);

  // 所属空间
  const [spaces, setSpaces] = useState<SpaceView[]>([]);
  const [targetSpace, setTargetSpace] = useState("");

  // 版本操作
  const [versionId, setVersionId] = useState(
    doc.manifest.current_version_id ?? doc.versions[0]?.version_id ?? "",
  );
  const [reason, setReason] = useState("");

  useEffect(() => {
    const pending = window.sessionStorage.getItem(PENDING_NOTE_KEY);
    if (!pending) return;
    window.sessionStorage.removeItem(PENDING_NOTE_KEY);
    setNote(pending);
  }, []);

  // 标签与自定义元数据（产品化 P0-3）。标签在输入框里是逗号分隔；元数据是「键 → 值」行
  const [tagsText, setTagsText] = useState((doc.tags ?? []).join(", "));
  const [metaRows, setMetaRows] = useState(
    Object.entries(doc.meta ?? {}).map(([key, value]) => ({ key, value })),
  );

  async function saveMetadata() {
    setNote(null);
    setError(null);
    const tags = tagsText
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const meta: Record<string, string> = {};
    for (const row of metaRows) {
      const key = row.key.trim();
      if (!key) continue;
      meta[key] = row.value;
    }
    const res = await apiCall<
      { tags: string[]; meta: Record<string, string> } & ApiErrorBody
    >(`documents/${encodeURIComponent(doc.doc_id)}/metadata`, {
      method: "PATCH",
      body: jsonBody({ tags, meta }),
    });
    if (res.ok) {
      setTagsText(res.data.tags.join(", "));
      setNote(
        `已保存标签（${res.data.tags.length} 个）与自定义元数据（${Object.keys(res.data.meta).length} 对）`,
      );
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  /** 规则按层级读取（ADR-0007 §3）：编辑器里放文档自己的规则，继承来的单独只读展示。
   *  把两者混在一起再整体保存，会把继承来的规则固化成文档级规则——空间规则撤掉之后仍然生效。 */
  const loadRules = useCallback(async () => {
    const res = await apiCall<{ items: AclLookupItem[] } & ApiErrorBody>(
      "admin/acl/lookup",
      {
        method: "POST",
        body: jsonBody({ doc_ids: [doc.doc_id] }),
      },
    );
    const item = res.ok ? res.data.items?.[0] : undefined;
    return {
      own: item?.own ?? [],
      inherited: item?.inherited ?? [],
    };
  }, [doc.doc_id]);

  // 文档自己的规则：只在换了一篇文档时重读，不丢掉正在编辑的内容
  useEffect(() => {
    let alive = true;
    void loadRules()
      .then((r) => {
        if (!alive) return;
        setAcl(r.own);
        setInherited(r.inherited);
        setAclLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [loadRules]);

  // 继承的规则跟着「所属空间」走：文档被移到别的空间之后必须重读，
  // 否则面板里还是旧空间的规则（移动只刷新了文档属性，组件实例没变）
  useEffect(() => {
    let alive = true;
    void loadRules()
      .then((r) => {
        if (alive) setInherited(r.inherited);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [loadRules, doc.space_id]);

  useEffect(() => {
    let alive = true;
    apiCall<{ items: SpaceView[] } & ApiErrorBody>("spaces").then((res) => {
      if (alive && res.ok) setSpaces(res.data.items ?? []);
    });
    return () => {
      alive = false;
    };
  }, []);

  const errOf = (data: ApiErrorBody | undefined, status: number) =>
    data?.error?.message ?? `操作失败（HTTP ${status}）`;

  async function saveGovernance() {
    setNote(null);
    setError(null);
    const res = await apiCall<ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/governance`,
      {
        method: "PATCH",
        body: jsonBody({
          domain: domain.trim() || null,
          authority_level: authority,
        }),
      },
    );
    if (res.ok) {
      setNote("业务属性已更新");
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  async function moveSpace() {
    if (!targetSpace) return;
    setNote(null);
    setError(null);
    const res = await apiCall<ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/space`,
      { method: "PATCH", body: jsonBody({ space_id: targetSpace }) },
    );
    if (res.ok) {
      const moved = spaces.find((s) => s.space_id === targetSpace);
      // 整页刷新而不是 router.refresh()：面板里「当前空间」与继承来的规则都来自服务端渲染的文档属性，
      // 实测 router.refresh() 并不保证重新取数（E2E 里出现过移动成功但面板仍是旧空间的规则）
      window.sessionStorage.setItem(
        PENDING_NOTE_KEY,
        JSON.stringify(
          `文档已移到空间「${moved?.name ?? targetSpace}」：授权判定立即按新空间的规则执行，查询缓存已失效；检索索引异步更新`,
        ),
      );
      window.location.reload();
    } else setError(errOf(res.data, res.status));
  }

  async function saveAcl() {
    setNote(null);
    setError(null);
    const res = await apiCall<{ bumped: number } & ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/acl`,
      { method: "PUT", body: jsonBody({ entries: acl }) },
    );
    if (res.ok) {
      setNote(
        `ACL 已保存（共 ${acl.length} 条）；相关主体授权代际已提升，缓存立即失效`,
      );
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  async function retire() {
    setNote(null);
    setError(null);
    const res = await apiCall<{ mode: string } & ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/versions/${encodeURIComponent(versionId)}/retire`,
      {
        method: "POST",
        body: jsonBody(reason.trim() ? { reason: reason.trim() } : {}),
      },
    );
    if (res.ok) {
      setNote(
        `版本已撤销（${res.data.mode === "fallback" ? "回退到旧版本" : "文档进入阻断"}）`,
      );
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  async function reindex() {
    setNote(null);
    setError(null);
    const res = await apiCall<{ job_id: number } & ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}/versions/${encodeURIComponent(versionId)}/reindex`,
      { method: "POST" },
    );
    if (res.ok) {
      setNote(
        `已入队重建索引任务 #${res.data.job_id}；发布后状态将更新为已发布`,
      );
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  async function remove() {
    setNote(null);
    setError(null);
    if (
      !window.confirm(
        `确认删除文档 ${doc.doc_id}？该操作会阻断全部版本并落 tombstone。`,
      )
    ) {
      return;
    }
    const res = await apiCall<ApiErrorBody>(
      `documents/${encodeURIComponent(doc.doc_id)}`,
      {
        method: "DELETE",
        body: jsonBody(reason.trim() ? { reason: reason.trim() } : {}),
      },
    );
    if (res.ok) {
      setNote("文档已删除（可见性栅栏立即生效，派生引用与反馈级联失效）");
      // 同路径带查询参数时 router.push 不会改写 URL（实测），仅刷新数据即可
      router.refresh();
    } else setError(errOf(res.data, res.status));
  }

  const setEntry = (i: number, patch: Partial<AclEntry>) =>
    setAcl((rows) =>
      rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)),
    );

  return (
    <div className="card">
      <h2 className="card-title mono" style={{ fontSize: 13 }}>
        {doc.doc_id}
      </h2>
      <Notes note={note} />
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}

      <div className="section-divider">
        <strong>业务属性</strong>
        <div className="form-row" style={{ marginTop: 8 }}>
          <div className="field">
            <label>业务域</label>
            <input
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="finance"
            />
          </div>
          <div className="field">
            <label>权威级别</label>
            <select
              value={authority}
              onChange={(e) => setAuthority(e.target.value)}
            >
              {Object.entries(AUTHORITY_LABELS).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <button
          className="btn small"
          type="button"
          onClick={() => void saveGovernance()}
        >
          保存业务属性
        </button>
      </div>

      <div className="section-divider">
        <strong>所属空间</strong>
        <span className="hint" style={{ marginLeft: 8 }}>
          文档继承所属空间的授权规则。移动之后，授权判定立即按新空间的规则执行；
          检索索引异步更新（更新前新继承的权限可能暂时搜不到，撤销立即生效）。
        </span>
        <div className="form-row" style={{ marginTop: 8 }}>
          <div className="field">
            <label>
              当前空间
              <span className="hint">
                <span className="mono">{doc.space_id}</span>
              </span>
            </label>
            <input type="text" value={doc.space_name} readOnly />
          </div>
          <div className="field">
            <label htmlFor="doc-move-space">移动到</label>
            <select
              id="doc-move-space"
              value={targetSpace}
              onChange={(e) => setTargetSpace(e.target.value)}
            >
              <option value="">选择目标空间…</option>
              {spaces
                .filter((s) => s.space_id !== doc.space_id)
                .map((s) => (
                  <option key={s.space_id} value={s.space_id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </div>
        </div>
        <div className="row-actions">
          <button
            className="btn small"
            type="button"
            disabled={!targetSpace}
            onClick={() => void moveSpace()}
          >
            移动到该空间
          </button>
        </div>
      </div>

      <div className="section-divider">
        <strong>标签与自定义元数据</strong>
        <span className="hint" style={{ marginLeft: 8 }}>
          最多 20 个标签（每个 1–32 个字符）；自定义元数据最多 20 对「键 →
          值」。只用于归类与筛选， 不参与授权。
        </span>
        <div className="field" style={{ marginTop: 8, maxWidth: 520 }}>
          <label htmlFor="doc-tags">
            标签<span className="hint">用逗号分隔</span>
          </label>
          <input
            id="doc-tags"
            type="text"
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="如 财务, 2026 年度"
          />
        </div>
        <div style={{ maxWidth: 640 }}>
          {metaRows.map((row, i) => (
            <div className="form-row" key={i} style={{ marginBottom: 8 }}>
              <div className="field" style={{ flex: "1 1 200px" }}>
                <input
                  type="text"
                  aria-label={`元数据 ${i + 1} 的键`}
                  value={row.key}
                  maxLength={64}
                  onChange={(e) =>
                    setMetaRows((rows) =>
                      rows.map((r, idx) =>
                        idx === i ? { ...r, key: e.target.value } : r,
                      ),
                    )
                  }
                  placeholder="键，如 cost_center"
                />
              </div>
              <div className="field" style={{ flex: "1 1 240px" }}>
                <input
                  type="text"
                  aria-label={`元数据 ${i + 1} 的值`}
                  value={row.value}
                  maxLength={256}
                  onChange={(e) =>
                    setMetaRows((rows) =>
                      rows.map((r, idx) =>
                        idx === i ? { ...r, value: e.target.value } : r,
                      ),
                    )
                  }
                  placeholder="值"
                />
              </div>
              <button
                type="button"
                className="btn link"
                aria-label={`删除元数据 ${i + 1}`}
                onClick={() =>
                  setMetaRows((rows) => rows.filter((_, idx) => idx !== i))
                }
              >
                删除
              </button>
            </div>
          ))}
        </div>
        <div className="row-actions">
          <button
            type="button"
            className="btn small ghost"
            onClick={() =>
              setMetaRows((rows) => [...rows, { key: "", value: "" }])
            }
          >
            添加元数据
          </button>
          <button
            className="btn small"
            type="button"
            onClick={() => void saveMetadata()}
          >
            保存标签与元数据
          </button>
        </div>
      </div>

      <div className="section-divider">
        <strong>ACL 规则集</strong>
        <span className="hint" style={{ marginLeft: 8 }}>
          deny 优先；无匹配 allow 即拒绝。保存后提升相关主体授权代际。
        </span>
        {!aclLoaded ? (
          <p className="muted">载入中…</p>
        ) : (
          <>
            <div className="table-scroll" style={{ marginTop: 8 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>主体类型</th>
                    <th>主体</th>
                    <th>效果</th>
                    <th>安全域</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {acl.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="muted">
                        暂无规则：当前所有主体（含上传者）均不可见——请至少添加一条
                        allow。
                      </td>
                    </tr>
                  ) : null}
                  {acl.map((row, i) => (
                    <tr key={i}>
                      <td>
                        <select
                          value={row.principal_type}
                          onChange={(e) =>
                            setEntry(i, {
                              principal_type: e.target
                                .value as AclEntry["principal_type"],
                            })
                          }
                        >
                          <option value="user">user</option>
                          <option value="group">group</option>
                          <option value="tenant">tenant</option>
                        </select>
                      </td>
                      <td>
                        <input
                          type="text"
                          value={row.principal_id}
                          onChange={(e) =>
                            setEntry(i, { principal_id: e.target.value })
                          }
                          placeholder="group:finance"
                        />
                      </td>
                      <td>
                        <select
                          value={row.effect}
                          onChange={(e) =>
                            setEntry(i, {
                              effect: e.target.value as AclEntry["effect"],
                            })
                          }
                        >
                          <option value="allow">allow</option>
                          <option value="deny">deny</option>
                        </select>
                      </td>
                      <td>
                        <input
                          type="text"
                          value={row.security_domain ?? ""}
                          onChange={(e) =>
                            setEntry(i, {
                              security_domain: e.target.value || null,
                            })
                          }
                          placeholder="—"
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn link"
                          onClick={() =>
                            setAcl((rows) => rows.filter((_, idx) => idx !== i))
                          }
                        >
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="btn small ghost"
                onClick={() =>
                  setAcl((rows) => [
                    ...rows,
                    {
                      principal_type: "group",
                      principal_id: "",
                      effect: "allow",
                      security_domain: null,
                    },
                  ])
                }
              >
                添加规则
              </button>
              <button
                className="btn small"
                type="button"
                onClick={() => void saveAcl()}
              >
                保存 ACL
              </button>
            </div>
            <p className="hint">
              保存的是文档自己的完整规则集（整体替换）。从所属空间继承的规则不在这里，
              也不会被这里保存的内容覆盖。
            </p>
            {inherited.length > 0 ? (
              <div className="sp-inherit-note">
                <strong>
                  继承自空间「{doc.space_name}」的规则（只读
                  {inherited.some((r) => r.effect === "deny")
                    ? "；其中的拒绝优先于上面任何允许"
                    : ""}
                  ）
                </strong>
                <ul className="sp-inherit-list">
                  {inherited.map((r, i) => (
                    <li key={i}>
                      <span
                        className={`badge ${r.effect === "allow" ? "ok" : "danger"}`}
                      >
                        {r.effect === "allow" ? "允许" : "拒绝"}
                      </span>{" "}
                      <span className="mono">
                        {r.principal_type}:{r.principal_id}
                      </span>
                      {r.security_domain ? (
                        <span className="muted">
                          （限业务域 {r.security_domain}）
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                要修改这些规则，请到 <a href="/admin/spaces">空间管理</a>。
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="section-divider">
        <strong>版本操作</strong>
        <div className="form-row" style={{ marginTop: 8 }}>
          <div className="field">
            <label>版本</label>
            <select
              value={versionId}
              onChange={(e) => setVersionId(e.target.value)}
            >
              {doc.versions.map((v) => (
                <option key={v.version_id} value={v.version_id}>
                  {v.version_id}（{statusLabel(v.status)}）
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>
              操作原因
              <span className="hint">撤版/删除时记录</span>
            </label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="如：内容过期"
            />
          </div>
        </div>
        <div className="row-actions">
          <button
            className="btn small ghost"
            type="button"
            onClick={() => void reindex()}
          >
            重建该版本索引
          </button>
          <button
            className="btn small warn"
            style={{
              background: "var(--warn)",
              borderColor: "var(--warn)",
              color: "#fff",
            }}
            type="button"
            onClick={() => void retire()}
          >
            撤销该版本
          </button>
          <button
            className="btn small danger"
            type="button"
            onClick={() => void remove()}
          >
            删除文档…
          </button>
        </div>
      </div>
    </div>
  );
}
