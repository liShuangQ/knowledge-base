/** Web 运行环境（BFF 服务端）：容器内走 compose 内网地址，本机 dev 走 localhost */
export const API_BASE_URL = (
  process.env["API_BASE_URL"] ?? "http://localhost:8080"
).replace(/\/$/, "");

export const KEYCLOAK_TOKEN_URL =
  process.env["KEYCLOAK_TOKEN_URL"] ??
  "http://localhost:8081/realms/kb-local/protocol/openid-connect/token";

export const KEYCLOAK_CLIENT_ID =
  process.env["KEYCLOAK_CLIENT_ID"] ?? "kb-test";

/** 会话 Cookie 签名密钥（本地缺省值仅供开发；生产必须注入强随机值） */
export const SESSION_SECRET =
  process.env["WEB_SESSION_SECRET"] ?? "kb-local-dev-web-session-secret";
