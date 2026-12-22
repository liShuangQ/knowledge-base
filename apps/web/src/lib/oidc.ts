/**
 * OIDC 授权码 + PKCE 流程：state / code_verifier 只存短期签名 Cookie，
 * 回调时校验 state、用 verifier 换 token；不把密码交给 Web 服务端。
 */
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  getSessionSecret,
  KEYCLOAK_AUTH_URL,
  KEYCLOAK_CLIENT_ID,
  KEYCLOAK_REDIRECT_URI,
  WEB_COOKIE_SECURE,
} from "./env";

export const OIDC_FLOW_COOKIE = "kbweb_oidc_flow";
export const OIDC_FLOW_MAX_AGE_SECONDS = 300;

export interface OidcFlowState {
  state: string;
  verifier: string;
  next: string;
  expiresAt: number;
}

function flowSignature(payload: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
}

export function encodeFlow(flow: OidcFlowState): string {
  const payload = Buffer.from(JSON.stringify(flow)).toString("base64url");
  return `${payload}.${flowSignature(payload)}`;
}

export function decodeFlow(raw: string | undefined): OidcFlowState | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  const expected = flowSignature(payload);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const value = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Partial<OidcFlowState>;
    if (
      typeof value.state !== "string" ||
      typeof value.verifier !== "string" ||
      typeof value.next !== "string" ||
      typeof value.expiresAt !== "number"
    ) {
      return null;
    }
    return value as OidcFlowState;
  } catch {
    return null;
  }
}

export function flowCookieOptions(maxAge = OIDC_FLOW_MAX_AGE_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/api/auth",
    maxAge,
    secure: WEB_COOKIE_SECURE,
  };
}

export function safeNext(raw: string | null | undefined): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

export function beginOidcLogin(rawNext: string | null): {
  authorizeUrl: string;
  cookieValue: string;
} {
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const flow: OidcFlowState = {
    state,
    verifier,
    next: safeNext(rawNext),
    expiresAt: Date.now() + OIDC_FLOW_MAX_AGE_SECONDS * 1000,
  };
  const url = new URL(KEYCLOAK_AUTH_URL);
  url.searchParams.set("client_id", KEYCLOAK_CLIENT_ID);
  url.searchParams.set("redirect_uri", KEYCLOAK_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid profile email");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizeUrl: url.toString(), cookieValue: encodeFlow(flow) };
}

export function stateMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 仅用于展示的用户名：真正的授权判定始终由 API 校验 access token 后执行。 */
export function preferredUsername(idToken: string | undefined): string | null {
  if (!idToken) return null;
  const payload = idToken.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { preferred_username?: unknown };
    return typeof claims.preferred_username === "string" &&
      claims.preferred_username
      ? claims.preferred_username
      : null;
  } catch {
    return null;
  }
}
