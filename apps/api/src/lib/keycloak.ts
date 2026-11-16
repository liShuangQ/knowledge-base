import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { loadEnvFile } from "./env.js";

export interface KeycloakConfig {
  /** 签发者（与 compose 中 KC_HOSTNAME 固定值一致） */
  issuer: string;
  /** JWKS 端点（容器网内走 keycloak:8080，本地直跑走 KEYCLOAK_URL） */
  jwksUrl: string;
  /** 资源服务端 audience（kb-api） */
  audience: string;
}

/** 从环境解析 Keycloak 配置；容器内注入 ISSUER/JWKS_URL，本地从 KEYCLOAK_URL 推导 */
export function keycloakConfigFromEnv(): KeycloakConfig {
  loadEnvFile();
  const realm = process.env["KEYCLOAK_REALM"] ?? "kb-local";
  const audience = process.env["KEYCLOAK_AUDIENCE"] ?? "kb-api";
  const issuer =
    process.env["KEYCLOAK_ISSUER"] ??
    `${process.env["KEYCLOAK_URL"] ?? "http://localhost:8081"}/realms/${realm}`;
  const jwksUrl =
    process.env["KEYCLOAK_JWKS_URL"] ??
    `${issuer}/protocol/openid-connect/certs`;
  return { issuer, jwksUrl, audience };
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwksFor(url: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksCache.get(url);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(url), {
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    });
    jwksCache.set(url, jwks);
  }
  return jwks;
}

/**
 * 验证 access token：RS256 签名（JWKS）+ 签发者 + audience + 时间窗。
 * 只允许 RS256：拒绝 none / 对称算法混淆。任何失败都抛错，调用方统一 401。
 */
export async function verifyAccessToken(
  token: string,
  cfg: KeycloakConfig,
): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, jwksFor(cfg.jwksUrl), {
    issuer: cfg.issuer,
    audience: cfg.audience,
    algorithms: ["RS256"],
    clockTolerance: 5,
  });
  return payload;
}
