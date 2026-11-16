import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { JWTPayload } from "jose";
import {
  buildPrincipalFromClaims,
  PrincipalBuildError,
  TenantUnavailableError,
  type PgPolicyStore,
  type PrincipalContext,
} from "@kb/policy";
import { verifyAccessToken, type KeycloakConfig } from "../lib/keycloak.js";

declare module "fastify" {
  interface FastifyRequest {
    /** 由已验证 JWT 构造的服务端主体上下文（认证通过后一定存在） */
    principal?: PrincipalContext;
  }
}

export class AuthError extends Error {
  constructor(
    public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 413,
    public readonly code:
      | "invalid_request"
      | "unauthorized"
      | "forbidden"
      | "not_found"
      | "conflict",
    message: string,
  ) {
    super(message);
  }
}

export interface AuthDependencies {
  store: PgPolicyStore;
  keycloak: KeycloakConfig;
}

/** 认证：Bearer token → JWKS/签发者/受众校验 → PrincipalContext（租户、代际服务端解析） */
export function authenticate(deps: AuthDependencies) {
  return async (req: FastifyRequest): Promise<void> => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      throw new AuthError(401, "unauthorized", "缺少 Bearer access token");
    }
    const token = header.slice("Bearer ".length).trim();
    if (token.length === 0) {
      throw new AuthError(401, "unauthorized", "缺少 Bearer access token");
    }
    let claims: JWTPayload;
    try {
      claims = await verifyAccessToken(token, deps.keycloak);
    } catch {
      // 不区分失败细节（签名/过期/受众），避免向外部探测泄露信息
      throw new AuthError(401, "unauthorized", "access token 无效");
    }
    let base: Omit<PrincipalContext, "authz_generation">;
    try {
      base = buildPrincipalFromClaims(claims);
    } catch (err) {
      if (err instanceof PrincipalBuildError) {
        throw new AuthError(
          401,
          "unauthorized",
          "token 声明不满足主体上下文要求",
        );
      }
      throw err;
    }
    try {
      req.principal = await deps.store.resolvePrincipal(base);
    } catch (err) {
      if (err instanceof TenantUnavailableError) {
        throw new AuthError(403, "forbidden", "主体所属租户不可用");
      }
      throw err;
    }
  };
}

/** 授权（粗粒度 RBAC 入口）：要求 kb-admin 角色；其余细粒度由 PDP 决定 */
export function requireAdmin() {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.principal?.roles.includes("kb-admin")) {
      throw new AuthError(403, "forbidden", "需要 kb-admin 角色");
    }
  };
}

/** 在 app 上挂载 authenticate / requireAdmin 装饰器 */
export async function registerAuth(
  app: FastifyInstance,
  deps: AuthDependencies,
): Promise<void> {
  app.decorate("authenticate", authenticate(deps));
  app.decorate("requireAdmin", requireAdmin());
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: ReturnType<typeof authenticate>;
    requireAdmin: ReturnType<typeof requireAdmin>;
  }
}
