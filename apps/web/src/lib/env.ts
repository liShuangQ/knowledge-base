/** Web 运行环境（BFF 服务端）：容器内走 compose 内网地址，本机 dev 走 localhost */
export const API_BASE_URL = (
  process.env["API_BASE_URL"] ?? "http://localhost:8080"
).replace(/\/$/, "");

export const KEYCLOAK_TOKEN_URL =
  process.env["KEYCLOAK_TOKEN_URL"] ??
  "http://localhost:8081/realms/kb-local/protocol/openid-connect/token";

export const KEYCLOAK_AUTH_URL =
  process.env["KEYCLOAK_AUTH_URL"] ??
  "http://localhost:8081/realms/kb-local/protocol/openid-connect/auth";

export const KEYCLOAK_LOGOUT_URL =
  process.env["KEYCLOAK_LOGOUT_URL"] ??
  KEYCLOAK_TOKEN_URL.replace(/\/token$/, "/logout");

export const KEYCLOAK_CLIENT_ID = process.env["KEYCLOAK_CLIENT_ID"] ?? "kb-web";

export const WEB_PUBLIC_URL = (
  process.env["WEB_PUBLIC_URL"] ?? "http://localhost:3300"
).replace(/\/$/, "");

export const KEYCLOAK_REDIRECT_URI = `${WEB_PUBLIC_URL}/api/auth/callback`;

export const WEB_COOKIE_SECURE = process.env["WEB_COOKIE_SECURE"] === "1";

/** 会话 Cookie 签名密钥：fail closed——缺失或过短在首次使用时拒绝服务
 *  （H1 加固：默认值曾提交在仓库，读过仓库的人可伪造任意会话 Cookie；
 *  校验放惰性而非模块顶层，否则 next build 收集页面阶段即因 env 缺席而构建失败） */
let sessionSecretCache: string | null = null;
export function getSessionSecret(): string {
  if (sessionSecretCache) return sessionSecretCache;
  const secret = process.env["WEB_SESSION_SECRET"];
  if (!secret || secret.length < 16) {
    throw new Error(
      "WEB_SESSION_SECRET 未设置或长度不足 16：拒绝服务（本地开发先运行 make env 生成根目录 .env）",
    );
  }
  sessionSecretCache = secret;
  return sessionSecretCache;
}
