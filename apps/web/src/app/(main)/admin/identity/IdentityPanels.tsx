"use client";

/**
 * 身份与权限：用户 / 用户组管理面板（产品化 P0-1，ADR-0006）。
 * 数据与操作全部经 BFF 代理走 /admin/identity/*。本组件只负责交互与呈现：
 * 对象归属、可写字段、变更是否即时生效都在服务端裁决，这里不做任何权限判断。
 *
 * 交互约定：
 * - 每次「会让旧登录凭证失效」的操作（改组成员、禁用、重置密码、改组名）之后，
 *   把服务端返回的生效情况原样呈现给管理员（谁需要重新登录、会话是否注销）；
 * - 初始/重置密码只在响应里出现一次：界面同样只显示一次，不写入任何持久状态。
 */
import { useCallback, useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import { formatTime } from "@/lib/format";
import type {
  ApiErrorBody,
  IdentityEffect,
  IdentityGroup,
  IdentityUser,
} from "@/lib/types";

const PAGE = 20;

type Call<T> = { ok: boolean; status: number; data: T };

function errText(res: Call<unknown>, fallback: string): string {
  const error = (res.data as ApiErrorBody | undefined)?.error;
  return error?.message ?? `${fallback}（HTTP ${res.status}）`;
}

/** 一次身份变更的生效说明：把「撤权传播」的事实讲清楚，而不是笼统地说「成功」 */
function EffectNotice({
  effect,
  what,
}: {
  effect: IdentityEffect | null;
  what: string;
}) {
  if (!effect || effect.principals === 0) {
    return (
      <div className="alert ok" role="status">
        {what}：没有成员关系变化，无需任何人重新登录。
      </div>
    );
  }
  return (
    <div className="alert ok" role="status">
      <strong>{what}，已即时生效。</strong>
      {effect.principals}{" "}
      名用户此前签发的登录凭证已全部失效（包括变更前一刻刚刷新的），
      须重新登录才能继续使用；
      {effect.sessions_revoked === effect.principals
        ? "会话已全部注销，无法续期；"
        : `会话注销 ${effect.sessions_revoked}/${effect.principals}（未注销的也无法续期）；`}
      查询缓存已失效（{effect.generation_bumped}{" "}
      人）。经用户组继承的授权随新登录的声明立即生效。
    </div>
  );
}

/** 初始 / 重置密码的一次性展示 */
function PasswordReveal({
  label,
  password,
  onDismiss,
}: {
  label: string;
  password: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="alert warn" role="alert">
      <strong>{label}</strong>：<span className="mono">{password}</span>
      <div className="idm-reveal-hint">
        只显示这一次，系统不保存。请通过安全渠道转交本人。
      </div>
      <div className="row-actions">
        <button className="btn small" onClick={copy}>
          {copied ? "已复制" : "复制"}
        </button>
        <button className="btn small ghost" onClick={onDismiss}>
          我已转交，隐藏
        </button>
      </div>
    </div>
  );
}

async function listGroups(): Promise<IdentityGroup[]> {
  const res = await apiCall<{ items: IdentityGroup[] } & ApiErrorBody>(
    "admin/identity/groups",
  );
  if (!res.ok) throw new Error(errText(res, "加载用户组失败"));
  return res.data.items ?? [];
}

// ---------------------------------------------------------------------------
// 用户
// ---------------------------------------------------------------------------

export function UsersPanel() {
  const [items, setItems] = useState<IdentityUser[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<IdentityUser | null>(null);
  const [revealed, setRevealed] = useState<{
    label: string;
    password: string;
  } | null>(null);
  const [effect, setEffect] = useState<{
    what: string;
    effect: IdentityEffect | null;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    const qs = new URLSearchParams({
      max: String(PAGE),
      first: String(offset),
    });
    if (query) qs.set("search", query);
    const res = await apiCall<
      { items: IdentityUser[]; total: number } & ApiErrorBody
    >(`admin/identity/users?${qs.toString()}`);
    if (res.ok) {
      setItems(res.data.items ?? []);
      setTotal(res.data.total ?? 0);
      setError(null);
    } else {
      setItems(null);
      setError(errText(res, "加载用户失败"));
    }
  }, [offset, query]);

  useEffect(() => {
    void load();
  }, [load, tick]);

  const reload = () => setTick((n) => n + 1);
  const selected = items?.find((u) => u.id === selectedId) ?? null;
  const enabledCount = items?.filter((u) => u.enabled).length ?? 0;
  const groupedCount =
    items?.filter((u) => u.group_names.length > 0).length ?? 0;

  async function setEnabled(user: IdentityUser, enable: boolean) {
    const verb = enable ? "启用" : "禁用";
    const detail = enable
      ? "启用后该用户可重新登录。"
      : "禁用后该用户立即失去访问：已登录的会话会被强制下线，且无法再登录。";
    if (!window.confirm(`确认${verb}用户 ${user.username}？${detail}`)) return;
    setBusyId(user.id);
    const res = await apiCall<{ effect: IdentityEffect | null } & ApiErrorBody>(
      `admin/identity/users/${encodeURIComponent(user.id)}/${enable ? "enable" : "disable"}`,
      { method: "POST" },
    );
    setBusyId(null);
    if (res.ok) {
      setEffect({
        what: `已${verb}用户 ${user.username}`,
        effect: res.data.effect,
      });
    } else {
      setEffect(null);
      setError(errText(res, `${verb}失败`));
    }
    reload();
  }

  async function resetPassword(user: IdentityUser) {
    if (
      !window.confirm(
        `为用户 ${user.username} 重置密码？旧密码立即失效，该用户已登录的会话会被强制下线。`,
      )
    ) {
      return;
    }
    setBusyId(user.id);
    const res = await apiCall<
      { password: string; effect: IdentityEffect } & ApiErrorBody
    >(`admin/identity/users/${encodeURIComponent(user.id)}/reset-password`, {
      method: "POST",
    });
    setBusyId(null);
    if (res.ok) {
      setRevealed({
        label: `用户 ${user.username} 的新密码`,
        password: res.data.password,
      });
      setEffect({
        what: `已重置用户 ${user.username} 的密码`,
        effect: res.data.effect,
      });
      setError(null);
    } else {
      setError(errText(res, "重置密码失败"));
    }
  }

  if (items === null && error === null) {
    return (
      <div className="state-block" role="status">
        <span className="spinner" aria-hidden />
        加载用户…
      </div>
    );
  }

  return (
    <div className="idm-workspace">
      {revealed ? (
        <PasswordReveal
          label={revealed.label}
          password={revealed.password}
          onDismiss={() => setRevealed(null)}
        />
      ) : null}
      {effect ? (
        <EffectNotice effect={effect.effect} what={effect.what} />
      ) : null}
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}

      <div className="idm-overview">
        <div className="idm-stat-card">
          <span className="idm-stat-label">用户总数</span>
          <strong>{total.toLocaleString()}</strong>
          <span className="muted">当前查询结果</span>
        </div>
        <div className="idm-stat-card">
          <span className="idm-stat-label">已启用</span>
          <strong>{enabledCount.toLocaleString()}</strong>
          <span className="muted">当前页</span>
        </div>
        <div className="idm-stat-card">
          <span className="idm-stat-label">已加入用户组</span>
          <strong>{groupedCount.toLocaleString()}</strong>
          <span className="muted">当前页</span>
        </div>
        <div className="idm-stat-card">
          <span className="idm-stat-label">已禁用</span>
          <strong>
            {Math.max(0, (items?.length ?? 0) - enabledCount).toLocaleString()}
          </strong>
          <span className="muted">当前页</span>
        </div>
      </div>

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
              aria-label="搜索用户"
              placeholder="按用户名、姓名或邮箱搜索"
              value={search}
              maxLength={100}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn" type="submit">
              搜索
            </button>
          </form>
          <button
            className="btn"
            onClick={() => {
              setCreating((v) => !v);
              setEditing(null);
              setSelectedId(null);
            }}
          >
            {creating ? "收起" : "新建用户"}
          </button>
        </div>

        {/* 新建/编辑表单渲染在表格上方而不是嵌在表格行里：
            嵌在单元格里的话，窄屏下表单会被表格的最小宽度撑开，要横向滚动才能填 */}
        {creating ? (
          <NewUserCard
            onCancel={() => setCreating(false)}
            onCreated={(user, password) => {
              setCreating(false);
              setRevealed({
                label: `用户 ${user.username} 的初始密码`,
                password,
              });
              setEffect(null);
              setError(null);
              setSelectedId(user.id);
              setEditing(null);
              reload();
            }}
            onError={setError}
          />
        ) : editing ? (
          <EditUserCard
            key={editing.id}
            user={editing}
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null);
              setError(null);
              reload();
            }}
            onError={setError}
          />
        ) : null}

        {items === null ? null : items.length === 0 ? (
          <div className="state-block empty">
            <div className="state-title">没有匹配的用户</div>
            <div className="state-hint">换个关键词，或点击「新建用户」。</div>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table idm-table idm-table-users">
              <thead>
                <tr>
                  <th>用户名</th>
                  <th>姓名</th>
                  <th>邮箱</th>
                  <th>所属组</th>
                  <th>状态</th>
                  <th>创建时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((u) => (
                  <UserRow
                    key={u.id}
                    user={u}
                    busy={busyId === u.id}
                    editing={editing?.id === u.id}
                    selected={selectedId === u.id}
                    onSelect={() => setSelectedId(u.id)}
                    onEnable={() => setEnabled(u, true)}
                    onDisable={() => setEnabled(u, false)}
                    onResetPassword={() => resetPassword(u)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="pager">
          <span className="pager-info">
            第 {Math.floor(offset / PAGE) + 1} 页 · 共 {total} 名用户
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
      {selected ? (
        <UserDetailDrawer
          user={selected}
          busy={busyId === selected.id}
          editing={editing?.id === selected.id}
          onClose={() => setSelectedId(null)}
          onEdit={() => {
            setEditing(selected);
            setCreating(false);
            setSelectedId(null);
          }}
          onEnable={() => setEnabled(selected, true)}
          onDisable={() => setEnabled(selected, false)}
          onResetPassword={() => resetPassword(selected)}
        />
      ) : null}
    </div>
  );
}

function UserRow({
  user,
  busy,
  editing,
  selected,
  onSelect,
  onEnable,
  onDisable,
  onResetPassword,
}: {
  user: IdentityUser;
  busy: boolean;
  editing: boolean;
  selected: boolean;
  onSelect: () => void;
  onEnable: () => void;
  onDisable: () => void;
  onResetPassword: () => void;
}) {
  return (
    <tr className={selected ? "selected" : undefined} onClick={onSelect}>
      <td>
        <div className="idm-user-identity">
          <span className="idm-avatar" aria-hidden="true">
            {(user.first_name || user.username).slice(0, 1).toUpperCase()}
          </span>
          <span>
            <strong>{user.username}</strong>
            <span className="mono muted">{user.principal_id}</span>
          </span>
        </div>
      </td>
      <td className="nowrap">
        {user.last_name} {user.first_name}
      </td>
      <td>{user.email}</td>
      <td>
        {user.group_names.length === 0
          ? "—"
          : user.group_names.map((g) => (
              <span key={g} className="tag">
                {g}
              </span>
            ))}
      </td>
      <td>
        {user.enabled ? (
          <span className="badge ok">正常</span>
        ) : (
          <span className="badge danger">已禁用</span>
        )}
      </td>
      <td className="muted nowrap">{formatTime(user.created_at)}</td>
      <td>
        <div className="idm-row-actions">
          <button
            type="button"
            className="btn small ghost"
            onClick={(e) => {
              e.stopPropagation();
              onSelect();
            }}
            disabled={busy}
          >
            {selected || editing ? "已选中" : "查看"}
          </button>
          <button
            type="button"
            className="btn small ghost"
            onClick={(e) => {
              e.stopPropagation();
              onResetPassword();
            }}
            disabled={busy || !user.enabled}
            title={
              user.enabled
                ? "生成新密码并使旧登录凭证失效"
                : "已禁用的用户无需重置"
            }
          >
            重置密码
          </button>
          {user.enabled ? (
            <button
              type="button"
              className="btn small danger"
              onClick={(e) => {
                e.stopPropagation();
                onDisable();
              }}
              disabled={busy}
            >
              禁用
            </button>
          ) : (
            <button
              type="button"
              className="btn small"
              onClick={(e) => {
                e.stopPropagation();
                onEnable();
              }}
              disabled={busy}
            >
              启用
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function UserDetailDrawer({
  user,
  busy,
  editing,
  onClose,
  onEdit,
  onEnable,
  onDisable,
  onResetPassword,
}: {
  user: IdentityUser;
  busy: boolean;
  editing: boolean;
  onClose: () => void;
  onEdit: () => void;
  onEnable: () => void;
  onDisable: () => void;
  onResetPassword: () => void;
}) {
  const displayName =
    `${user.last_name} ${user.first_name}`.trim() || user.username;
  return (
    <div className="drawer-mask" role="presentation" onClick={onClose}>
      <aside
        className="drawer idm-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`用户详情：${displayName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-head">
          <div className="idm-drawer-identity">
            <span className="idm-avatar idm-avatar-lg" aria-hidden="true">
              {(user.first_name || user.username).slice(0, 1).toUpperCase()}
            </span>
            <div>
              <span className="badge info">用户详情</span>
              <h2>{displayName}</h2>
              <span className="mono muted">{user.username}</span>
            </div>
          </div>
          <button type="button" className="btn small ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="idm-detail-grid">
          <div>
            <span>用户名</span>
            <strong className="mono">{user.username}</strong>
          </div>
          <div>
            <span>主体标识</span>
            <strong className="mono">{user.principal_id}</strong>
          </div>
          <div>
            <span>姓名</span>
            <strong>{displayName}</strong>
          </div>
          <div>
            <span>邮箱</span>
            <strong>{user.email || "—"}</strong>
          </div>
          <div>
            <span>账号状态</span>
            <strong>
              {user.enabled ? (
                <span className="badge ok">正常</span>
              ) : (
                <span className="badge danger">已禁用</span>
              )}
            </strong>
          </div>
          <div>
            <span>创建时间</span>
            <strong>{formatTime(user.created_at)}</strong>
          </div>
        </div>

        <div className="idm-detail-section">
          <h3>所属用户组</h3>
          {user.group_names.length === 0 ? (
            <p className="muted">尚未加入任何用户组。</p>
          ) : (
            <div className="idm-tags">
              {user.group_names.map((group) => (
                <span className="tag" key={group}>
                  {group}
                </span>
              ))}
            </div>
          )}
          <p className="muted idm-detail-note">
            授权通过用户组继承；改组、禁用或重置密码会使该用户此前签发的登录凭证立即失效。
          </p>
        </div>

        <div className="idm-detail-actions">
          <button
            type="button"
            className="btn"
            onClick={onEdit}
            disabled={busy}
          >
            {editing ? "正在编辑资料" : "编辑资料"}
          </button>
          <button
            type="button"
            className="btn ghost"
            onClick={onResetPassword}
            disabled={busy || !user.enabled}
            title={
              user.enabled
                ? "生成新密码并使旧登录凭证失效"
                : "已禁用的用户无需重置"
            }
          >
            重置密码
          </button>
          {user.enabled ? (
            <button
              type="button"
              className="btn danger"
              onClick={onDisable}
              disabled={busy}
            >
              禁用用户
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={onEnable}
              disabled={busy}
            >
              启用用户
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  /** 关联的控件 id：label 必须与控件关联（点击聚焦、读屏器朗读）；多控件组不传 */
  id?: string;
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="field">
      {id ? (
        <label htmlFor={id}>
          {label}
          {hint ? <span className="hint">{hint}</span> : null}
        </label>
      ) : (
        <div>
          {label}
          {hint ? <span className="hint">{hint}</span> : null}
        </div>
      )}
      {children}
    </div>
  );
}

/** 新建用户：姓、名、邮箱三项必填（缺任一项 Keycloak 会拒绝密码登录） */
function NewUserCard({
  onCancel,
  onCreated,
  onError,
}: {
  onCancel: () => void;
  onCreated: (user: IdentityUser, password: string) => void;
  onError: (message: string) => void;
}) {
  const [username, setUsername] = useState("");
  const [lastName, setLastName] = useState("");
  const [firstName, setFirstName] = useState("");
  const [email, setEmail] = useState("");
  const [groups, setGroups] = useState<IdentityGroup[] | null>(null);
  const [joined, setJoined] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    listGroups().then(setGroups, (err: Error) => setLocalError(err.message));
  }, []);

  const valid =
    /^[A-Za-z0-9][A-Za-z0-9._@-]{2,63}$/.test(username.trim()) &&
    lastName.trim().length > 0 &&
    firstName.trim().length > 0 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  async function submit() {
    setBusy(true);
    setLocalError(null);
    const res = await apiCall<
      { user: IdentityUser; initial_password: string } & ApiErrorBody
    >("admin/identity/users", {
      method: "POST",
      body: jsonBody({
        username: username.trim(),
        first_name: firstName.trim(),
        last_name: lastName.trim(),
        email: email.trim(),
        ...(joined.length > 0 ? { group_ids: joined } : {}),
      }),
    });
    setBusy(false);
    if (res.ok && res.data.user && res.data.initial_password) {
      onCreated(res.data.user, res.data.initial_password);
    } else {
      const message = errText(res, "创建用户失败");
      onError(message);
      setLocalError(message);
    }
  }

  return (
    <div className="idm-subcard">
      <h2 className="card-title">
        新建用户
        <span className="hint">
          归属当前租户；密码由系统生成，创建后只显示一次
        </span>
      </h2>
      <div className="form-row idm-user-form">
        <Field
          id="idm-new-username"
          label="用户名"
          hint="3–64 位，字母或数字开头，可含 . _ @ -"
        >
          <input
            type="text"
            id="idm-new-username"
            value={username}
            maxLength={64}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="off"
          />
        </Field>
        <Field id="idm-new-last" label="姓">
          <input
            type="text"
            id="idm-new-last"
            value={lastName}
            maxLength={100}
            onChange={(e) => setLastName(e.target.value)}
          />
        </Field>
        <Field id="idm-new-first" label="名">
          <input
            type="text"
            id="idm-new-first"
            value={firstName}
            maxLength={100}
            onChange={(e) => setFirstName(e.target.value)}
          />
        </Field>
        <Field id="idm-new-email" label="邮箱" hint="租户内不可重复">
          <input
            type="text"
            id="idm-new-email"
            value={email}
            maxLength={254}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
          />
        </Field>
      </div>
      <Field label="加入用户组" hint="可不选，稍后在「用户组」里添加成员">
        {groups === null ? (
          <span className="muted">加载用户组…</span>
        ) : groups.length === 0 ? (
          <span className="muted">还没有用户组</span>
        ) : (
          <div className="checks" role="group" aria-label="加入用户组">
            {groups.map((g) => (
              <label key={g.id}>
                <input
                  type="checkbox"
                  checked={joined.includes(g.id)}
                  onChange={(e) =>
                    setJoined((prev) =>
                      e.target.checked
                        ? [...prev, g.id]
                        : prev.filter((id) => id !== g.id),
                    )
                  }
                />
                {g.name}
              </label>
            ))}
          </div>
        )}
      </Field>
      {localError ? (
        <div className="alert danger" role="alert">
          {localError}
        </div>
      ) : null}
      <div className="row-actions">
        <button className="btn" disabled={busy || !valid} onClick={submit}>
          {busy ? "创建中…" : "创建用户"}
        </button>
        <button className="btn ghost" onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
    </div>
  );
}

/** 编辑资料：只改姓/名/邮箱，不影响登录状态 */
function EditUserCard({
  user,
  onCancel,
  onSaved,
  onError,
}: {
  user: IdentityUser;
  onCancel: () => void;
  onSaved: () => void;
  onError: (message: string) => void;
}) {
  const [lastName, setLastName] = useState(user.last_name);
  const [firstName, setFirstName] = useState(user.first_name);
  const [email, setEmail] = useState(user.email);
  const [busy, setBusy] = useState(false);

  const valid =
    lastName.trim().length > 0 &&
    firstName.trim().length > 0 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  async function submit() {
    setBusy(true);
    const res = await apiCall<ApiErrorBody>(
      `admin/identity/users/${encodeURIComponent(user.id)}`,
      {
        method: "PATCH",
        body: jsonBody({
          first_name: firstName.trim(),
          last_name: lastName.trim(),
          email: email.trim(),
        }),
      },
    );
    setBusy(false);
    if (res.ok) onSaved();
    else onError(errText(res, "保存失败"));
  }

  return (
    <div className="idm-subcard">
      <h2 className="card-title">
        编辑资料
        <span className="hint">{user.username}</span>
      </h2>
      <div className="form-row">
        <Field id="idm-edit-last" label="姓">
          <input
            type="text"
            id="idm-edit-last"
            value={lastName}
            maxLength={100}
            onChange={(e) => setLastName(e.target.value)}
          />
        </Field>
        <Field id="idm-edit-first" label="名">
          <input
            type="text"
            id="idm-edit-first"
            value={firstName}
            maxLength={100}
            onChange={(e) => setFirstName(e.target.value)}
          />
        </Field>
        <Field id="idm-edit-email" label="邮箱">
          <input
            type="text"
            id="idm-edit-email"
            value={email}
            maxLength={254}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
      </div>
      <div className="row-actions">
        <button className="btn" disabled={busy || !valid} onClick={submit}>
          {busy ? "保存中…" : "保存"}
        </button>
        <button className="btn ghost" onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 用户组
// ---------------------------------------------------------------------------

export function GroupsPanel() {
  const [groups, setGroups] = useState<IdentityGroup[] | null>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [managing, setManaging] = useState<IdentityGroup | null>(null);
  const [renaming, setRenaming] = useState<IdentityGroup | null>(null);
  const [notice, setNotice] = useState<React.ReactNode>(null);

  const load = useCallback(async () => {
    const qs = new URLSearchParams();
    if (query) qs.set("search", query);
    const res = await apiCall<{ items: IdentityGroup[] } & ApiErrorBody>(
      `admin/identity/groups${query ? `?${qs.toString()}` : ""}`,
    );
    if (res.ok) {
      setGroups(res.data.items ?? []);
      setError(null);
    } else {
      setGroups(null);
      setError(errText(res, "加载用户组失败"));
    }
  }, [query]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    const res = await apiCall<{ group: IdentityGroup } & ApiErrorBody>(
      "admin/identity/groups",
      { method: "POST", body: jsonBody({ name: newName.trim() }) },
    );
    setBusy(false);
    if (res.ok) {
      setNewName("");
      setError(null);
      setNotice(
        <div className="alert ok" role="status">
          已创建用户组「{res.data.group.name}
          」。下一步：在操作里点「成员」拉人，再到{" "}
          <a href="/admin/access">授权矩阵</a> 给这个组授权。
        </div>,
      );
      await load();
    } else {
      setError(errText(res, "创建用户组失败"));
    }
  }

  async function remove(group: IdentityGroup) {
    if (
      !window.confirm(
        `删除用户组「${group.name}」？引用该组的授权规则会一并清理。组内必须没有成员才能删除。`,
      )
    ) {
      return;
    }
    setBusy(true);
    const res = await apiCall<{ acl_docs: number } & ApiErrorBody>(
      `admin/identity/groups/${encodeURIComponent(group.id)}`,
      { method: "DELETE" },
    );
    setBusy(false);
    if (res.ok) {
      setRenaming(null);
      setManaging(null);
      setError(null);
      setNotice(
        <div className="alert ok" role="status">
          已删除用户组「{group.name}」
          {res.data.acl_docs > 0
            ? `，并清理了 ${res.data.acl_docs} 篇文档中引用它的授权规则（相关文档的检索索引会异步更新）。`
            : "。没有文档引用它，授权规则无需清理。"}
        </div>,
      );
      await load();
    } else {
      setError(errText(res, "删除用户组失败"));
    }
  }

  if (groups === null && error === null) {
    return (
      <div className="state-block" role="status">
        <span className="spinner" aria-hidden />
        加载用户组…
      </div>
    );
  }

  return (
    <div>
      {notice ? <div>{notice}</div> : null}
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
              setQuery(search.trim());
            }}
          >
            <input
              type="text"
              aria-label="搜索用户组"
              placeholder="按组名搜索"
              value={search}
              maxLength={100}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn" type="submit">
              搜索
            </button>
          </form>
          <form
            className="idm-search"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <input
              type="text"
              aria-label="新用户组名称"
              placeholder="新用户组名称，如 财务部"
              value={newName}
              maxLength={64}
              onChange={(e) => setNewName(e.target.value)}
            />
            <button
              className="btn"
              type="submit"
              disabled={busy || !newName.trim()}
            >
              {busy ? "创建中…" : "新建用户组"}
            </button>
          </form>
        </div>
        <p className="hint">
          组名在整套系统内唯一。授权规则以{" "}
          <span className="mono">group:组名</span> 引用用户组；
          改组名时规则会自动迁移。
        </p>

        {groups === null ? null : groups.length === 0 ? (
          <div className="state-block empty">
            <div className="state-title">没有匹配的用户组</div>
            <div className="state-hint">换个关键词，或在上方新建一个。</div>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table idm-table idm-table-groups">
              <thead>
                <tr>
                  <th>组名</th>
                  <th>授权标识</th>
                  <th>成员数</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <GroupRow
                    key={g.id}
                    group={g}
                    busy={busy}
                    managing={managing?.id === g.id}
                    renaming={renaming?.id === g.id}
                    onManage={() => {
                      setManaging((cur) => (cur?.id === g.id ? null : g));
                      setRenaming(null);
                      setNotice(null);
                    }}
                    onRename={() => {
                      setRenaming((cur) => (cur?.id === g.id ? null : g));
                      setManaging(null);
                    }}
                    onDelete={() => remove(g)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* 改名/成员面板渲染在表格下方而不是嵌在表格行里：
            嵌在单元格里的话，面板的最小宽度会把整张表撑开，窄屏下组名列被挤出可视区 */}
        {renaming ? (
          <RenameCard
            key={renaming.id}
            group={renaming}
            onCancel={() => setRenaming(null)}
            onRenamed={(result) => {
              setRenaming(null);
              setError(null);
              setNotice(
                <>
                  <EffectNotice
                    effect={result.effect}
                    what={`用户组「${renaming.name}」已改名为「${result.group.name}」`}
                  />
                  <div className="alert info" role="status">
                    {result.acl_docs > 0
                      ? `${result.acl_docs} 篇文档里引用该组的授权规则已迁移到 ${result.group.principal_id}；这些文档的检索索引会异步更新，更新前成员可能暂时搜不到（不会多暴露）。`
                      : "没有文档引用该组，授权规则无需迁移。"}
                  </div>
                </>,
              );
              void load();
            }}
            onError={setError}
          />
        ) : null}
        {managing ? (
          <GroupMembersCard
            key={managing.id}
            group={managing}
            onChanged={() => {
              void load();
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function GroupRow({
  group,
  busy,
  managing,
  renaming,
  onManage,
  onRename,
  onDelete,
}: {
  group: IdentityGroup;
  busy: boolean;
  managing: boolean;
  renaming: boolean;
  onManage: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  return (
    <tr>
      <td className="nowrap">{group.name}</td>
      <td>
        <span className="mono">{group.principal_id}</span>
      </td>
      <td>{group.member_count}</td>
      <td>
        <div className="idm-row-actions">
          <button className="btn small" onClick={onManage} disabled={busy}>
            {managing ? "收起成员" : "成员"}
          </button>
          <button
            className="btn small ghost"
            onClick={onRename}
            disabled={busy}
          >
            {renaming ? "收起" : "改名"}
          </button>
          <button
            className="btn small danger"
            onClick={onDelete}
            disabled={busy || group.member_count > 0}
            title={
              group.member_count > 0
                ? "组内必须没有成员才能删除（含其他租户的历史成员）"
                : "删除并清理引用该组的授权规则"
            }
          >
            删除
          </button>
        </div>
      </td>
    </tr>
  );
}

/** 成员管理：整组替换语义——每次增删都提交完整的本租户成员名单 */
function GroupMembersCard({
  group,
  onChanged,
}: {
  group: IdentityGroup;
  onChanged: () => void;
}) {
  const [all, setAll] = useState<IdentityUser[] | null>(null);
  const [shown, setShown] = useState<IdentityUser[]>([]);
  const [filter, setFilter] = useState("");
  const [picker, setPicker] = useState("");
  const [hits, setHits] = useState<IdentityUser[]>([]);
  const [busy, setBusy] = useState(false);
  const [effect, setEffect] = useState<IdentityEffect | null>(null);
  const [what, setWhat] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    // 名单要完整：接口是「整体替换本租户成员集合」，少算一个人就会把人移出组
    const members: IdentityUser[] = [];
    for (let first = 0; ; first += 100) {
      const res = await apiCall<{ items: IdentityUser[] } & ApiErrorBody>(
        `admin/identity/groups/${encodeURIComponent(group.id)}/members?max=100&first=${first}`,
      );
      if (!res.ok) {
        setAll(null);
        setError(errText(res, "加载成员失败"));
        return;
      }
      members.push(...(res.data.items ?? []));
      if ((res.data.items ?? []).length < 100) break;
    }
    setAll(members);
    setError(null);
  }, [group.id]);

  const loadShown = useCallback(async () => {
    const qs = new URLSearchParams({ max: "50" });
    if (filter.trim()) qs.set("search", filter.trim());
    const res = await apiCall<{ items: IdentityUser[] } & ApiErrorBody>(
      `admin/identity/groups/${encodeURIComponent(group.id)}/members?${qs.toString()}`,
    );
    if (res.ok) setShown(res.data.items ?? []);
  }, [group.id, filter]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    void loadShown();
  }, [loadShown]);

  useEffect(() => {
    const term = picker.trim();
    if (!term) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        const res = await apiCall<{ items: IdentityUser[] } & ApiErrorBody>(
          `admin/identity/users?max=8&search=${encodeURIComponent(term)}`,
        );
        if (res.ok) setHits(res.data.items ?? []);
      })();
    }, 250);
    return () => clearTimeout(timer);
  }, [picker]);

  async function replace(nextIds: string[], verb: string) {
    setBusy(true);
    const res = await apiCall<
      {
        effect: IdentityEffect | null;
        added: number;
        removed: number;
      } & ApiErrorBody
    >(`admin/identity/groups/${encodeURIComponent(group.id)}/members`, {
      method: "PUT",
      body: jsonBody({ user_ids: nextIds }),
    });
    setBusy(false);
    if (res.ok) {
      setError(null);
      setWhat(`已${verb}用户组「${group.name}」的成员`);
      setEffect(res.data.effect);
      await Promise.all([load(), loadShown()]);
      onChanged();
    } else {
      setError(errText(res, "更新成员失败"));
    }
  }

  const memberIds = new Set((all ?? []).map((m) => m.id));

  return (
    <div className="idm-subcard">
      <h2 className="card-title">
        成员管理
        <span className="hint">
          {group.name} · 本租户成员 {all?.length ?? "…"} 人
        </span>
      </h2>
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}
      {effect ? <EffectNotice effect={effect} what={what} /> : null}

      <div className="form-row">
        <div className="field">
          <label htmlFor="idm-member-filter">筛选已有成员</label>
          <input
            id="idm-member-filter"
            type="text"
            value={filter}
            maxLength={100}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="按用户名或姓名"
          />
        </div>
        <div className="field">
          <label htmlFor="idm-member-picker">添加成员</label>
          <div className="idm-picker-wrap">
            <input
              id="idm-member-picker"
              type="text"
              value={picker}
              maxLength={100}
              onChange={(e) => setPicker(e.target.value)}
              placeholder="输入用户名或姓名搜索"
              autoComplete="off"
            />
            {hits.length > 0 ? (
              <div className="idm-picker" aria-label="匹配的用户">
                {hits
                  .filter((u) => !memberIds.has(u.id))
                  .map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setPicker("");
                        setHits([]);
                        void replace([...memberIds, u.id], "添加");
                      }}
                    >
                      <span className="mono">{u.username}</span>
                      <span className="muted">
                        {" "}
                        {u.last_name} {u.first_name} · {u.email}
                      </span>
                    </button>
                  ))}
              </div>
            ) : picker.trim() && hits.length === 0 ? (
              <div className="hint">没有可添加的匹配用户。</div>
            ) : null}
          </div>
        </div>
      </div>

      {all === null ? (
        <div className="state-block" role="status">
          <span className="spinner" aria-hidden />
          加载成员…
        </div>
      ) : all.length === 0 ? (
        <div className="state-block empty">
          <div className="state-title">这个组还没有成员</div>
          <div className="state-hint">在上方搜索并添加。</div>
        </div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="table idm-table idm-table-members">
            <thead>
              <tr>
                <th>用户名</th>
                <th>姓名</th>
                <th>邮箱</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((m) => (
                <tr key={m.id}>
                  <td className="mono">{m.username}</td>
                  <td className="nowrap">
                    {m.last_name} {m.first_name}
                  </td>
                  <td>{m.email}</td>
                  <td>
                    <button
                      className="btn small danger"
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm(
                            `把 ${m.username} 移出用户组「${group.name}」？该用户会立即失去经这个组继承的全部授权，并需重新登录。`,
                          )
                        ) {
                          void replace(
                            [...memberIds].filter((id) => id !== m.id),
                            "移出",
                          );
                        }
                      }}
                    >
                      移出
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">
        只显示和管理本租户成员。其他租户的历史成员不在此列，也无法在本页移出。
      </p>
    </div>
  );
}

/** 改组名：服务端会同步迁移引用该组的授权规则 */
function RenameCard({
  group,
  onCancel,
  onRenamed,
  onError,
}: {
  group: IdentityGroup;
  onCancel: () => void;
  onRenamed: (result: {
    group: IdentityGroup;
    effect: IdentityEffect | null;
    acl_docs: number;
  }) => void;
  onError: (message: string) => void;
}) {
  const [name, setName] = useState(group.name);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    const res = await apiCall<
      {
        group: IdentityGroup;
        effect: IdentityEffect | null;
        acl_docs: number;
      } & ApiErrorBody
    >(`admin/identity/groups/${encodeURIComponent(group.id)}`, {
      method: "PATCH",
      body: jsonBody({ name: name.trim() }),
    });
    setBusy(false);
    if (res.ok) onRenamed(res.data);
    else onError(errText(res, "改名失败"));
  }

  return (
    <div className="idm-subcard">
      <h2 className="card-title">
        改组名
        <span className="hint">
          授权标识会从 {group.principal_id}{" "}
          变为新的标识，引用它的授权规则自动迁移
        </span>
      </h2>
      <div className="form-row">
        <div className="field">
          <label htmlFor="idm-rename">新组名</label>
          <input
            id="idm-rename"
            type="text"
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </div>
      <p className="hint">
        改组名后全体成员需要重新登录，新组名才体现在他们的权限里。
      </p>
      <div className="row-actions">
        <button
          className="btn"
          disabled={busy || !name.trim() || name.trim() === group.name}
          onClick={submit}
        >
          {busy ? "保存中…" : "保存"}
        </button>
        <button className="btn ghost" onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
    </div>
  );
}
