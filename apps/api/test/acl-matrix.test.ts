import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";

/**
 * make test-acl-matrix：ACL 策略矩阵（需要 make up：Keycloak + PostgreSQL）。
 * 通过真实 admin token 经管理 API 种子化数据，再以真实用户 token 走出口检查。
 * 覆盖：跨租户、deny 优先、组继承、多组、租户级规则、用户直达、未知资源 fail closed、
 * authz_generation 提升；H1 加固后另覆盖管理面租户收口负例（跨租户 ACL/资源/代际/
 * 配额/任务/outbox 一律 403）。
 */
describe.skipIf(!hasDatabase)("ACL 策略矩阵（集成）", () => {
  let app: FastifyInstance;
  let tokens: {
    admin: string;
    adminB: string;
    alice: string;
    bob: string;
    carol: string;
    erin: string;
  };

  async function access(token: string, docId: string): Promise<number> {
    const res = await app.inject({
      method: "GET",
      url: `/resources/${encodeURIComponent(docId)}/access`,
      headers: auth(token),
    });
    return res.statusCode;
  }

  beforeAll(async () => {
    app = await buildTestApp();
    // 租户先行：任何 principal 首次认证都会校验租户存在且启用。
    // H1 加固后管理端点限本租户——各租户管理员只 ensure 自己的租户
    // （租户行本身由迁移 009 预种，此处为幂等自检 + 各 admin 可用性自检）
    const bootstrapAdmin = await fetchToken("admin");
    const bootstrapAdminB = await fetchToken("admin-b");
    for (const [token, tenantId, name] of [
      [bootstrapAdmin, "tenant:a", "企业A（默认）"],
      [bootstrapAdminB, "tenant:b", "企业B（跨租户对照）"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/admin/tenants",
        headers: auth(token),
        payload: { tenant_id: tenantId, name },
      });
      expect(res.statusCode).toBe(200);
    }
    tokens = {
      admin: bootstrapAdmin,
      adminB: bootstrapAdminB,
      alice: await fetchToken("alice"),
      bob: await fetchToken("bob"),
      carol: await fetchToken("carol"),
      erin: await fetchToken("erin"),
    };
    // 种子资源与 ACL（幂等：整体替换）
    const seeds: Array<{
      tenant_id: string;
      doc_id: string;
      security_domain: string | null;
      entries: Array<{
        principal_type: "user" | "group" | "tenant";
        principal_id: string;
        effect: "allow" | "deny";
        security_domain?: string;
      }>;
    }> = [
      {
        tenant_id: "tenant:a",
        doc_id: "doc:fin-policy",
        security_domain: "finance",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
        ],
      },
      {
        tenant_id: "tenant:a",
        doc_id: "doc:user-direct",
        security_domain: "finance",
        entries: [
          {
            principal_type: "user",
            principal_id: "user:user-alice",
            effect: "allow",
          },
        ],
      },
      {
        tenant_id: "tenant:a",
        doc_id: "doc:deny-hr",
        security_domain: "finance",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
          { principal_type: "group", principal_id: "group:hr", effect: "deny" },
        ],
      },
      {
        tenant_id: "tenant:a",
        doc_id: "doc:tenant-wide",
        security_domain: null,
        entries: [
          {
            principal_type: "tenant",
            principal_id: "tenant:a",
            effect: "allow",
          },
          { principal_type: "group", principal_id: "group:hr", effect: "deny" },
        ],
      },
      {
        // 同名资源在两个租户各自授权：证明租户边界而非全局 doc_id 命名空间
        tenant_id: "tenant:a",
        doc_id: "doc:shared-fin",
        security_domain: "finance",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
        ],
      },
      {
        tenant_id: "tenant:b",
        doc_id: "doc:shared-fin",
        security_domain: "finance",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
        ],
      },
      {
        // 只存在于 tenant:a：tenant:b 同组用户不可见（跨租户隔离）
        tenant_id: "tenant:a",
        doc_id: "doc:a-only",
        security_domain: "finance",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
        ],
      },
    ];
    for (const seed of seeds) {
      // H1 加固后管理端点限本租户：tenant:b 的种子由 tenant:b 的管理员 admin-b 落
      const seeder =
        seed.tenant_id === "tenant:b" ? tokens.adminB : tokens.admin;
      const created = await app.inject({
        method: "POST",
        url: "/admin/resources",
        headers: auth(seeder),
        payload: {
          tenant_id: seed.tenant_id,
          doc_id: seed.doc_id,
          security_domain: seed.security_domain,
        },
      });
      expect(created.statusCode).toBe(200);
      const acl = await app.inject({
        method: "POST",
        url: "/admin/acl",
        headers: auth(seeder),
        payload: {
          tenant_id: seed.tenant_id,
          doc_id: seed.doc_id,
          entries: seed.entries,
        },
      });
      expect(acl.statusCode).toBe(200);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it("组继承：alice（finance）可读 finance 资源", async () => {
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(200);
  });

  it("bob（hr 组）不能读取 finance 资源（403）", async () => {
    expect(await access(tokens.bob, "doc:fin-policy")).toBe(403);
  });

  it("carol（finance+hr）作为组成员可读 finance 资源", async () => {
    expect(await access(tokens.carol, "doc:fin-policy")).toBe(200);
  });

  it("用户直达规则不向其他成员扩散", async () => {
    expect(await access(tokens.alice, "doc:user-direct")).toBe(200);
    expect(await access(tokens.carol, "doc:user-direct")).toBe(403);
  });

  it("deny 覆盖 allow：carol（finance allow + hr deny）被拒；alice 不受 hr deny 影响", async () => {
    expect(await access(tokens.carol, "doc:deny-hr")).toBe(403);
    expect(await access(tokens.alice, "doc:deny-hr")).toBe(200);
  });

  it("租户级 allow 仍被组级 deny 覆盖（bob 拒绝、alice 放行）", async () => {
    expect(await access(tokens.bob, "doc:tenant-wide")).toBe(403);
    expect(await access(tokens.alice, "doc:tenant-wide")).toBe(200);
  });

  it("跨租户：erin（tenant:b，同 finance 组）不能读取 tenant:a 独有资源", async () => {
    expect(await access(tokens.erin, "doc:a-only")).toBe(403);
  });

  it("同名资源按租户各自授权：erin 可读 tenant:b 的 doc:shared-fin", async () => {
    expect(await access(tokens.erin, "doc:shared-fin")).toBe(200);
    expect(await access(tokens.alice, "doc:shared-fin")).toBe(200);
  });

  it("未知资源对任何用户 fail closed（403，而非 404/500）", async () => {
    expect(await access(tokens.alice, "doc:never-created")).toBe(403);
    expect(await access(tokens.admin, "doc:never-created")).toBe(403);
  });

  it("非管理员不能写 ACL（不能自行提权）", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/acl",
      headers: auth(tokens.bob),
      payload: {
        tenant_id: "tenant:a",
        doc_id: "doc:fin-policy",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:hr",
            effect: "allow",
          },
        ],
      },
    });
    expect(res.statusCode).toBe(403);
    // 且未产生效果
    expect(await access(tokens.bob, "doc:fin-policy")).toBe(403);
  });

  // ---- H1 租户收口负例：kb-admin 角色只在本租户有效（此前 acl-matrix 无此覆盖） ----

  it("H1 租户收口：tenant:a 管理员不能替换/读取 tenant:b 的 ACL（403，且不产生效果）", async () => {
    const write = await app.inject({
      method: "POST",
      url: "/admin/acl",
      headers: auth(tokens.admin),
      payload: {
        tenant_id: "tenant:b",
        doc_id: "doc:shared-fin",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "deny",
          },
        ],
      },
    });
    expect(write.statusCode).toBe(403);
    const read = await app.inject({
      method: "GET",
      url: `/admin/resources/${encodeURIComponent("tenant:b")}/${encodeURIComponent("doc:shared-fin")}`,
      headers: auth(tokens.admin),
    });
    expect(read.statusCode).toBe(403);
    // 篡改未生效：tenant:b 用户对自有资源的授权不受 tenant:a 管理员影响
    expect(await access(tokens.erin, "doc:shared-fin")).toBe(200);
  });

  it("H1 租户收口：tenant:b 管理员不能动 tenant:a（对称性）", async () => {
    const write = await app.inject({
      method: "POST",
      url: "/admin/acl",
      headers: auth(tokens.adminB),
      payload: { tenant_id: "tenant:a", doc_id: "doc:fin-policy", entries: [] },
    });
    expect(write.statusCode).toBe(403);
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(200);
  });

  it("H1 租户收口：不能跨租户建资源/建租户/提升代际（403）", async () => {
    const resource = await app.inject({
      method: "POST",
      url: "/admin/resources",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:b", doc_id: "doc:evil-in-b" },
    });
    expect(resource.statusCode).toBe(403);
    const tenant = await app.inject({
      method: "POST",
      url: "/admin/tenants",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:c", name: "越权建租户" },
    });
    expect(tenant.statusCode).toBe(403);
    const bump = await app.inject({
      method: "POST",
      url: "/admin/authz/bump",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:b", group_id: "group:finance" },
    });
    expect(bump.statusCode).toBe(403);
  });

  it("H1 租户收口：任务队列/outbox 视图不含他租户条目，配额端点跨租户 403", async () => {
    const jobsA = await app.inject({
      method: "GET",
      url: "/admin/jobs?limit=500",
      headers: auth(tokens.admin),
    });
    expect(jobsA.statusCode).toBe(200);
    expect(
      jobsA
        .json()
        .items.every((j: { tenant_id: string }) => j.tenant_id !== "tenant:b"),
    ).toBe(true);
    const jobsB = await app.inject({
      method: "GET",
      url: "/admin/jobs?limit=500",
      headers: auth(tokens.adminB),
    });
    expect(jobsB.statusCode).toBe(200);
    expect(
      jobsB
        .json()
        .items.every((j: { tenant_id: string }) => j.tenant_id !== "tenant:a"),
    ).toBe(true);
    const outboxA = await app.inject({
      method: "GET",
      url: "/admin/outbox?limit=500",
      headers: auth(tokens.admin),
    });
    expect(outboxA.statusCode).toBe(200);
    expect(
      outboxA
        .json()
        .items.every((e: { tenant_id: string }) => e.tenant_id !== "tenant:b"),
    ).toBe(true);
    const quotaCross = await app.inject({
      method: "GET",
      url: `/admin/quotas/${encodeURIComponent("tenant:b")}`,
      headers: auth(tokens.admin),
    });
    expect(quotaCross.statusCode).toBe(403);
    const quotaCrossB = await app.inject({
      method: "GET",
      url: `/admin/quotas/${encodeURIComponent("tenant:a")}`,
      headers: auth(tokens.adminB),
    });
    expect(quotaCrossB.statusCode).toBe(403);
  });

  it("管理员可查看资源 ACL（审计视图）", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/admin/resources/${encodeURIComponent("tenant:a")}/${encodeURIComponent("doc:deny-hr")}`,
      headers: auth(tokens.admin),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.acl).toEqual([
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
        security_domain: null,
      },
      {
        principal_type: "group",
        principal_id: "group:hr",
        effect: "deny",
        security_domain: null,
      },
    ]);
  });

  // ---- 产品化 P0-1 管理面收口：授权矩阵批量读写与身份管理端点 ----
  // 身份管理的完整负例（列表/读取/改组/禁用/重置密码/成员）见 identity-admin.test.ts

  it("P0-1 管理面收口：ACL 矩阵批量读写按租户隔离", async () => {
    // tenant:a 独有的文档，对 tenant:b 管理员「不存在」——不泄露规则
    const crossRead = await app.inject({
      method: "POST",
      url: "/admin/acl/lookup",
      headers: auth(tokens.adminB),
      payload: { doc_ids: ["doc:a-only"] },
    });
    expect(crossRead.statusCode).toBe(200);
    expect(crossRead.json().items).toEqual([
      {
        doc_id: "doc:a-only",
        exists: false,
        space_id: null,
        own: [],
        inherited: [],
      },
    ]);
    // 跨租户批量写：资源不存在 → 400（全有或全无），且不产生效果
    const crossWrite = await app.inject({
      method: "POST",
      url: "/admin/acl/batch",
      headers: auth(tokens.adminB),
      payload: {
        changes: [
          {
            doc_id: "doc:a-only",
            entries: [
              {
                principal_type: "tenant",
                principal_id: "tenant:b",
                effect: "deny",
              },
            ],
          },
        ],
      },
    });
    expect(crossWrite.statusCode).toBe(400);
    expect(await access(tokens.alice, "doc:a-only")).toBe(200);

    // 本租户批量写：一次生效，可见面随之变化
    const own = await app.inject({
      method: "POST",
      url: "/admin/acl/batch",
      headers: auth(tokens.admin),
      payload: {
        changes: [
          {
            doc_id: "doc:fin-policy",
            entries: [
              {
                principal_type: "group",
                principal_id: "group:finance",
                effect: "allow",
              },
              {
                principal_type: "group",
                principal_id: "group:hr",
                effect: "allow",
              },
            ],
          },
        ],
      },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().applied).toBe(1);
    expect(await access(tokens.bob, "doc:fin-policy")).toBe(200);
    // 恢复种子状态，保持测试幂等
    const restore = await app.inject({
      method: "POST",
      url: "/admin/acl/batch",
      headers: auth(tokens.admin),
      payload: {
        changes: [
          {
            doc_id: "doc:fin-policy",
            entries: [
              {
                principal_type: "group",
                principal_id: "group:finance",
                effect: "allow",
              },
            ],
          },
        ],
      },
    });
    expect(restore.statusCode).toBe(200);
    expect(await access(tokens.bob, "doc:fin-policy")).toBe(403);
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(200);
  });

  it("P0-1 管理面收口：他租户的用户与组一律 404", async () => {
    for (const url of [
      "/admin/identity/users/user-alice",
      "/admin/identity/groups/group-finance",
      "/admin/identity/groups/group-finance/members",
    ]) {
      const cross = await app.inject({
        method: "GET",
        url,
        headers: auth(tokens.adminB),
      });
      expect(cross.statusCode, `admin-b → GET ${url}`).toBe(404);
    }
    const disable = await app.inject({
      method: "POST",
      url: "/admin/identity/users/user-alice/disable",
      headers: auth(tokens.adminB),
    });
    expect(disable.statusCode).toBe(404);
    // 未产生效果：alice 仍可用
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(200);
    // 本租户管理员读得到
    const own = await app.inject({
      method: "GET",
      url: "/admin/identity/users/user-alice",
      headers: auth(tokens.admin),
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().user).toMatchObject({
      id: "user-alice",
      principal_id: "user:user-alice",
      group_names: ["finance"],
    });
  });

  it("ACL 变更即刻生效（撤权即拒）：移除 finance allow 后 alice 立即不可读", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/acl",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:a", doc_id: "doc:fin-policy", entries: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(403);
    // 恢复种子状态，保持测试幂等
    const restore = await app.inject({
      method: "POST",
      url: "/admin/acl",
      headers: auth(tokens.admin),
      payload: {
        tenant_id: "tenant:a",
        doc_id: "doc:fin-policy",
        entries: [
          {
            principal_type: "group",
            principal_id: "group:finance",
            effect: "allow",
          },
        ],
      },
    });
    expect(restore.statusCode).toBe(200);
    expect(await access(tokens.alice, "doc:fin-policy")).toBe(200);
  });

  it("authz_generation：按组提升后，组内 principal 的代际立即增加", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(tokens.alice),
    });
    const genBefore = before.json().authz_generation as number;
    const bump = await app.inject({
      method: "POST",
      url: "/admin/authz/bump",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:a", group_id: "group:finance" },
    });
    expect(bump.statusCode).toBe(200);
    expect(bump.json().bumped).toBeGreaterThanOrEqual(1);
    const after = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(tokens.alice),
    });
    expect(after.json().authz_generation).toBeGreaterThan(genBefore);
  });

  it("authz_generation：按 principal 列表提升同样生效", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(tokens.bob),
    });
    const genBefore = before.json().authz_generation as number;
    const bump = await app.inject({
      method: "POST",
      url: "/admin/authz/bump",
      headers: auth(tokens.admin),
      payload: { tenant_id: "tenant:a", principal_ids: ["user:user-bob"] },
    });
    expect(bump.statusCode).toBe(200);
    expect(bump.json().bumped).toBe(1);
    const after = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(tokens.bob),
    });
    expect(after.json().authz_generation).toBe(genBefore + 1);
  });
});
