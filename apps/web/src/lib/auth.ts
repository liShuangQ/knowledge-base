/**
 * 会话编排：登录态读取、token 静默刷新、/me 上下文缓存。
 * - server component 用 requireSession（未登录直接 redirect /login）
 * - route handler 用 getSession/tryRefresh（写 Cookie 只允许在 route handler）
 */
import { redirect } from "next/navigation";
import { apiJson, ApiError } from "./api";
import { refreshGrant } from "./keycloak";
import {
  clearSession,
  getSession,
  writeSession,
  type WebSession,
} from "./session";
import type { MeInfo } from "./types";

export async function fetchMe(token: string): Promise<MeInfo | null> {
  try {
    return await apiJson<MeInfo>("/me", { token });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

/** access token 临期时用 refresh token 静默续期；失败返回 null（由调用方决定 401 引导） */
export async function tryRefresh(
  session: WebSession,
): Promise<WebSession | null> {
  if (!session.refresh_token) return null;
  try {
    const t = await refreshGrant(session.refresh_token);
    const me = session.me ?? (await fetchMe(t.access_token));
    const next: WebSession = {
      ...session,
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? session.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + t.expires_in - 30,
      me,
    };
    await writeSession(next);
    return next;
  } catch {
    return null;
  }
}

/** 读会话并按需刷新；刷新失败保留原会话（后续 API 401 时统一引导） */
export async function ensureSession(): Promise<WebSession | null> {
  const session = await getSession();
  if (!session) return null;
  const now = Math.floor(Date.now() / 1000);
  if (session.expires_at - 30 <= now) {
    const refreshed = await tryRefresh(session);
    return refreshed ?? session;
  }
  if (!session.me) {
    const me = await fetchMe(session.access_token);
    if (me) {
      const next = { ...session, me };
      await writeSession(next);
      return next;
    }
  }
  return session;
}

export async function requireSession(): Promise<WebSession> {
  const session = await ensureSession();
  if (!session) redirect("/login");
  return session;
}

export async function destroySession(session: WebSession): Promise<void> {
  if (session.refresh_token) {
    const { revokeRefreshToken } = await import("./keycloak");
    await revokeRefreshToken(session.refresh_token);
  }
  await clearSession();
}
