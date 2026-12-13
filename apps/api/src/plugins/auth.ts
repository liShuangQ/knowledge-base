import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { JWTPayload } from "jose";
import {
  buildPrincipalFromClaims,
  IdentityFenceError,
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
      req.principal = await deps.store.resolvePrincipal(base, {
        token_issued_at:
          typeof claims.iat === "number" ? claims.iat : undefined,
      });
    } catch (err) {
      if (err instanceof TenantUnavailableError) {
        throw new AuthError(403, "forbidden", "主体所属租户不可用");
      }
      if (err instanceof IdentityFenceError) {
        // 产品化 P0-1（ADR-0006 §4）：控制台做了身份变更（改组/禁用/重置密码）后，
        // 之前签发的 token 一律失效，须重新登录。对外与其它 token 失效同款 401
        // （不泄露栅栏的存在）；只记 id 供排查
        req.log.info(
          { tenant_id: base.tenant_id, principal_id: base.principal_id },
          "access token rejected by identity fence",
        );
        throw new AuthError(401, "unauthorized", "access token 无效");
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

/** 平台级守卫（ADR-0009）：全局副作用的操作（索引重建、全局观测面、租户开通）
 *  要求 kb-platform——kb-admin 是租户级角色，不得触碰其它租户的代际与费用。
 *  kb-platform 蕴含 kb-admin，但仅 kb-admin 的主体在此被拒。 */
export function requirePlatform() {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.principal?.roles.includes("kb-platform")) {
      throw new AuthError(
        403,
        "forbidden",
        "需要 kb-platform 角色（平台操作）",
      );
    }
  };
}

/** 管理端点租户边界（H1 加固）：kb-admin 只能管理本租户。
 *  此前仅 requireAdmin 查角色，body/params 里的 tenant_id 未校验归属，
 *  任意租户的 kb-admin 可读写他租户 ACL/配额/任务/outbox——统一在此收口。 */
export function assertOwnTenant(req: FastifyRequest, tenantId: string): void {
  if (tenantId !== req.principal?.tenant_id) {
    throw new AuthError(403, "forbidden", "管理操作限本租户");
  }
}

/** 在 app 上挂载 authenticate / requireAdmin / requirePlatform 装饰器 */
export async function registerAuth(
  app: FastifyInstance,
  deps: AuthDependencies,
): Promise<void> {
  app.decorate("authenticate", authenticate(deps));
  app.decorate("requireAdmin", requireAdmin());
  app.decorate("requirePlatform", requirePlatform());
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: ReturnType<typeof authenticate>;
    requireAdmin: ReturnType<typeof requireAdmin>;
    requirePlatform: ReturnType<typeof requirePlatform>;
  }
}
