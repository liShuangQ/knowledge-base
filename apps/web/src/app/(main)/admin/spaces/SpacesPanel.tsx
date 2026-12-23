"use client";

/**
 * 空间管理：空间的增删改 + 空间级授权（产品化 P0-2，ADR-0007）。
 * 数据与操作全部经 BFF 代理走 /spaces*。本组件只负责交互与呈现：
 * 谁能建空间、规则合不合法、变更如何生效全部在服务端裁决，这里不做任何权限判断。
 *
 * 界面上每句关于「生效」的说明都对应服务端的确定性裁决：
 * - 文档的有效规则 = 文档自己的规则 ∪ 所属空间的规则，任一级的拒绝都生效；
 * - 在空间上保存规则后授权判定立即按新规则执行；空间内文档的检索索引异步收敛——
 *   收敛前新授予的权限可能暂时搜不到，撤销与拒绝立即生效（只会少暴露，不会多暴露）。
 */
import { useCallback, useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type {
  AclEntry,
  ApiErrorBody,
  IdentityGroup,
  IdentityUser,
  SpaceView,
} from "@/lib/types";

type Call<T> = { ok: boolean; status: number; data: T };

function errText(res: Call<unknown>, fallback: string): string {
  const error = (res.data as ApiErrorBody | undefined)?.error;
  return error?.message ?? `${fallback}（HTTP ${res.status}）`;
}

type Notice = { tone: "ok" | "danger"; text: string };

export function SpacesPanel() {
  const [spaces, setSpaces] = useState<SpaceView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  /** 展开管理面板的空间（名称/描述 + 空间级授权）；一次只展开一个 */
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await apiCall<{ items: SpaceView[] } & ApiErrorBody>("spaces");
    if (res.ok) {
      setSpaces(res.data.items ?? []);
      setError(null);
    } else {
      setSpaces(null);
      setError(errText(res, "加载空间失败"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    const res = await apiCall<{ space: SpaceView } & ApiErrorBody>("spaces", {
      method: "POST",
      body: jsonBody({
        name: newName.trim(),
        description: newDescription.trim() || null,
      }),
    });
    setBusy(false);
    if (res.ok) {
      setNewName("");
      setNewDescription("");
      setQuery("");
      setError(null);
      setNotice({
        tone: "ok",
        text: `已创建空间「${res.data.space.name}」。下一步：在操作里点「管理」，给用户组配置这个空间的授权。`,
      });
      await load();
    } else {
      setNotice(null);
      setError(errText(res, "创建空间失败"));
    }
  }

  async function remove(space: SpaceView) {
    if (
      !window.confirm(
        `删除空间「${space.name}」？空间内的文档必须先全部移出；空间上的授权规则会随空间一并删除。`,
      )
    ) {
      return;
    }
    setBusy(true);
    const res = await apiCall<ApiErrorBody>(
      `spaces/${encodeURIComponent(space.space_id)}`,
      { method: "DELETE" },
    );
    setBusy(false);
    if (res.ok) {
      setOpenId(null);
      setError(null);
      setNotice({ tone: "ok", text: `已删除空间「${space.name}」` });
      await load();
    } else {
      setNotice(null);
      setError(errText(res, "删除空间失败"));
    }
  }

  const open = spaces?.find((s) => s.space_id === openId) ?? null;
  const orderedSpaces = spaces
    ? [...spaces].sort(
        (a, b) =>
          Number(b.is_default) - Number(a.is_default) ||
          b.doc_count - a.doc_count ||
          a.name.localeCompare(b.name, "zh-CN"),
      )
    : [];
  const normalizedQuery = query.trim().toLowerCase();
  const visibleSpaces = normalizedQuery
    ? orderedSpaces.filter(
        (s) =>
          s.name.toLowerCase().includes(normalizedQuery) ||
          s.space_id.toLowerCase().includes(normalizedQuery),
      )
    : orderedSpaces;

  if (spaces === null && error === null) {
    return (
      <div className="state-block" role="status">
        <span className="spinner" aria-hidden />
        加载空间…
      </div>
    );
  }

  return (
    <div>
      <div className="alert info">
        <strong>空间是租户下的第一级分区</strong>
        ：文档的有效授权 = 文档自己的规则 ∪
        所属空间的规则，任一级的「拒绝」都生效。
        在空间上给用户组授权，空间内的全部文档立即继承；文档级规则只能在它之上做加减，
        挑不掉空间级的拒绝。成员与用户组在{" "}
        <a href="/admin/identity">身份与权限</a>里维护。
      </div>
      {notice ? (
        <div
          className={`alert ${notice.tone}`}
          role={notice.tone === "ok" ? "status" : "alert"}
        >
          {notice.text}
        </div>
      ) : null}
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}

      <div className="card">
        <div className="idm-toolbar">
          <form
            className="idm-search"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <input
              type="text"
              aria-label="新空间名称"
              placeholder="新空间名称，如 财务共享区"
              value={newName}
              maxLength={64}
              onChange={(e) => setNewName(e.target.value)}
            />
            <button
              className="btn"
              type="submit"
              disabled={busy || !newName.trim()}
            >
              {busy ? "创建中…" : "新建空间"}
            </button>
          </form>
          <input
            type="text"
            aria-label="新空间描述"
            className="sp-desc-input"
            placeholder="描述（可选）"
            value={newDescription}
            maxLength={500}
            onChange={(e) => setNewDescription(e.target.value)}
          />
        </div>

        {spaces === null ? null : spaces.length === 0 ? (
          <div className="state-block empty">
            <div className="state-title">还没有空间</div>
            <div className="state-hint">在上方新建一个。</div>
          </div>
        ) : (
          <>
            <div className="idm-toolbar">
              <div className="idm-search">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="按空间名称或 ID 搜索"
                  aria-label="搜索空间"
                />
                {query ? (
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => setQuery("")}
                  >
                    清除
                  </button>
                ) : null}
              </div>
              <span className="muted">
                共 {spaces.length} 个空间 ·{" "}
                {spaces.filter((s) => s.doc_count > 0).length} 个有文档
              </span>
            </div>
            {visibleSpaces.length === 0 ? (
              <p className="muted">没有匹配的空间。</p>
            ) : (
              <div className="table-scroll">
                <table className="table idm-table sp-table">
                  <thead>
                    <tr>
                      <th>空间</th>
                      <th>描述</th>
                      <th>文档数</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleSpaces.map((s) => (
                      <tr key={s.space_id} data-space-id={s.space_id}>
                        <td className="nowrap">
                          {s.name}
                          {s.is_default ? (
                            <span className="badge muted"> 默认 </span>
                          ) : null}
                          <div className="mono muted">{s.space_id}</div>
                        </td>
                        <td>{s.description ?? "—"}</td>
                        <td className="nowrap">
                          <a
                            className="muted-link"
                            href={`/documents?space_id=${encodeURIComponent(s.space_id)}`}
                          >
                            {s.doc_count}
                          </a>
                        </td>
                        <td>
                          <div className="idm-row-actions">
                            <button
                              className="btn small"
                              disabled={busy}
                              onClick={() => {
                                setOpenId((cur) =>
                                  cur === s.space_id ? null : s.space_id,
                                );
                                setNotice(null);
                              }}
                            >
                              {openId === s.space_id ? "收起" : "管理"}
                            </button>
                            <button
                              className="btn small ghost"
                              disabled={busy || s.is_default || s.doc_count > 0}
                              title={
                                s.is_default
                                  ? "默认空间不可删除"
                                  : s.doc_count > 0
                                    ? "空间内仍有文档，请先全部移出"
                                    : "删除空间及其授权规则"
                              }
                              onClick={() => void remove(s)}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {/* 管理面板渲染在表格下方，而不是嵌在单元格里：
            嵌在单元格里的话，面板里的规则表会把整张表撑开，窄屏下空间名列被挤出可视区 */}
        {open ? (
          <SpaceManageCard
            key={open.space_id}
            space={open}
            onChanged={() => void load()}
            onNotice={setNotice}
            onError={setError}
          />
        ) : null}
      </div>
    </div>
  );
}

interface PickerHit {
  principal_type: "user" | "group";
  principal_id: string;
  label: string;
  sub: string;
}

/** 一个空间的管理面板：名称/描述 + 空间级授权（整体替换语义） */
function SpaceManageCard({
  space,
  onChanged,
  onNotice,
  onError,
}: {
  space: SpaceView;
  onChanged: () => void;
  onNotice: (notice: Notice | null) => void;
  onError: (message: string | null) => void;
}) {
  const [name, setName] = useState(space.name);
  const [description, setDescription] = useState(space.description ?? "");
  const [rules, setRules] = useState<AclEntry[] | null>(null);
  const [picker, setPicker] = useState("");
  const [hits, setHits] = useState<PickerHit[]>([]);
  const [busy, setBusy] = useState(false);

  const base = `spaces/${encodeURIComponent(space.space_id)}`;

  const loadRules = useCallback(async () => {
    const res = await apiCall<{ acl: AclEntry[] } & ApiErrorBody>(
      `${base}/acl`,
    );
    if (res.ok) {
      setRules(res.data.acl ?? []);
      onError(null);
    } else {
      setRules(null);
      onError(errText(res, "加载空间授权失败"));
    }
  }, [base, onError]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  // 添加主体：按组名 / 用户名 / 姓名搜索（防抖）
  useEffect(() => {
    const term = picker.trim();
    if (!term) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        const [groups, users] = await Promise.all([
          apiCall<{ items: IdentityGroup[] } & ApiErrorBody>(
            `admin/identity/groups?search=${encodeURIComponent(term)}`,
          ),
          apiCall<{ items: IdentityUser[] } & ApiErrorBody>(
            `admin/identity/users?max=6&search=${encodeURIComponent(term)}`,
          ),
        ]);
        const found: PickerHit[] = [];
        if (groups.ok) {
          for (const g of (groups.data.items ?? []).slice(0, 6)) {
            found.push({
              principal_type: "group",
              principal_id: g.principal_id,
              label: g.name,
              sub: `用户组 · ${g.member_count} 人`,
            });
          }
        }
        if (users.ok) {
          for (const u of users.data.items ?? []) {
            found.push({
              principal_type: "user",
              principal_id: u.principal_id,
              label: u.username,
              sub: `用户 · ${u.last_name} ${u.first_name}`.trim(),
            });
          }
        }
        setHits(found);
      })();
    }, 250);
    return () => clearTimeout(timer);
  }, [picker]);

  async function saveMeta() {
    setBusy(true);
    const res = await apiCall<ApiErrorBody>(base, {
      method: "PATCH",
      body: jsonBody({
        name: name.trim(),
        description: description.trim() || null,
      }),
    });
    setBusy(false);
    if (res.ok) {
      onNotice({ tone: "ok", text: `已更新空间「${name.trim()}」` });
      onChanged();
    } else {
      onNotice(null);
      onError(errText(res, "保存失败"));
    }
  }

  async function saveAcl() {
    setBusy(true);
    const res = await apiCall<
      { count: number; affected_docs: number; bumped: number } & ApiErrorBody
    >(`${base}/acl`, {
      method: "PUT",
      body: jsonBody({ entries: rules ?? [] }),
    });
    setBusy(false);
    if (res.ok) {
      onNotice({
        tone: "ok",
        text:
          `已保存空间「${space.name}」的 ${res.data.count} 条授权规则，立即生效：` +
          `授权判定已按新规则执行，${res.data.bumped} 名用户的查询缓存已失效。` +
          (res.data.affected_docs > 0
            ? `空间内 ${res.data.affected_docs} 篇文档继承新规则，检索索引异步更新——` +
              "更新前，新授予的权限可能暂时搜不到，撤销与拒绝立即生效（只会少暴露）。"
            : "空间内目前没有文档。"),
      });
      onChanged();
    } else {
      onNotice(null);
      onError(errText(res, "保存授权失败"));
    }
  }

  const setRule = (i: number, patch: Partial<AclEntry>) =>
    setRules((rows) =>
      (rows ?? []).map((r, idx) => (idx === i ? { ...r, ...patch } : r)),
    );

  const present = new Set(
    (rules ?? []).map((r) => `${r.principal_type}\0${r.principal_id}`),
  );

  return (
    <div className="idm-subcard">
      <h2 className="card-title">
        管理空间
        <span className="hint">
          {space.name} · {space.doc_count} 篇文档
        </span>
      </h2>

      {!space.is_default ? (
        <div className="section-divider">
          <strong>名称与描述</strong>
          <div className="form-row" style={{ marginTop: 8 }}>
            <div className="field">
              <label htmlFor="sp-edit-name">空间名称</label>
              <input
                id="sp-edit-name"
                type="text"
                value={name}
                maxLength={64}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="sp-edit-desc">
                空间描述
                <span className="hint">可选</span>
              </label>
              <input
                id="sp-edit-desc"
                type="text"
                value={description}
                maxLength={500}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
          <div className="row-actions">
            <button
              className="btn small"
              type="button"
              disabled={busy || !name.trim()}
              onClick={() => void saveMeta()}
            >
              保存名称与描述
            </button>
          </div>
        </div>
      ) : null}

      <div className="section-divider">
        <strong>空间级授权</strong>
        <span className="hint" style={{ marginLeft: 8 }}>
          空间内的每篇文档都继承这里的规则；拒绝优先，文档级规则挑不掉这里的拒绝。
          {space.is_default ? "默认空间不可改名或删除，但可以配置授权。" : ""}
        </span>
        {rules === null ? (
          <p className="muted">载入中…</p>
        ) : (
          <>
            <div className="field" style={{ marginTop: 8, maxWidth: 420 }}>
              <label htmlFor="sp-rule-picker">添加用户或用户组</label>
              <div className="idm-picker-wrap">
                <input
                  id="sp-rule-picker"
                  type="text"
                  value={picker}
                  maxLength={100}
                  onChange={(e) => setPicker(e.target.value)}
                  placeholder="输入组名、用户名或姓名搜索"
                  autoComplete="off"
                />
                {hits.length > 0 ? (
                  <div className="idm-picker" aria-label="匹配的用户与用户组">
                    {hits
                      .filter(
                        (h) =>
                          !present.has(
                            `${h.principal_type}\0${h.principal_id}`,
                          ),
                      )
                      .map((h) => (
                        <button
                          key={`${h.principal_type}:${h.principal_id}`}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRules((rows) => [
                              ...(rows ?? []),
                              {
                                principal_type: h.principal_type,
                                principal_id: h.principal_id,
                                effect: "allow",
                                security_domain: null,
                              },
                            ]);
                            setPicker("");
                            setHits([]);
                          }}
                        >
                          <span className="mono">{h.label}</span>
                          <span className="muted"> · {h.sub}</span>
                        </button>
                      ))}
                  </div>
                ) : picker.trim() ? (
                  <div className="hint">没有可添加的匹配项。</div>
                ) : null}
              </div>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table className="table idm-table sp-rule-table">
                <thead>
                  <tr>
                    <th>主体类型</th>
                    <th>主体</th>
                    <th>效果</th>
                    <th>业务域限制</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rules.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="muted">
                        暂无规则：这个空间里的文档只按文档自己的规则授权。
                      </td>
                    </tr>
                  ) : null}
                  {rules.map((row, i) => (
                    <tr key={i}>
                      <td>
                        <select
                          aria-label={`规则 ${i + 1} 的主体类型`}
                          value={row.principal_type}
                          disabled={busy}
                          onChange={(e) =>
                            setRule(i, {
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
                          aria-label={`规则 ${i + 1} 的主体`}
                          value={row.principal_id}
                          disabled={busy}
                          onChange={(e) =>
                            setRule(i, { principal_id: e.target.value })
                          }
                          placeholder="group:finance"
                        />
                      </td>
                      <td>
                        <select
                          aria-label={`规则 ${i + 1} 的效果`}
                          value={row.effect}
                          disabled={busy}
                          onChange={(e) =>
                            setRule(i, {
                              effect: e.target.value as AclEntry["effect"],
                            })
                          }
                        >
                          <option value="allow">允许</option>
                          <option value="deny">拒绝</option>
                        </select>
                      </td>
                      <td>
                        <input
                          type="text"
                          aria-label={`规则 ${i + 1} 的业务域限制`}
                          value={row.security_domain ?? ""}
                          disabled={busy}
                          onChange={(e) =>
                            setRule(i, {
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
                          disabled={busy}
                          onClick={() =>
                            setRules((rows) =>
                              (rows ?? []).filter((_, idx) => idx !== i),
                            )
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
                disabled={busy}
                onClick={() =>
                  setRules((rows) => [
                    ...(rows ?? []),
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
                disabled={busy}
                onClick={() => void saveAcl()}
              >
                {busy ? "保存中…" : "保存空间授权"}
              </button>
            </div>
            <p className="hint">
              保存的是这个空间的完整规则集（整体替换）。同一个主体在一个空间上只能有一条规则。
            </p>
          </>
        )}
      </div>
    </div>
  );
}
