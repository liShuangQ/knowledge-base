import { Client } from "pg";
import { buildApp } from "../src/app.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auth,
  buildTestApp,
  decodeTokenPayload,
  fetchToken,
  fetchTokenWithPassword,
  hasDatabase,
  passwordGrant,
  refreshGrant,
} from "./helpers.js";

/**
 * 身份与组管理（产品化 P0-1，ADR-0006）。需要 make up：Keycloak + PostgreSQL，
 * 且 .env 有 KEYCLOAK_IDENTITY_CLIENT_SECRET（make env 自动生成）。
 *
 * 覆盖路线图 P0-1 的验收要点：
 * - 全流程演练「建组 → 拉人 → 授权 → 验证可见面变化 → 撤权 → 验证传播」；
 * - 身份变更栅栏：变更前签发的 token 立即被拒，重新登录的 token 通过；会话被注销；
 * - 管理面跨租户负例：tenant:b 管理员不能列出、读取、变更 tenant:a 的用户与组；
 * - 字段白名单：调用方无法通过接口写入 kb_roles / kb_tenant；
 * - 组改名/删除对 ACL 规则的同步迁移；ACL 批量写入的全有或全无；
 * - 审计留痕且不含姓名/邮箱/密码。
 *
 * 用例之间有顺序依赖（同一个用户/组/文档贯穿）；身份用唯一后缀，afterAll 经
 * Keycloak 管理接口直接删除（realm 已持久化，不清理会跨次累积）。
 * 只动本文件创建的身份，不改 fixture 身份（其它测试文件的 token 依赖它们不变）。
 */
const KC = (process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(
  /\/$/,
  "",
);
const REALM = process.env["KEYCLOAK_REALM"] ?? "kb-local";
const TENANT = "tenant:a";
const hasChannel = Boolean(process.env["KEYCLOAK_IDENTITY_CLIENT_SECRET"]);

const tag = Date.now().toString(36);
const docId = `doc:idm-${tag}`;
const groupName = `idm-g-${tag}`;
const renamedGroup = `idm-g2-${tag}`;
const username = `idm-u-${tag}`;
const email = `idm-u-${tag}@kb.local`;
const missingDoc = `doc:idm-missing-${tag}`;

interface Effect {
  token_not_before: number;
  principals: number;
  sessions_revoked: number;
  generation_bumped: number;
}
interface UserView {
  id: string;
  principal_id: string;
  username: string;
  first_name: string;
  last_name: string;
  email: string;
  enabled: boolean;
  group_ids: string[];
  group_names: string[];
}
interface GroupView {
  id: string;
  principal_id: string;
  name: string;
  member_count: number;
}
interface AclRule {
  principal_type: string;
  principal_id: string;
  effect: string;
}
interface Body {
  error?: { code: string; message: string; field?: string };
  request_id?: string;
  items?: unknown[];
  item?: unknown;
  user?: UserView;
  group?: GroupView;
  effect?: Effect | null;
  password?: string;
  initial_password?: string;
  added?: number;
  removed?: number;
  applied?: number;
  count?: number;
  total?: number;
  acl_docs?: number;
  acl?: AclRule[];
  exists?: boolean;
  bumped?: number;
  [key: string]: unknown;
}

describe.skipIf(!hasDatabase || !hasChannel)(
  "身份与组管理（集成，ADR-0006）",
  () => {
    let app: FastifyInstance;
    let db: Client;
    let tokens: { admin: string; adminB: string; alice: string; user: string };
    let userId = "";
    let groupId = "";
    let password = "";
    /** 各操作的 request_id——审计断言用（成功响应 = 审计已落） */
    const audited: string[] = [];

    const createdUsers: string[] = [];
    const createdGroups: string[] = [];

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    async function api(
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      token?: string,
      payload?: Record<string, unknown> | unknown[],
    ): Promise<{ status: number; body: Body }> {
      const res = await app.inject({
        method,
        url,
        headers: token ? auth(token) : {},
        ...(payload !== undefined ? { payload } : {}),
      });
      return { status: res.statusCode, body: res.json() as Body };
    }

    const access = (token: string) =>
      app.inject({
        method: "GET",
        url: `/resources/${encodeURIComponent(docId)}/access`,
        headers: auth(token),
      });

    /** 直接经 Keycloak 管理接口读取（只读断言与清理用；不经被测 API）。
     *  服务账号 token 有寿命：遇到 401 重新取一次再试（只重试一次） */
    let kcToken = "";
    async function kc(
      method: string,
      path: string,
      retried = false,
    ): Promise<{ status: number; json: unknown }> {
      if (!kcToken) {
        const res = await fetch(
          `${KC}/realms/${REALM}/protocol/openid-connect/token`,
          {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: "kb-identity-mgmt",
              client_secret:
                process.env["KEYCLOAK_IDENTITY_CLIENT_SECRET"] ?? "",
            }),
          },
        );
        kcToken = ((await res.json()) as { access_token: string }).access_token;
      }
      const res = await fetch(`${KC}/admin/realms/${REALM}${path}`, {
        method,
        headers: { authorization: `Bearer ${kcToken}` },
      });
      if (res.status === 401 && !retried) {
        kcToken = "";
        return kc(method, path, true);
      }
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    }

    async function fenceOf(principalId: string): Promise<number | null> {
      const r = await db.query(
        `SELECT token_not_before FROM principal_authz_state
          WHERE tenant_id = $1 AND principal_id = $2`,
        [TENANT, principalId],
      );
      const value = r.rows[0]?.token_not_before;
      return value === null || value === undefined ? null : Number(value);
    }

    /**
     * 变更后重新登录。栅栏值 = Keycloak 读数秒 + 1，变更所在那一秒内签发的 token
     * 也会被拒（fail closed，用户再登录一次即可）——所以等到签发秒 ≥ 栅栏再返回。
     * 用 Keycloak 自己签的 iat 判断，不依赖本机时钟。
     */
    async function loginAfterFence(
      user: string,
      pass: string,
      tokenNotBefore: number,
    ): Promise<string> {
      for (let attempt = 0; attempt < 40; attempt++) {
        const token = await fetchTokenWithPassword(user, pass);
        if ((decodeTokenPayload(token)["iat"] as number) >= tokenNotBefore) {
          return token;
        }
        await sleep(250);
      }
      throw new Error("等待栅栏秒超时（不应发生）");
    }

    const iatOf = (token: string) => decodeTokenPayload(token)["iat"] as number;

    beforeAll(async () => {
      db = new Client({ connectionString: process.env["DATABASE_URL"] });
      await db.connect();
      app = await buildTestApp(); // 含迁移（020 加 token_not_before 列）
      tokens = {
        admin: await fetchToken("admin"),
        adminB: await fetchToken("admin-b"),
        alice: await fetchToken("alice"),
        user: "",
      };
      const created = await api("POST", "/admin/resources", tokens.admin, {
        tenant_id: TENANT,
        doc_id: docId,
        security_domain: null,
      });
      expect(created.status).toBe(200);
    });

    afterAll(async () => {
      await app?.close();
      // 先删用户再删组（Keycloak 删组会连带解除成员关系）。删除失败不能吞掉：
      // realm 是持久化的，一次静默失败就会在身份列表里永久留下测试身份。
      // 404 不算失败：用例里已经经 API 删掉的组本来就不在了
      const failed: string[] = [];
      for (const id of createdUsers) {
        const r = await kc("DELETE", `/users/${id}`);
        if (r.status >= 300 && r.status !== 404)
          failed.push(`user ${id}: ${r.status}`);
      }
      for (const id of createdGroups) {
        const r = await kc("DELETE", `/groups/${id}`);
        if (r.status >= 300 && r.status !== 404)
          failed.push(`group ${id}: ${r.status}`);
      }
      if (db) {
        try {
          await db.query(
            `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
            [TENANT, docId],
          );
          await db.query(
            `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
            [TENANT, docId],
          );
          // 审计表追加-only，不清理；只清本文件创建的主体的授权状态
          await db.query(
            `DELETE FROM principal_authz_state
              WHERE tenant_id = $1 AND principal_id = ANY($2::text[])`,
            [TENANT, createdUsers.map((id) => `user:${id}`)],
          );
        } finally {
          await db.end();
        }
      }
      if (failed.length > 0) {
        throw new Error(
          `Keycloak 清理失败（realm 里会留下测试身份，需手工删除）: ${failed.join(", ")}`,
        );
      }
    });

    it("未认证 401；非管理员 403（不能自助提权）", async () => {
      // 请求体一律合法：Fastify 的请求体校验先于 preHandler（鉴权）执行，
      // 不合法的请求体会先得到 400，测不到鉴权本身
      const requests = [
        ["GET", "/admin/identity/users", undefined],
        ["GET", "/admin/identity/groups", undefined],
        [
          "POST",
          "/admin/identity/users",
          {
            username: "nobody-attempt",
            first_name: "A",
            last_name: "B",
            email: "nobody-attempt@kb.local",
          },
        ],
        ["POST", "/admin/identity/groups", { name: "nobody-group" }],
        ["POST", "/admin/acl/lookup", { doc_ids: [docId] }],
        [
          "POST",
          "/admin/acl/batch",
          { changes: [{ doc_id: docId, entries: [] }] },
        ],
      ] as const;
      for (const [method, url, payload] of requests) {
        expect(
          (await api(method, url, undefined, payload)).status,
          `匿名 → ${method} ${url}`,
        ).toBe(401);
        expect(
          (await api(method, url, tokens.alice, payload)).status,
          `alice → ${method} ${url}`,
        ).toBe(403);
      }
      // 且未产生任何效果
      expect(
        (await api("GET", "/admin/identity/users?search=nobody", tokens.admin))
          .body.items,
      ).toEqual([]);
      expect(
        (await api("GET", "/admin/identity/groups?search=nobody", tokens.admin))
          .body.items,
      ).toEqual([]);
      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      expect(lookup.body.items![0]).toMatchObject({ exists: true, own: [] });
    });

    let addEffect: Effect;
    /** tenant:b 的组（跨租户入组负例用） */
    let foreignGroupId = "";

    it("建组 → 建用户 → 拉人入组 → 授权：用户可见面随之变化", async () => {
      const group = await api("POST", "/admin/identity/groups", tokens.admin, {
        name: groupName,
      });
      expect(group.status).toBe(201);
      groupId = group.body.group!.id;
      createdGroups.push(groupId);
      expect(group.body.group).toMatchObject({
        name: groupName,
        principal_id: `group:${groupName}`,
        member_count: 0,
      });
      audited.push(group.body.request_id!);

      const created = await api("POST", "/admin/identity/users", tokens.admin, {
        username,
        first_name: "三",
        last_name: "张",
        email,
      });
      expect(created.status).toBe(201);
      userId = created.body.user!.id;
      createdUsers.push(userId);
      password = created.body.initial_password!;
      audited.push(created.body.request_id!);
      // 初始密码由服务端生成，只在响应里出现一次
      expect(password).toMatch(/^Kb-[A-Za-z0-9_-]{20}9a$/);
      expect(created.body.user).toMatchObject({
        username,
        principal_id: `user:${userId}`,
        enabled: true,
        first_name: "三",
        last_name: "张",
        group_ids: [],
        group_names: [],
      });
      expect("initial_password" in created.body.user!).toBe(false);

      // 字段白名单（Keycloak 侧落库的事实）：只写租户归属与缺省密级，没有 kb_roles
      const stored = (await kc("GET", `/users/${userId}`)).json as {
        attributes: Record<string, string[]>;
      };
      expect(stored.attributes["kb_tenant"]).toEqual([TENANT]);
      expect(stored.attributes["kb_roles"]).toBeUndefined();

      // 控制台建的用户可以登录（姓/名/邮箱齐全），未入组、未授权
      let token = await fetchTokenWithPassword(username, password);
      const me = await api("GET", "/me", token);
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ tenant_id: TENANT, group_ids: [] });
      expect((await access(token)).statusCode).toBe(403);

      // 列表能搜到，带组成员关系
      const list = await api(
        "GET",
        `/admin/identity/users?search=${username}`,
        tokens.admin,
      );
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items![0]).toMatchObject({
        id: userId,
        username,
        group_names: [],
      });
      expect(list.body.total).toBe(1);

      // 拉人入组
      const added = await api(
        "PUT",
        `/admin/identity/groups/${groupId}/members`,
        tokens.admin,
        { user_ids: [userId] },
      );
      expect(added.status).toBe(200);
      audited.push(added.body.request_id!);
      expect(added.body).toMatchObject({ added: 1, removed: 0 });
      addEffect = added.body.effect!;
      expect(addEffect).toMatchObject({ principals: 1, sessions_revoked: 1 });
      expect(addEffect.token_not_before).toBeGreaterThan(0);
      expect(added.body.group!.member_count).toBe(1);

      // 入组前签发的 token 立即失效（身份变更栅栏）
      expect((await api("GET", "/me", token)).status).toBe(401);
      const fence = await fenceOf(`user:${userId}`);
      expect(fence).toBe(addEffect.token_not_before);
      expect(fence!).toBeGreaterThan(iatOf(token));

      // 重新登录 → 声明带新组；尚未授权，仍不可见
      token = await loginAfterFence(
        username,
        password,
        addEffect.token_not_before,
      );
      const me2 = await api("GET", "/me", token);
      expect(me2.body.group_ids).toEqual([`group:${groupName}`]);
      expect((await access(token)).statusCode).toBe(403);
      // 登录后组关系快照已更新（按组提升代际能找到该成员）
      const snap = await db.query(
        `SELECT group_ids FROM principal_authz_state WHERE tenant_id = $1 AND principal_id = $2`,
        [TENANT, `user:${userId}`],
      );
      expect(snap.rows[0].group_ids).toEqual([`group:${groupName}`]);

      // 授权（批量写入口）
      const grant = await api("POST", "/admin/acl/batch", tokens.admin, {
        changes: [
          {
            doc_id: docId,
            entries: [
              {
                principal_type: "group",
                principal_id: `group:${groupName}`,
                effect: "allow",
              },
            ],
          },
        ],
      });
      expect(grant.status).toBe(200);
      expect(grant.body).toMatchObject({ applied: 1 });
      audited.push(grant.body.request_id!);

      // 可见面变化
      expect((await access(token)).statusCode).toBe(200);
      tokens.user = token;

      // 批量读取（授权矩阵）
      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId, missingDoc],
      });
      expect(lookup.status).toBe(200);
      expect(lookup.body.items![0]).toMatchObject({
        doc_id: docId,
        exists: true,
        own: [
          {
            principal_type: "group",
            principal_id: `group:${groupName}`,
            effect: "allow",
            security_domain: null,
          },
        ],
      });
      expect(lookup.body.items![1]).toMatchObject({
        doc_id: missingDoc,
        exists: false,
        own: [],
      });
    });

    it("撤权即时生效：移出组 → 旧 token 401、refresh 作废、重新登录后不可见", async () => {
      // 再登一次拿 refresh token（一次性的，变更前不能先用），用于验证会话注销
      const session = await passwordGrant(username, password);
      expect(session.status).toBe(200);
      const { refresh_token } = (await session.json()) as {
        refresh_token: string;
      };
      expect(refresh_token).toBeTruthy();

      const removed = await api(
        "PUT",
        `/admin/identity/groups/${groupId}/members`,
        tokens.admin,
        { user_ids: [] },
      );
      expect(removed.status).toBe(200);
      audited.push(removed.body.request_id!);
      expect(removed.body).toMatchObject({ added: 0, removed: 1 });
      expect(removed.body.effect!.principals).toBe(1);
      expect(removed.body.group!.member_count).toBe(0);

      // 变更前签发的 access token 被栅栏拒绝（最坏情况：撤权前一刻刚刷新过）
      expect((await api("GET", "/me", tokens.user)).status).toBe(401);
      // 会话已注销：refresh token 作废
      expect((await refreshGrant(refresh_token)).status).toBe(400);
      const fence = await fenceOf(`user:${userId}`);
      expect(fence).toBe(removed.body.effect!.token_not_before);
      expect(fence!).toBeGreaterThan(iatOf(tokens.user));

      // 传播：重新登录后声明不再带组，规则虽在但匹配不上 → 不可见
      tokens.user = await loginAfterFence(
        username,
        password,
        removed.body.effect!.token_not_before,
      );
      expect((await api("GET", "/me", tokens.user)).body.group_ids).toEqual([]);
      expect((await access(tokens.user)).statusCode).toBe(403);
    });

    it("禁用：旧 token 401、登录被拒；启用后可重新登录", async () => {
      const before = await api("GET", "/me", tokens.user);
      expect(before.status).toBe(200);

      const disabled = await api(
        "POST",
        `/admin/identity/users/${userId}/disable`,
        tokens.admin,
      );
      expect(disabled.status).toBe(200);
      audited.push(disabled.body.request_id!);
      expect(disabled.body.user!.enabled).toBe(false);
      expect(disabled.body.effect!.principals).toBe(1);

      expect((await api("GET", "/me", tokens.user)).status).toBe(401);
      expect((await passwordGrant(username, password)).status).toBe(400);

      // 重复禁用幂等，且仍然落栅栏（上次若在落栅栏前失败，重试即可补上）
      const again = await api(
        "POST",
        `/admin/identity/users/${userId}/disable`,
        tokens.admin,
      );
      expect(again.status).toBe(200);
      expect(again.body.effect!.principals).toBe(1);

      const enabled = await api(
        "POST",
        `/admin/identity/users/${userId}/enable`,
        tokens.admin,
      );
      expect(enabled.status).toBe(200);
      audited.push(enabled.body.request_id!);
      expect(enabled.body.user!.enabled).toBe(true);
      expect(enabled.body.effect).toBeNull(); // 启用不落栅栏

      tokens.user = await loginAfterFence(
        username,
        password,
        again.body.effect!.token_not_before,
      );
      expect((await api("GET", "/me", tokens.user)).status).toBe(200);
    });

    it("重置密码：旧密码失效、旧 token 401、新密码可登录", async () => {
      const reset = await api(
        "POST",
        `/admin/identity/users/${userId}/reset-password`,
        tokens.admin,
      );
      expect(reset.status).toBe(200);
      audited.push(reset.body.request_id!);
      const newPassword = reset.body.password!;
      expect(newPassword).toMatch(/^Kb-[A-Za-z0-9_-]{20}9a$/);
      expect(newPassword).not.toBe(password);
      expect(reset.body.effect!.principals).toBe(1);

      expect((await api("GET", "/me", tokens.user)).status).toBe(401);
      expect((await passwordGrant(username, password)).status).toBe(400);
      password = newPassword;
      tokens.user = await loginAfterFence(
        username,
        password,
        reset.body.effect!.token_not_before,
      );
      expect((await api("GET", "/me", tokens.user)).status).toBe(200);
    });

    it("改资料不落栅栏：已有 token 继续有效；邮箱撞车 409", async () => {
      const fenceBefore = await fenceOf(`user:${userId}`);
      const patched = await api(
        "PATCH",
        `/admin/identity/users/${userId}`,
        tokens.admin,
        { first_name: "San", email: `renamed-${tag}@kb.local` },
      );
      expect(patched.status).toBe(200);
      audited.push(patched.body.request_id!);
      expect(patched.body.user).toMatchObject({
        first_name: "San",
        last_name: "张",
        email: `renamed-${tag}@kb.local`,
      });
      expect(await fenceOf(`user:${userId}`)).toBe(fenceBefore);
      expect((await api("GET", "/me", tokens.user)).status).toBe(200);

      const clash = await api(
        "PATCH",
        `/admin/identity/users/${userId}`,
        tokens.admin,
        { email: "alice@kb.local" },
      );
      expect(clash.status).toBe(409);
      expect(clash.body.error!.code).toBe("conflict");
      // 不合法的输入：400 且带字段名
      const bad = await api(
        "PATCH",
        `/admin/identity/users/${userId}`,
        tokens.admin,
        {
          first_name: "   ",
        },
      );
      expect(bad.status).toBe(400);
      expect(bad.body.error!.field).toBe("first_name");
    });

    it("审计留痕：动作序列正确，且不含姓名/邮箱/密码", async () => {
      const { rows } = await db.query(
        `SELECT action, resource_type, resource_id, reason, principal_id, decision
           FROM security_audit_log
          WHERE tenant_id = $1 AND request_id = ANY($2::text[])
          ORDER BY id`,
        [TENANT, audited],
      );
      expect(rows.map((r) => r.action)).toEqual([
        "group.created",
        "user.created",
        "group.members_changed",
        "acl.replaced",
        "group.members_changed",
        "user.disabled",
        "user.enabled",
        "user.password_reset",
        "user.updated",
      ]);
      expect(new Set(rows.map((r) => r.principal_id))).toEqual(
        new Set(["user:user-admin"]),
      );
      expect(new Set(rows.map((r) => r.decision))).toEqual(
        new Set(["changed"]),
      );
      const byAction = new Map(rows.map((r) => [r.action, r]));
      expect(byAction.get("user.created")).toMatchObject({
        resource_type: "user",
        resource_id: userId,
      });
      expect(byAction.get("group.created")).toMatchObject({
        resource_type: "group",
        resource_id: groupId,
      });
      expect(byAction.get("acl.replaced")).toMatchObject({
        resource_type: "document",
        resource_id: docId,
        // 批次3：reason 记变更主体（principal_type:principal_id），不再只记条数
        reason: `+group:group:${groupName}(a)`,
      });

      // 红线：姓名、邮箱、密码一律不进审计
      const serialized = JSON.stringify(rows);
      for (const secret of [
        email,
        `renamed-${tag}@kb.local`,
        "张",
        "San",
        password,
        "Kb-",
        username,
      ]) {
        expect(serialized.includes(secret), `审计不应包含 ${secret}`).toBe(
          false,
        );
      }
    });

    it("跨租户负例：tenant:b 管理员看不到、读不到、改不了 tenant:a 的用户与组", async () => {
      const userUrl = `/admin/identity/users/${userId}`;
      const groupUrl = `/admin/identity/groups/${groupId}`;
      // 列表只有本租户对象
      const usersB = await api("GET", "/admin/identity/users", tokens.adminB);
      expect(usersB.status).toBe(200);
      expect(usersB.body.items!.length).toBeGreaterThan(0);
      expect(usersB.body.items!.map((i) => (i as UserView).id)).toEqual(
        expect.arrayContaining(["user-admin-b", "user-erin"]),
      );
      for (const item of usersB.body.items! as UserView[]) {
        expect(["user-admin-b", "user-erin"]).toContain(item.id);
      }
      const searchB = await api(
        "GET",
        `/admin/identity/users?search=${tag}`,
        tokens.adminB,
      );
      expect(searchB.body.items).toEqual([]);
      // finance/hr 是 tenant:a 的组；tenant:b 名下没有组
      const groupsB = await api("GET", "/admin/identity/groups", tokens.adminB);
      expect(groupsB.body.items).toEqual([]);
      // 历史混合成员：/finance（tenant:a）里有 tenant:b 的 erin，对 tenant:a 管理员不可见
      const financeMembers = await api(
        "GET",
        "/admin/identity/groups/group-finance/members",
        tokens.admin,
      );
      expect(financeMembers.status).toBe(200);
      expect(
        (financeMembers.body.items as UserView[]).map((m) => m.id).sort(),
      ).toEqual(["user-alice", "user-carol"]);
      expect(financeMembers.body.total).toBe(2);

      // 按_id 读/改他租户对象：一律 404（不泄露存在性）
      const attempts = [
        ["GET", userUrl, undefined],
        ["PATCH", userUrl, { first_name: "Hacked" }],
        ["POST", `${userUrl}/disable`, undefined],
        ["POST", `${userUrl}/enable`, undefined],
        ["POST", `${userUrl}/reset-password`, undefined],
        ["GET", groupUrl, undefined],
        ["PATCH", groupUrl, { name: `hijacked-${tag}` }],
        ["DELETE", groupUrl, undefined],
        ["GET", `${groupUrl}/members`, undefined],
        ["PUT", `${groupUrl}/members`, { user_ids: [] }],
      ] as const;
      for (const [method, url, payload] of attempts) {
        const res = await api(method, url, tokens.adminB, payload);
        expect(res.status, `admin-b → ${method} ${url}`).toBe(404);
        expect(res.body.error!.code).toBe("not_found");
      }

      // 把 tenant:a 的用户塞进 tenant:b 自己的组：404 且不产生效果
      const own = await api("POST", "/admin/identity/groups", tokens.adminB, {
        name: `idm-b-${tag}`,
      });
      expect(own.status).toBe(201);
      foreignGroupId = own.body.group!.id;
      createdGroups.push(foreignGroupId);
      const smuggle = await api(
        "PUT",
        `/admin/identity/groups/${own.body.group!.id}/members`,
        tokens.adminB,
        { user_ids: [userId] },
      );
      expect(smuggle.status).toBe(404);

      // tenant:a 的对象原样未动
      const after = await api("GET", userUrl, tokens.admin);
      expect(after.body.user!).toMatchObject({
        id: userId,
        enabled: true,
        first_name: "San",
        group_ids: [],
      });
      expect((await api("GET", "/me", tokens.user)).status).toBe(200);
      const groupAfter = await api("GET", groupUrl, tokens.admin);
      expect(groupAfter.body.group!.name).toBe(groupName);
      // 组名 realm 内全局唯一：撞名 409，文案不透露归属
      const dup = await api("POST", "/admin/identity/groups", tokens.adminB, {
        name: groupName,
      });
      expect(dup.status).toBe(409);
      expect(dup.body.error!.message).not.toMatch(/tenant/);
    });

    it("字段白名单：请求里夹带的属性不会到达 Keycloak（角色与租户只由服务端决定）", async () => {
      // Fastify 默认校验器会静默剥掉未声明的字段（全仓库一致），所以这些请求会 201。
      // 真正的保证在服务层：写给 Keycloak 的属性全部由它构造——服务账号技术上能写
      // kb_roles，一旦有人把请求体透传过去就是提权。这里从 Keycloak 侧核对落库事实。
      const injections = [
        { attributes: { kb_roles: ["kb-admin"], kb_tenant: ["tenant:b"] } },
        { kb_roles: ["kb-admin"] },
        { tenant_id: "tenant:b", attributes: { kb_tenant: ["tenant:b"] } },
      ];
      for (const [index, injected] of injections.entries()) {
        const name = `idm-x${index + 1}-${tag}`;
        const res = await api("POST", "/admin/identity/users", tokens.admin, {
          username: name,
          first_name: "A",
          last_name: "B",
          email: `${name}@kb.local`,
          ...injected,
        });
        expect(res.status, JSON.stringify(injected)).toBe(201);
        createdUsers.push(res.body.user!.id);

        const stored = (await kc("GET", `/users/${res.body.user!.id}`))
          .json as {
          attributes: Record<string, string[]>;
        };
        expect(stored.attributes["kb_tenant"]).toEqual([TENANT]);
        expect(stored.attributes["kb_roles"]).toBeUndefined();

        // 登录后的声明：租户是调用方的，没有管理员角色——夹带的 kb-admin 不起作用
        const token = await fetchTokenWithPassword(
          name,
          res.body.initial_password!,
        );
        const claims = decodeTokenPayload(token);
        expect(claims["kb_tenant"]).toBe(TENANT);
        expect(claims["kb_roles"]).toBeUndefined();
        expect((await api("GET", "/admin/identity/users", token)).status).toBe(
          403,
        );
      }

      // 入组目标不属于本租户 → 404，且不建用户（先复核后建人，不留半成品）。
      // 第一个目标是本租户的合法组，第二个是 tenant:b 的组——任何一个不合规都不能建
      const foreignTarget = await api(
        "POST",
        "/admin/identity/users",
        tokens.admin,
        {
          username: `idm-x4-${tag}`,
          first_name: "A",
          last_name: "B",
          email: `idm-x4-${tag}@kb.local`,
          group_ids: ["group-finance", foreignGroupId],
        },
      );
      expect(foreignTarget.status).toBe(404);
      expect(
        (await api("GET", `/admin/identity/users?search=idm-x4`, tokens.admin))
          .body.items,
      ).toEqual([]);

      // 非法组名（含斜杠/冒号，会破坏 group:<组名> 标识）
      for (const name of ["a/b", "a:b", "a b", "", "x".repeat(65)]) {
        expect(
          (await api("POST", "/admin/identity/groups", tokens.admin, { name }))
            .status,
        ).toBe(400);
      }
    });

    it("组改名迁移 ACL：规则改指新组名，成员重新登录后仍可访问", async () => {
      // 重新拉人入组（规则里仍是对该组的 allow）
      const added = await api(
        "PUT",
        `/admin/identity/groups/${groupId}/members`,
        tokens.admin,
        { user_ids: [userId] },
      );
      expect(added.status).toBe(200);
      audited.push(added.body.request_id!);
      tokens.user = await loginAfterFence(
        username,
        password,
        added.body.effect!.token_not_before,
      );
      expect((await access(tokens.user)).statusCode).toBe(200);

      // 别的租户已占用的目标名：409，且不迁移任何规则
      const takenByOther = await api(
        "POST",
        "/admin/identity/groups",
        tokens.adminB,
        {
          name: `idm-taken-${tag}`,
        },
      );
      expect(takenByOther.status).toBe(201);
      createdGroups.push(takenByOther.body.group!.id);
      const clash = await api(
        "PATCH",
        `/admin/identity/groups/${groupId}`,
        tokens.admin,
        {
          name: `idm-taken-${tag}`,
        },
      );
      expect(clash.status).toBe(409);
      const untouched = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      expect(untouched.body.items![0]).toMatchObject({
        own: [{ principal_id: `group:${groupName}` }],
      });

      const renamed = await api(
        "PATCH",
        `/admin/identity/groups/${groupId}`,
        tokens.admin,
        {
          name: renamedGroup,
        },
      );
      expect(renamed.status).toBe(200);
      audited.push(renamed.body.request_id!);
      expect(renamed.body).toMatchObject({
        acl_docs: 1,
        group: {
          id: groupId,
          name: renamedGroup,
          principal_id: `group:${renamedGroup}`,
        },
      });
      expect(renamed.body.effect!.principals).toBe(1);

      // 规则已迁移：旧标识消失，新标识就位
      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      expect(lookup.body.items![0]).toMatchObject({
        own: [
          {
            principal_type: "group",
            principal_id: `group:${renamedGroup}`,
            effect: "allow",
          },
        ],
      });
      // 旧 token（带旧组路径）失效；重新登录后带新组路径，经迁移后的规则仍然可见
      expect((await api("GET", "/me", tokens.user)).status).toBe(401);
      tokens.user = await loginAfterFence(
        username,
        password,
        renamed.body.effect!.token_not_before,
      );
      expect((await api("GET", "/me", tokens.user)).body.group_ids).toEqual([
        `group:${renamedGroup}`,
      ]);
      expect((await access(tokens.user)).statusCode).toBe(200);
    });

    it("删组：非空 409；清空成员后删除，并清理引用它的规则", async () => {
      const nonEmpty = await api(
        "DELETE",
        `/admin/identity/groups/${groupId}`,
        tokens.admin,
      );
      expect(nonEmpty.status).toBe(409);

      const emptied = await api(
        "PUT",
        `/admin/identity/groups/${groupId}/members`,
        tokens.admin,
        { user_ids: [] },
      );
      expect(emptied.status).toBe(200);
      tokens.user = await loginAfterFence(
        username,
        password,
        emptied.body.effect!.token_not_before,
      );

      const deleted = await api(
        "DELETE",
        `/admin/identity/groups/${groupId}`,
        tokens.admin,
      );
      expect(deleted.status).toBe(200);
      audited.push(deleted.body.request_id!);
      expect(deleted.body.acl_docs).toBe(1);

      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      expect(lookup.body.items![0]).toMatchObject({ exists: true, own: [] });
      expect((await access(tokens.user)).statusCode).toBe(403);
      // 组已不存在：读取 404；再删一次 404（幂等语义：不会误删别的组）
      expect(
        (await api("DELETE", `/admin/identity/groups/${groupId}`, tokens.admin))
          .status,
      ).toBe(404);
      // 删除腾出的名字可以再次使用
      const reuse = await api("POST", "/admin/identity/groups", tokens.admin, {
        name: renamedGroup,
      });
      expect(reuse.status).toBe(201);
      createdGroups.push(reuse.body.group!.id);
    });

    it("ACL 批量写入全有或全无：含不存在的文档 → 400，任何规则都不变", async () => {
      const before = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      const res = await api("POST", "/admin/acl/batch", tokens.admin, {
        changes: [
          {
            doc_id: docId,
            entries: [
              {
                principal_type: "user",
                principal_id: "user:user-alice",
                effect: "allow",
              },
            ],
          },
          { doc_id: missingDoc, entries: [] },
        ],
      });
      expect(res.status).toBe(400);
      const after = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docId],
      });
      expect(after.body.items![0]).toEqual(before.body.items![0]);
      // 重复的 doc_id：400
      const dup = await api("POST", "/admin/acl/batch", tokens.admin, {
        changes: [
          { doc_id: docId, entries: [] },
          { doc_id: docId, entries: [] },
        ],
      });
      expect(dup.status).toBe(400);
    });

    it("POST /admin/acl 现在走统一写入路径：发 acl.replaced 事件、提升代际、写审计", async () => {
      const countEvents = async () =>
        Number(
          (
            await db.query(
              `SELECT count(*)::int AS n FROM outbox
                WHERE tenant_id = $1 AND event_type = 'acl.replaced' AND aggregate_id = $2`,
              [TENANT, docId],
            )
          ).rows[0].n,
        );
      const eventsBefore = await countEvents();
      const genBefore = (
        await db.query(
          `SELECT authz_generation FROM principal_authz_state WHERE tenant_id = $1 AND principal_id = 'user:user-alice'`,
          [TENANT],
        )
      ).rows[0]?.authz_generation as string | undefined;

      const res = await api("POST", "/admin/acl", tokens.admin, {
        tenant_id: TENANT,
        doc_id: docId,
        entries: [
          {
            principal_type: "user",
            principal_id: "user:user-alice",
            effect: "allow",
          },
        ],
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ count: 1 });
      expect(res.body.bumped).toBeGreaterThan(0);
      // 规则与事件同事务提交
      expect(await countEvents()).toBe(eventsBefore + 1);
      const genAfter = (
        await db.query(
          `SELECT authz_generation FROM principal_authz_state WHERE tenant_id = $1 AND principal_id = 'user:user-alice'`,
          [TENANT],
        )
      ).rows[0]?.authz_generation as string | undefined;
      if (genBefore !== undefined) {
        expect(Number(genAfter)).toBe(Number(genBefore) + 1);
      }
      const audit = await db.query(
        `SELECT action, resource_id, principal_id FROM security_audit_log WHERE tenant_id = $1 AND request_id = $2`,
        [TENANT, res.body.request_id!],
      );
      expect(audit.rows).toEqual([
        {
          action: "acl.replaced",
          resource_id: docId,
          principal_id: "user:user-admin",
        },
      ]);
      // alice 现在可见
      expect((await access(tokens.alice)).statusCode).toBe(200);
    });

    it("通道关闭时身份管理端点整体 503，其它端点不受影响", async () => {
      const closed = await buildApp({ identityAdmin: null });
      try {
        const res = await closed.inject({
          method: "GET",
          url: "/admin/identity/users",
          headers: auth(tokens.admin),
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({
          error: { code: "service_unavailable" },
        });
        // 未认证时仍是 401：不向未认证方暴露通道状态
        const anon = await closed.inject({
          method: "GET",
          url: "/admin/identity/users",
        });
        expect(anon.statusCode).toBe(401);
        // 既有链路照常
        const me = await closed.inject({
          method: "GET",
          url: "/me",
          headers: auth(tokens.alice),
        });
        expect(me.statusCode).toBe(200);
      } finally {
        await closed.close();
      }
    });
  },
);
