/**
 * 会话 Cookie（BFF）：token 只存服务端签名的 httpOnly Cookie，浏览器 JS 不可见。
 * 值 = base64url(payload) + "." + HMAC-SHA256，防篡改；不加密（本地开发；密钥注入后仍以
 * 签名完整性为先——token 本身由 Keycloak 签发，泄露面等价于持有 token）。
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { getSessionSecret } from "./env";
import type { MeInfo } from "./types";

export interface WebSession {
  access_token: string;
  refresh_token: string | null;
  /** access token 过期时间（epoch 秒；提前 30s 视为需刷新） */
  expires_at: number;
  /** 登录名（仅展示） */
  username: string;
  me: MeInfo | null;
}

const COOKIE_NAME = "kbweb_session";
/** Cookie 最长 8 小时；access token 到期由 BFF 静默刷新，刷新失败统一 401 引导登录 */
const MAX_AGE_SECONDS = 8 * 60 * 60;
/** H1 加固：TLS 部署置 WEB_COOKIE_SECURE=1 后 Cookie 仅经安全通道传输（本地 http 开发默认关） */
const COOKIE_SECURE = process.env["WEB_COOKIE_SECURE"] === "1";

function sign(data: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(data)
    .digest("base64url");
}

export function encodeSession(s: WebSession): string {
  const payload = Buffer.from(JSON.stringify(s)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function decodeSession(raw: string | undefined): WebSession | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  const expected = sign(payload);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as WebSession;
    return typeof s.access_token === "string" && s.access_token.length > 0
      ? s
      : null;
  } catch {
    return null;
  }
}

export async function getSession(): Promise<WebSession | null> {
  const jar = await cookies();
  return decodeSession(jar.get(COOKIE_NAME)?.value);
}

export async function writeSession(s: WebSession): Promise<void> {
  const jar = await cookies();
  jar.set(COOKIE_NAME, encodeSession(s), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
    secure: COOKIE_SECURE,
  });
}

export async function clearSession(): Promise<void> {
  const jar = await cookies();
  jar.set(COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
    secure: COOKIE_SECURE,
  });
}
