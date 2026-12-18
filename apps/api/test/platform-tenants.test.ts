/**
 * P1-13：租户管理控制台专项测试。
 * 覆盖：平台列表（kb-platform 403 边界）、排序（业务租户在前）、
 * 禁用→租户用户即刻 403→启用恢复、审计留痕。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestApp, fetchToken, auth } from "./helpers.js";
import { getPool } from "../src/lib/db.js";

let app: FastifyInstance;
const pool = getPool();
let platformToken: string;
let aliceToken: string;
let adminBToken: string;

beforeAll(async () => {
  app = await buildTestApp();
  platformToken = await fetchToken("admin"); // kb-platform
  aliceToken = await fetchToken("alice"); // 普通用户
  adminBToken = await fetchToken("admin-b"); // tenant:b 管理员（非 platform）
});

afterAll(async () => {
  await app.close().catch(() => undefined);
});

describe("P1-13 租户管理控制台", () => {
  it("平台列表：kb-platform 可见，普通用户与租户级 kb-admin 均 403", async () => {
    const ok = await app.inject({
      method: "GET",
      url: "/admin/platform/tenants",
      headers: auth(platformToken),
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(Array.isArray(body.items)).toBe(true);
    expect(
      body.items.some((t: { tenant_id: string }) => t.tenant_id === "tenant:a"),
    ).toBe(true);

    const alice = await app.inject({
      method: "GET",
      url: "/admin/platform/tenants",
      headers: auth(aliceToken),
    });
    expect(alice.statusCode).toBe(403);

    // admin-b 是租户级 kb-admin（非 platform）——同样 403（ADR-0009 口径）
    const adminB = await app.inject({
      method: "GET",
      url: "/admin/platform/tenants",
      headers: auth(adminBToken),
    });
    expect(adminB.statusCode).toBe(403);
  });

  it("排序：有业务数据（used_files>0）的租户排在零数据租户前面", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/platform/tenants",
      headers: auth(platformToken),
    });
    const items = res.json().items;
    // 找到第一个 used_files=0 的位置——它之后不允许再出现 used_files>0
    const firstZero = items.findIndex(
      (t: { used_files: number }) => t.used_files === 0,
    );
    if (firstZero >= 0) {
      const afterZero = items
        .slice(firstZero)
        .some((t: { used_files: number }) => t.used_files > 0);
      expect(afterZero).toBe(false);
    }
    // tenant:a 有业务数据，应该在列表前列
    const tenantAIndex = items.findIndex(
      (t: { tenant_id: string }) => t.tenant_id === "tenant:a",
    );
    expect(tenantAIndex).toBeGreaterThanOrEqual(0);
    expect(tenantAIndex).toBeLessThan(5);
  });

  it("禁用→租户用户即刻 403→重新启用恢复（token 不变）", async () => {
    // tenant:b 先禁用
    const dis = await app.inject({
      method: "PUT",
      url: "/admin/platform/tenants/tenant:b/status",
      headers: auth(platformToken),
      payload: { status: "disabled" },
    });
    expect(dis.statusCode).toBe(200);
    expect(dis.json().status).toBe("disabled");

    // admin-b 的 token（禁用前已签发）立即失效——resolvePrincipal 403
    const meDuring = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(adminBToken),
    });
    expect(meDuring.statusCode).toBe(403);

    // 重新启用
    const en = await app.inject({
      method: "PUT",
      url: "/admin/platform/tenants/tenant:b/status",
      headers: auth(platformToken),
      payload: { status: "active" },
    });
    expect(en.statusCode).toBe(200);
    expect(en.json().status).toBe("active");

    // 同一个 token 立即恢复可用
    const meAfter = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(adminBToken),
    });
    expect(meAfter.statusCode).toBe(200);
  });

  it("禁用不存在的租户 → 404", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/admin/platform/tenants/tenant:no-such/status",
      headers: auth(platformToken),
      payload: { status: "disabled" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("禁用/启用操作记入安全审计（platform.tenant_status，R7 硬模式回归）", async () => {
    // 上一用例已触发禁用+启用各一次；硬模式写入（决策落 changed 且行存在即成功——
    // 独立 INSERT 无 outcome 列，存在性 + 硬模式不吞错即回归点）
    const { rows } = await pool.query(
      `SELECT action, resource_id, reason, decision FROM security_audit_log
        WHERE action = 'platform.tenant_status'
        ORDER BY created_at DESC LIMIT 2`,
    );
    expect(rows.length).toBe(2);
    expect(rows[0]!.action).toBe("platform.tenant_status");
    expect(["status=active", "status=disabled"]).toContain(rows[0]!.reason);
    expect(rows[0]!.decision).toBe("changed");
    expect(rows[1]!.action).toBe("platform.tenant_status");
  });

  it("R7 回归：审计读端 action 枚举含 platform.tenant_status 与 quality.review.decided（筛选取值不再漏列）", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/security-audit?action=platform.tenant_status&limit=5",
      headers: auth(platformToken),
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json().items)).toBe(true);
    const res2 = await app.inject({
      method: "GET",
      url: "/admin/security-audit?action=quality.review.decided&limit=5",
      headers: auth(platformToken),
    });
    expect(res2.statusCode).toBe(200);
    expect(Array.isArray(res2.json().items)).toBe(true);
  });

  it("租户级 kb-admin 不能禁用其它租户（平台端点整体 403）", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/admin/platform/tenants/tenant:a/status",
      headers: auth(adminBToken),
      payload: { status: "disabled" },
    });
    expect(res.statusCode).toBe(403);
    // 确认 tenant:a 没被动过
    const me = await app.inject({
      method: "GET",
      url: "/me",
      headers: auth(aliceToken),
    });
    expect(me.statusCode).toBe(200);
  });
});
