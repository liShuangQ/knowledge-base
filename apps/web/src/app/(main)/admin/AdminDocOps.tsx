"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import { AUTHORITY_LABELS, statusLabel } from "@/lib/constants";
import type { AclEntry, ApiErrorBody, DocumentDetail } from "@/lib/types";

function Notes({ note }: { note: string | null }) {
  if (!note) return null;
  return (
    <div className="alert info" role="status">
      {note}
    </div>
  );
}

export function AdminDocOps({
  doc,
  tenantId,
}: {
  doc: DocumentDetail;
  tenantId: string;
}) {
  const router = useRouter();
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 业务属性
  const [domain, setDomain] = useState(doc.domain ?? "");
  const [authority, setAuthority] = useState(doc.authority_level);

  // ACL 编辑
  const [acl, setAcl] = useState<AclEntry[]>([]);
  const [aclLoaded, setAclLoaded] = useState(false);

  // 版本操作
  const [versionId, setVersionId] = useState(
    doc.manifest.current_version_id ?? doc.versions[0]?.version_id ?? "",
  );
  const [reason, setReason] = useState("");

  useEffect(() => {
    let alive = true;
    apiCall<{ acl: AclEntry[] } & ApiErrorBody>(
      `admin/resources/${encodeURIComponent(tenantId)}/${encodeURIComponent(doc.doc_id)}`,
    ).then((res) => {
      if (!alive) return;
      if (res.ok) {
        setAcl(res.data.acl ?? []);
        setAclLoaded(true);
      } else {
        setAclLoaded(true); // 404 = 尚无 ACL 记录
      }
    });
    return () => {
      alive = false;
    };
  }, [tenantId, doc.doc_id]);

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
        <strong>ACL 规则集</strong>
        <span className="hint" style={{ marginLeft: 8 }}>
          deny 优先；无匹配 allow 即拒绝。保存后提升相关主体授权代际。
        </span>
        {!aclLoaded ? (
          <p className="muted">载入中…</p>
        ) : (
          <table className="table" style={{ marginTop: 8 }}>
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
                        setEntry(i, { security_domain: e.target.value || null })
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
        )}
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
