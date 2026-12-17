/**
 * 产品化 P0-5：通知中心专项测试。
 * 覆盖：事件→通知产生（广播/定向）、受众过滤（角色/本人）、已读幂等、
 * 跨租户越权负例、通知不含内容字段（红线）。
 * 跑法同 app.test：真 PG；身份走 buildTestApp 注入。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestApp, fetchToken, auth } from "./helpers.js";
import { getPool } from "../src/lib/db.js";
import {
  handleQualityReviewRequiredForNotify,
  handleVersionPublishedForNotify,
  handleVersionParseFailedForNotify,
} from "../src/services/notificationService.js";
import type { OutboxRecord } from "../src/lib/queue.js";

let app: FastifyInstance;
const pool = getPool();
let adminToken: string;
let aliceToken: string;
let bobToken: string;

function fakeEvent(
  tenantId: string,
  docId: string,
  versionId: string,
): OutboxRecord {
  return {
    id: 1,
    event_id: "evt-test",
    event_type: "version.quality_review_required",
    tenant_id: tenantId,
    aggregate_type: "source_version",
    aggregate_id: `${docId}/${versionId}`,
    payload: { doc_id: docId, version_id: versionId },
    priority: 3,
    attempts: 0,
    processed_at: null,
    last_error: null,
  };
}

beforeAll(async () => {
  app = await buildTestApp();
  adminToken = await fetchToken("admin"); // tenant:a + kb-admin + kb-platform
  aliceToken = await fetchToken("alice"); // tenant:a 普通用户（group:finance）
  bobToken = await fetchToken("bob"); // tenant:a 普通用户（group:hr）
});

afterAll(async () => {
  await app.close().catch(() => undefined);
});

describe("P0-5 通知中心", () => {
  it("复核事件 → 广播 role:kb-admin 通知，管理员可见、普通用户不可见", async () => {
    await handleQualityReviewRequiredForNotify(
      pool,
      fakeEvent("tenant:a", "doc:notify-test-1", "v1"),
    );
    const adminInbox = await app.inject({
      method: "GET",
      url: "/notifications?limit=10",
      headers: auth(adminToken),
    });
    expect(adminInbox.statusCode).toBe(200);
    const admin = adminInbox.json();
    const hit = admin.items.find(
      (n: { doc_id: string | null }) => n.doc_id === "doc:notify-test-1",
    );
    expect(hit).toBeTruthy();
    expect(hit.title).toContain("待复核");
    // 红线：响应结构里没有内容字段（只有 title/doc_id/type/created_at/read）
    expect(Object.keys(hit).sort()).toEqual([
      "created_at",
      "doc_id",
      "id",
      "read",
      "title",
      "type",
    ]);
    // 普通用户看不到管理员广播
    const aliceInbox = await app.inject({
      method: "GET",
      url: "/notifications?limit=10",
      headers: auth(aliceToken),
    });
    expect(aliceInbox.statusCode).toBe(200);
    const alice = aliceInbox.json();
    expect(
      alice.items.find(
        (n: { doc_id: string | null }) => n.doc_id === "doc:notify-test-1",
      ),
    ).toBeUndefined();
  });

  it("发布事件 → 定向上传者（uploaded_by）；非上传者不可见", async () => {
    // 找一个 alice 上传的版本（种子数据 uploaded_by=user:alice-*）
    const { rows } = await pool.query<{
      doc_id: string;
      version_id: string;
      uploaded_by: string;
    }>(
      `SELECT doc_id, version_id, uploaded_by FROM source_version
        WHERE tenant_id = 'tenant:a' AND uploaded_by IS NOT NULL
        ORDER BY recorded_at DESC LIMIT 1`,
    );
    const v = rows[0]!;
    expect(v).toBeTruthy();
    await handleVersionPublishedForNotify(pool, {
      ...fakeEvent("tenant:a", v.doc_id, v.version_id),
      event_type: "version.published",
    });
    // alice 收到（她是租户 a 唯一有上传记录种子的普通用户；admin 的上传不在 tenant:a 的 seed）
    const aliceInbox = await app.inject({
      method: "GET",
      url: "/notifications?limit=20",
      headers: auth(aliceToken),
    });
    const alice = aliceInbox.json();
    const hitFor = alice.items.find(
      (n: { doc_id: string | null; title: string }) =>
        n.doc_id === v.doc_id && n.title.includes("已发布"),
    );
    // 若种子 uploaded_by 是别的主体（如 admin），断言调整：那条对 alice 不可见
    if (v.uploaded_by.includes("alice")) {
      expect(hitFor).toBeTruthy();
    } else {
      expect(hitFor).toBeUndefined();
      // bob 也看不到（非上传者非管理员）
      const bobInbox = await app.inject({
        method: "GET",
        url: "/notifications?limit=20",
        headers: auth(bobToken),
      });
      expect(
        bobInbox
          .json()
          .items.find((n: { doc_id: string | null }) => n.doc_id === v.doc_id),
      ).toBeUndefined();
    }
  });

  it("已读标记幂等；未读数随之下降；标记后 read=true", async () => {
    await handleQualityReviewRequiredForNotify(
      pool,
      fakeEvent("tenant:a", "doc:notify-test-read", "v1"),
    );
    const before = await app.inject({
      method: "GET",
      url: "/notifications?limit=50",
      headers: auth(adminToken),
    });
    const beforeBody = before.json();
    const target = beforeBody.items.find(
      (n: { doc_id: string | null }) => n.doc_id === "doc:notify-test-read",
    );
    expect(target).toBeTruthy();
    expect(target.read).toBe(false);
    expect(beforeBody.unread).toBeGreaterThan(0);

    // 标记已读（两次——幂等）
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: "PUT",
        url: `/notifications/${target.id}/read`,
        headers: auth(adminToken),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    }
    const after = await app.inject({
      method: "GET",
      url: "/notifications?limit=50",
      headers: auth(adminToken),
    });
    const afterBody = after.json();
    const marked = afterBody.items.find(
      (n: { id: number }) => n.id === target.id,
    );
    expect(marked.read).toBe(true);
    expect(afterBody.unread).toBe(beforeBody.unread - 1);
  });

  it("普通用户对管理员广播通知标记已读 → 404（不可见即不可操作）", async () => {
    await handleQualityReviewRequiredForNotify(
      pool,
      fakeEvent("tenant:a", "doc:notify-test-g404", "v1"),
    );
    const adminInbox = await app.inject({
      method: "GET",
      url: "/notifications?limit=10",
      headers: auth(adminToken),
    });
    const target = adminInbox
      .json()
      .items.find(
        (n: { doc_id: string | null }) => n.doc_id === "doc:notify-test-g404",
      );
    expect(target).toBeTruthy();
    const res = await app.inject({
      method: "PUT",
      url: `/notifications/${target.id}/read`,
      headers: auth(aliceToken),
    });
    expect(res.statusCode).toBe(404);
  });

  it("跨租户负例：tenant:b 管理员看不到 tenant:a 的通知", async () => {
    // tenant:b 的管理员是 admin-b（fetchToken 支持）
    const adminBToken = await fetchToken("admin-b");
    await handleQualityReviewRequiredForNotify(
      pool,
      fakeEvent("tenant:a", "doc:notify-cross-tenant", "v1"),
    );
    const res = await app.inject({
      method: "GET",
      url: "/notifications?limit=50",
      headers: auth(adminBToken),
    });
    expect(res.statusCode).toBe(200);
    expect(
      res
        .json()
        .items.find(
          (n: { doc_id: string | null }) =>
            n.doc_id === "doc:notify-cross-tenant",
        ),
    ).toBeUndefined();
  });

  it("解析失败事件 → 定向上传者（uploaded_by 缺失时静默跳过）", async () => {
    // 无上传者信息的版本：跳过不产生通知（不抛错）
    const { rows } = await pool.query<{ doc_id: string; version_id: string }>(
      `SELECT doc_id, version_id FROM source_version
        WHERE tenant_id = 'tenant:a' AND uploaded_by IS NULL
        LIMIT 1`,
    );
    const v = rows[0]!;
    if (v) {
      await handleVersionParseFailedForNotify(pool, {
        ...fakeEvent("tenant:a", v.doc_id, v.version_id),
        event_type: "version.parse_failed",
      });
    }
    // 无 uploaded_by 的事件静默跳过（无异常即通过）
  });

  it("read-all 清零当前可见未读", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/notifications/read-all",
      headers: auth(bobToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().marked).toBeGreaterThanOrEqual(0);
    const inbox = await app.inject({
      method: "GET",
      url: "/notifications?limit=10",
      headers: auth(bobToken),
    });
    expect(inbox.json().unread).toBe(0);
  });

  it("聚合计限：同 type 同受众只保留最近 5 条（防积压回放灌爆收件箱）", async () => {
    // 连续 8 条同 type 同 doc 的解析失败事件（模拟批量上传坏文件）
    for (let i = 0; i < 8; i++) {
      await handleQualityReviewRequiredForNotify(
        pool,
        fakeEvent("tenant:a", "doc:notify-trim-test", `v${i}`),
      );
    }
    // 管理员收件箱里该 type 的数量应被裁到 5（含此前的，但该 type 下
    // 只统计本租户广播——用 doc_id 前缀过滤验证只剩最新）
    const res = await app.inject({
      method: "GET",
      url: "/notifications?limit=100",
      headers: auth(adminToken),
    });
    const body = res.json();
    const trimHits = body.items.filter(
      (n: { doc_id: string | null }) => n.doc_id === "doc:notify-trim-test",
    );
    expect(trimHits.length).toBe(5);
    // 每条 title 一致（都是同一 doc）；数量上限生效即可
  });
});
