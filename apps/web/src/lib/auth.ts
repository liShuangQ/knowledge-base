/**
 * 会话编排：登录态读取、token 静默刷新、/me 上下文缓存。
 *
 * Next 15 的硬约束：**Cookie 只能在 Route Handler / Server Action 里写**，服务端组件
 * 渲染期间写会直接抛错。所以这里的函数分两类：
 * - 页面（server component）只用只读的 peekSession / requireSession；
 *   登录凭证失效时重定向到 /api/auth/renew，由那个 Route Handler 去续期或清登录态。
 * - Route Handler 用 renewSession / ensureSession / tryRefresh / verifyFreshToken（可以写 Cookie）。
 *
 * 「登录态有效」的判据是 API 仍然接受这个 access token，而不是 Cookie 里记的到期时间：
 * 产品化 P0-1（ADR-0006）起，控制台改组/禁用/重置密码会让 token 在到期之前失效
 * （身份变更栅栏），Keycloak 重导 realm 也会让已签发的 token 失效。只看到期时间的话，
 * 这些用户刷新页面会停在「会话已过期」而侧边栏还挂着旧的登录身份。
 */
import { createHash } from "node:crypto";
import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { apiJson, ApiError } from "./api";
import { refreshGrant, TokenEndpointError } from "./keycloak";
import {
  clearSession,
  getSession,
  writeSession,
  type WebSession,
} from "./session";
import type { MeInfo } from "./types";

export type TokenProbe =
  { ok: true; me: MeInfo } | { ok: false; reason: "rejected" | "forbidden" };

/** 用 access token 调 /me：接受 → 带回权限上下文；401 → rejected；403 → 租户不可用 */
export async function probeToken(token: string): Promise<TokenProbe> {
  try {
    return { ok: true, me: await apiJson<MeInfo>("/me", { token }) };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.status === 401) return { ok: false, reason: "rejected" };
    if (err.status === 403) return { ok: false, reason: "forbidden" };
    throw err;
  }
}

/** token 的探测：并发合并；只缓存「被拒」的结论。
 *
 * 每次页面渲染都要确认「API 仍接受这个 token」，而一次渲染不止一次：
 * Next 对每个被预取的链接会先回外壳、再在后台渲染一遍布局，链接密集的页面一次会预取
 * 十几个路由（且不带任何可辨识的预取信号——实测）。不合并的话，每次导航都会凭空多出
 * 十几次 /me。
 *
 * 不对称是刻意的：token 不可变，「被拒」之后不会再变有效，所以拒绝结论可以在短窗口内
 * 复用；而「有效」的结论随时可能因为一次撤权而作废，复用它会让被撤权的人晚几秒才被
 * 送去续期。所以有效结果只在探测进行中被共享，探测一结束就作废。
 */
const REJECTED_TTL_MS = 30_000;
const tokenProbes = new Map<
  string,
  { at: number; promise: Promise<TokenProbe> }
>();

function probeTokenShared(token: string): Promise<TokenProbe> {
  const key = createHash("sha256").update(token).digest("hex").slice(0, 32);
  const now = Date.now();
  const hit = tokenProbes.get(key);
  if (hit && now - hit.at < REJECTED_TTL_MS) return hit.promise;
  const entry = { at: now, promise: probeToken(token) };
  tokenProbes.set(key, entry);
  const drop = () => {
    if (tokenProbes.get(key) === entry) tokenProbes.delete(key);
  };
  // 结论是「有效」：立刻作废，下一次渲染重新探测。出错（API 不可达等）同样不缓存
  entry.promise.then((probe) => {
    if (probe.ok) drop();
  }, drop);
  return entry.promise;
}

/** 等到下一秒开始（多留 50ms 余量）。
 *  身份变更栅栏按秒取整（见 apps/api identityService.applyIdentityChange）：
 *  变更所在的那一秒内签发的 token 也会被拒。刚被改组的人此刻刷新或登录会正好落在
 *  这一秒里——等到下一秒再换一张 token 就正常了。 */
function nextSecond(): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(resolve, 1000 - (Date.now() % 1000) + 50),
  );
}

/** /me 每次都带新的 request_id：比较权限上下文时剔除它 */
function sameMe(a: MeInfo | null, b: MeInfo): boolean {
  if (!a) return false;
  const strip = (me: MeInfo) =>
    JSON.stringify({
      ...(me as MeInfo & { request_id?: string }),
      request_id: undefined,
    });
  return strip(a) === strip(b);
}

type RenewOutcome =
  | { ok: true; session: WebSession }
  | { ok: false; reason: "none" | "rejected" | "unreachable" };

/**
 * 确认登录态，必要时续期或清登录态。**只能在 Route Handler 里调用**（会写 Cookie）。
 * - rejected：token 端点明确拒绝（会话已注销）或租户不可用——已清 Cookie
 * - unreachable：IdP 连不上或超时——保留原登录态，不因为抖动把人踢出去
 */
export async function renewSession(): Promise<RenewOutcome> {
  const session = await getSession();
  if (!session) return { ok: false, reason: "none" };
  const probe = await probeToken(session.access_token);
  if (probe.ok) {
    if (sameMe(session.me, probe.me)) return { ok: true, session };
    const next = { ...session, me: probe.me };
    await writeSession(next);
    return { ok: true, session: next };
  }

  let current = session;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current.refresh_token) {
      await clearSession();
      return { ok: false, reason: "rejected" };
    }
    let refreshed: WebSession;
    let accepted: boolean;
    try {
      const t = await refreshGrant(current.refresh_token);
      // 续期后的声明可能已变（组关系随身份变更而不同）：/me 以新 token 为准
      const again = await probeToken(t.access_token);
      if (!again.ok && again.reason === "forbidden") {
        await clearSession();
        return { ok: false, reason: "rejected" };
      }
      accepted = again.ok;
      refreshed = {
        ...current,
        access_token: t.access_token,
        refresh_token: t.refresh_token ?? current.refresh_token,
        expires_at: Math.floor(Date.now() / 1000) + t.expires_in - 30,
        me: again.ok ? again.me : current.me,
      };
      await writeSession(refreshed);
    } catch (err) {
      // 4xx = 会话确实没了；5xx/网络错误 = IdP 自身不可用，不动登录态
      if (err instanceof TokenEndpointError && err.status < 500) {
        await clearSession();
        return { ok: false, reason: "rejected" };
      }
      return { ok: false, reason: "unreachable" };
    }
    if (accepted) return { ok: true, session: refreshed };
    // 续期成功但新 token 仍被拒：落在了栅栏的那一秒里——等到下一秒再续一次
    current = refreshed;
    await nextSecond();
  }
  await clearSession();
  return { ok: false, reason: "rejected" };
}

/** 同上，但把失败折叠成 null（调用方决定 401 引导） */
export const ensureSession = cache(async (): Promise<WebSession | null> => {
  const outcome = await renewSession();
  return outcome.ok ? outcome.session : null;
});

/** 用 refresh token 静默续期；失败返回 null（代理路由用） */
export async function tryRefresh(
  session: WebSession,
): Promise<WebSession | null> {
  if (!session.refresh_token) return null;
  try {
    const t = await refreshGrant(session.refresh_token);
    const probe = session.me ? null : await probeToken(t.access_token);
    const next: WebSession = {
      ...session,
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? session.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + t.expires_in - 30,
      me: probe?.ok ? probe.me : session.me,
    };
    await writeSession(next);
    return next;
  } catch {
    return null;
  }
}

/**
 * 登录刚拿到 token、但 API 不接受时再试一次（跨过栅栏的那一秒）。
 * 成功返回可用的 token 与 /me；确实不被接受返回 null。只能在 Route Handler 里调用。
 */
export async function verifyFreshToken(
  accessToken: string,
  refreshToken: string | null,
): Promise<{
  me: MeInfo;
  access_token: string;
  refresh_token: string | null;
} | null> {
  const probe = await probeToken(accessToken);
  if (probe.ok) {
    return {
      me: probe.me,
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }
  // 租户不可用：换多少张 token 都一样，不白等
  if (!refreshToken || probe.reason === "forbidden") return null;
  await nextSecond();
  try {
    const t = await refreshGrant(refreshToken);
    const again = await probeToken(t.access_token);
    if (!again.ok) return null;
    return {
      me: again.me,
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? refreshToken,
    };
  } catch {
    return null;
  }
}

export interface SessionCheck {
  session: WebSession;
  /** false = API 不再接受这个 access token（到期、被提前作废、租户不可用） */
  valid: boolean;
}

/** 只读地确认登录态（不写 Cookie）。同一次渲染内复用结果（布局与页面都会调用） */
export const peekSession = cache(async (): Promise<SessionCheck | null> => {
  const session = await getSession();
  if (!session) return null;
  const probe = await probeTokenShared(session.access_token);
  return {
    session: probe.ok ? { ...session, me: probe.me } : session,
    valid: probe.ok,
  };
});

/** 续期入口的地址：续期或登出后回到当前页面。只允许站内路径，防开放重定向 */
async function renewUrl(): Promise<string> {
  const path = (await headers()).get("x-pathname") ?? "/";
  const safe = path.startsWith("/") && !path.startsWith("//") ? path : "/";
  return `/api/auth/renew?next=${encodeURIComponent(safe)}`;
}

/** 页面（server component）取会话：未登录 → 登录页；凭证已失效 → 续期入口 */
export async function requireSession(): Promise<WebSession> {
  const check = await peekSession();
  if (!check) redirect("/login");
  if (!check.valid) redirect(await renewUrl());
  return check.session;
}

export async function destroySession(session: WebSession): Promise<void> {
  if (session.refresh_token) {
    const { logoutGrant, revokeRefreshToken } = await import("./keycloak");
    const ended = await logoutGrant(session.refresh_token);
    if (!ended) await revokeRefreshToken(session.refresh_token);
  }
  await clearSession();
}
