import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auth,
  buildTestApp,
  decodeTokenPayload,
  fetchToken,
  hasDatabase,
} from "./helpers.js";

/**
 * make test-security：认证与主体边界（需要 make up：Keycloak + PostgreSQL）。
 * 最低要求（实施计划 Step 2）：无 token 401；伪造 tenant/user 头无效；
 * token 验证由服务端 JWKS/签发者/受众完成。
 */
describe.skipIf(!hasDatabase)("安全：认证与 PrincipalContext（集成）", () => {
  let app: FastifyInstance;
  let aliceToken: string;

  beforeAll(async () => {
    app = await buildTestApp();
    aliceToken = await fetchToken("alice");
  });

  afterAll(async () => {
    await app.close();
  });

  it("无 token 访问受保护路由返回 401 unauthorized", async () => {
    const res = await app.inject({ method: "GET", url: "/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthorized");
  });

  it("格式错误的 Authorization 头返回 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/me",
      headers: { authorization: "Bearer not-a-jwt" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("alg=none 伪造 token 被拒绝（401）", async () => {
    const head = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: "user-admin",
        kb_tenant: "tenant:a",
        kb_roles: ["kb-admin"],
        iss: "http://localhost:8081/realms/kb-local",
        aud: "kb-api",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url");
    const forged = `${head}.${payload}.`;
    const res = await app.inject({
      method: "GET",
      url: "/me",
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("访问检查端点同样要求 token（401）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/resources/doc:any/access",
    });
    expect(res.statusCode).toBe(401);
  });

  it("kb-test 签发的 token 声明满足主体上下文契约（iss/aud/groups/kb_tenant）", () => {
    const claims = decodeTokenPayload(aliceToken);
    expect(claims["iss"]).toBe(
      `${process.env["KEYCLOAK_URL"] ?? "http://localhost:8081"}/realms/${process.env["KEYCLOAK_REALM"] ?? "kb-local"}`,
    );
    expect(claims["aud"]).toContain("kb-api");
    expect(claims["groups"]).toContain("/finance");
    expect(claims["kb_tenant"]).toBe("tenant:a");
  });

  it("有效 token：/me 返回服务端解析的 PrincipalContext", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(aliceToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tenant_id).toBe("tenant:a");
    expect(body.principal_id).toBe("user:user-alice");
    expect(body.group_ids).toEqual(["group:finance"]);
    expect(body.roles).toEqual([]);
    expect(body.authz_generation).toBeGreaterThanOrEqual(1);
  });

  it("伪造 x-user-id / x-tenant-id / x-group-ids 头完全无效（授权只认已验证 token）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/me",
      headers: {
        ...auth(aliceToken),
        "x-user-id": "user:user-bob",
        "x-tenant-id": "tenant:b",
        "x-group-ids": "group:hr",
        "x-principal": JSON.stringify({
          user_id: "user:user-admin",
          tenant_id: "tenant:b",
        }),
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.principal_id).toBe("user:user-alice");
    expect(body.tenant_id).toBe("tenant:a");
    expect(body.group_ids).toEqual(["group:finance"]);
  });

  it("非管理员调用管理 API 返回 403 forbidden", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/tenants",
      headers: auth(aliceToken),
      payload: { tenant_id: "tenant:evil", name: "提权尝试" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("forbidden");
  });

  it("密码错误时 Keycloak 拒绝发 token（密码模式真实校验）", async () => {
    await expect(
      fetch(
        "http://localhost:8081/realms/kb-local/protocol/openid-connect/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "password",
            client_id: "kb-test",
            username: "alice",
            password: "wrong-password",
          }),
        },
      ).then((r) => {
        expect(r.status).toBe(401);
        return r.json();
      }),
    ).resolves.toBeTruthy();
  });

  it("admin 角色可调用管理 API（kb-admin 生效；仅限本租户）", async () => {
    const adminToken = await fetchToken("admin");
    const me = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(adminToken),
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().roles).toContain("kb-admin");
    // H1 加固：管理端点收口为本租户——admin 的租户是 tenant:a，
    // 幂等 ensureTenant 本租户仍 200；跨租户写入由 acl-matrix 负例覆盖
    const res = await app.inject({
      method: "POST",
      url: "/admin/tenants",
      headers: auth(adminToken),
      payload: { tenant_id: "tenant:a", name: "企业A（默认）" },
    });
    expect(res.statusCode).toBe(200);
    const cross = await app.inject({
      method: "POST",
      url: "/admin/tenants",
      headers: auth(adminToken),
      payload: { tenant_id: "tenant:sec-check", name: "跨租户建租户尝试" },
    });
    expect(cross.statusCode).toBe(403);
  });

  // ADR-0009：平台级角色边界——全局副作用的操作只对 kb-platform 放行
  it("仅 kb-admin（无 kb-platform）触发全局操作被拒 403（admin-b 负例）", async () => {
    const adminBToken = await fetchToken("admin-b");
    // 索引重建：全局代际翻转，租户级管理员不得触发
    const rebuild = await app.inject({
      method: "POST",
      url: "/admin/index/rebuild",
      headers: auth(adminBToken),
      payload: {},
    });
    expect(rebuild.statusCode).toBe(403);
    expect(rebuild.json().error.code).toBe("forbidden");
    // 全局观测面：同样收紧（trace 与指标是全进程数据）
    const snap = await app.inject({
      method: "GET",
      url: "/admin/telemetry/snapshot",
      headers: auth(adminBToken),
    });
    expect(snap.statusCode).toBe(403);
  });

  it("kb-platform 角色通过平台守卫（admin 本地兼任，telemetry 快照只读）", async () => {
    const adminToken = await fetchToken("admin");
    const snap = await app.inject({
      method: "GET",
      url: "/admin/telemetry/snapshot",
      headers: auth(adminToken),
    });
    expect(snap.statusCode).toBe(200);
    // /admin/index/rebuild 对 kb-platform 放行（不真入队：断言 403→202 的语义
    // 由依赖注入覆盖；此处仅验守卫层——入队需要 indexDeps 就绪，未传 force 时
    // 幂等键含时间戳会产生真实 job。用 telemetry 守卫代表平台守卫通过即可，
    // rebuild 的 403/202 负例由上方 admin-b 用例与 requirePlatform 单元行为保证）。
  });
});
