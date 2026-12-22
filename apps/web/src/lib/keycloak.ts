/** Keycloak token 端点封装（BFF 服务端调用；浏览器不接触 client secret/流程细节） */
import {
  KEYCLOAK_CLIENT_ID,
  KEYCLOAK_LOGOUT_URL,
  KEYCLOAK_REDIRECT_URI,
  KEYCLOAK_TOKEN_URL,
} from "./env";

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
}

/** token 端点明确返回了错误状态（如会话已注销时的 400 invalid_grant）。
 *  与网络不可达/超时抛出的普通 Error 区分开：只有前者意味着「登录态确实没了」 */
export class TokenEndpointError extends Error {
  constructor(public readonly status: number) {
    super(`Keycloak token 端点返回 HTTP ${status}`);
    this.name = "TokenEndpointError";
  }
}

async function tokenRequest(form: Record<string, string>): Promise<TokenSet> {
  const res = await fetch(KEYCLOAK_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new TokenEndpointError(res.status);
  }
  const json = (await res.json()) as TokenSet;
  if (typeof json.access_token !== "string" || !json.access_token) {
    throw new Error("token 响应缺少 access_token");
  }
  return json;
}

export function authorizationCodeGrant(
  code: string,
  codeVerifier: string,
): Promise<TokenSet> {
  return tokenRequest({
    grant_type: "authorization_code",
    client_id: KEYCLOAK_CLIENT_ID,
    code,
    redirect_uri: KEYCLOAK_REDIRECT_URI,
    code_verifier: codeVerifier,
  });
}

export function refreshGrant(refreshToken: string): Promise<TokenSet> {
  return tokenRequest({
    grant_type: "refresh_token",
    client_id: KEYCLOAK_CLIENT_ID,
    refresh_token: refreshToken,
  });
}

/** 结束 Keycloak SSO 会话（logout endpoint 接受 refresh_token + public client_id） */
export async function logoutGrant(refreshToken: string): Promise<boolean> {
  try {
    const res = await fetch(KEYCLOAK_LOGOUT_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: KEYCLOAK_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 登出时尽力吊销 refresh token（失败不阻断登出） */
export async function revokeRefreshToken(refreshToken: string): Promise<void> {
  const revokeUrl = KEYCLOAK_LOGOUT_URL.replace(/\/logout$/, "/revoke");
  await fetch(revokeUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: KEYCLOAK_CLIENT_ID,
      token: refreshToken,
      token_type_hint: "refresh_token",
    }),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => undefined);
}
