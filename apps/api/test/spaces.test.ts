import { Client, Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide, PgPolicyStore, type PrincipalContext } from "@kb/policy";
import {
  auth,
  buildTestApp,
  decodeTokenPayload,
  fetchToken,
  fetchTokenWithPassword,
  hasDatabase,
} from "./helpers.js";
import { uploadLimitsFromEnv } from "../src/lib/fileGuards.js";
import {
  objectStoreConfigFromEnv,
  S3ObjectStore,
} from "../src/lib/objectStore.js";
import { DEFAULT_SPACE_ID, SpaceError } from "../src/services/spaceService.js";
import { ingestUpload } from "../src/services/uploadService.js";

/**
 * 空间模型（产品化 P0-2，ADR-0007）。需要 make up：Keycloak + PostgreSQL（+ 上传用例要 RustFS）。
 *
 * 覆盖 ADR-0007 的验收口径：
 * - 空间隔离零越权：无空间 allow、且无文档级 allow 的用户，列表 / 详情 / 访问检查全部拒绝
 * - 空间级 deny 覆盖文档级 allow，文档级 deny 覆盖空间级 allow
 * - 空间规则变更后 PDP 立即生效；acl.replaced 与规则同事务写入（索引令牌的收敛在
 *   spaces-index.test.ts 里用 mock 索引代际验证）
 * - 默认空间语义与迁移前一致
 * - 迁移含存量文档回填（integration.migrations.test.ts）
 * 另覆盖：空间 CRUD 约束、跨租户负例、上传写权限、文档移动、组改名/删组迁移空间规则、
 * 授权矩阵读取把自有规则与继承规则分开、审计留痕。
 *
 * 身份与空间用唯一后缀；afterAll 经 Keycloak 管理接口与 SQL 直接清理。只动本文件创建的对象，
 * 不改 fixture 身份。
 */
const KC = (process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(
  /\/$/,
  "",
);
const REALM = process.env["KEYCLOAK_REALM"] ?? "kb-local";
const TENANT = "tenant:a";
const hasChannel = Boolean(process.env["KEYCLOAK_IDENTITY_CLIENT_SECRET"]);

const tag = Date.now().toString(36);
const GROUP = `sp-g-${tag}`;
const GROUP2 = `sp-g2-${tag}`;
const GROUP2_RENAMED = `sp-g2r-${tag}`;
const USER = `sp-u-${tag}`;

interface AclRule {
  principal_type: string;
  principal_id: string;
  effect: string;
  security_domain: string | null;
}
interface SpaceView {
  space_id: string;
  name: string;
  description: string | null;
  is_default: boolean;
  doc_count: number;
}
interface Effect {
  token_not_before: number;
  principals: number;
  sessions_revoked: number;
  generation_bumped: number;
}
interface Body {
  error?: { code: string; message: string };
  request_id?: string;
  items?: unknown[];
  space?: SpaceView;
  affected_docs?: number;
  bumped?: number;
  acl?: AclRule[];
  own?: AclRule[];
  inherited?: AclRule[];
  exists?: boolean;
  space_id?: string | null;
  from_space_id?: string;
  password?: string;
  initial_password?: string;
  effect?: Effect | null;
  tenant_id?: string;
  principal_id?: string;
  group_ids?: string[];
  roles?: string[];
  classification_clearance?: string;
  authz_generation?: number;
  group?: { id: string; name: string };
  user?: { id: string };
  [key: string]: unknown;
}

describe.skipIf(!hasDatabase || !hasChannel)(
  "空间模型（集成，ADR-0007）",
  () => {
    let app: FastifyInstance;
    /** pool：给被测的上传流程与策略库用（它们要各自取连接）；db：断言与清理用的独立连接 */
    let pool: Pool;
    let db: Client;
    let store: PgPolicyStore;
    let tokens: { admin: string; adminB: string; alice: string; bob: string };
    let userToken = "";
    let userPassword = "";
    let userId = "";
    let groupId = "";
    let group2Id = "";

    const createdGroups: string[] = [];
    const createdUsers: string[] = [];
    const createdSpaces: string[] = [];
    const createdDocs: string[] = [];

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

    const access = (token: string, docId: string) =>
      app.inject({
        method: "GET",
        url: `/resources/${encodeURIComponent(docId)}/access`,
        headers: auth(token),
      });

    const listedDocIds = async (token: string) => {
      const res = await app.inject({
        method: "GET",
        url: "/documents?limit=200",
        headers: auth(token),
      });
      expect(res.statusCode).toBe(200);
      return (res.json() as Body).items!.map(
        (i) => (i as { doc_id: string }).doc_id,
      );
    };

    /** 直接经 Keycloak 管理接口删除本文件创建的身份（清理用；不经被测 API）。
     *  服务账号 token 有寿命：遇到 401 重新取一次再试（只重试一次） */
    let kcToken = "";
    async function kc(
      method: string,
      path: string,
      retried = false,
    ): Promise<number> {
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
      return res.status;
    }

    /** 变更后重新登录：等到签发秒 ≥ 栅栏（栅栏按秒取整，变更那一秒内的 token 也会被拒） */
    async function loginAfterFence(notBefore: number): Promise<string> {
      for (let attempt = 0; attempt < 40; attempt++) {
        const token = await fetchTokenWithPassword(USER, userPassword);
        if ((decodeTokenPayload(token)["iat"] as number) >= notBefore) {
          return token;
        }
        await sleep(250);
      }
      throw new Error("等待栅栏秒超时（不应发生）");
    }

    async function createDoc(docId: string): Promise<void> {
      const res = await api("POST", "/admin/resources", tokens.admin, {
        tenant_id: TENANT,
        doc_id: docId,
        security_domain: null,
      });
      expect(res.status, docId).toBe(200);
      createdDocs.push(docId);
    }

    async function createSpace(name: string): Promise<SpaceView> {
      const res = await api("POST", "/spaces", tokens.admin, { name });
      expect(res.status, name).toBe(201);
      createdSpaces.push(res.body.space!.space_id);
      return res.body.space!;
    }

    async function setSpaceAcl(
      spaceId: string,
      entries: Array<{
        principal_type: string;
        principal_id: string;
        effect: string;
      }>,
    ): Promise<Body> {
      const res = await api("PUT", `/spaces/${spaceId}/acl`, tokens.admin, {
        entries,
      });
      expect(res.status).toBe(200);
      return res.body;
    }

    async function setDocAcl(
      docId: string,
      entries: Array<{
        principal_type: string;
        principal_id: string;
        effect: string;
      }>,
    ): Promise<void> {
      const res = await api(
        "PUT",
        `/documents/${encodeURIComponent(docId)}/acl`,
        tokens.admin,
        { entries },
      );
      expect(res.status).toBe(200);
    }

    /** 上传写权限走真实摄入流程（隔离区对象存储 + 事务）；不经过扫描队列 */
    async function uploadAs(
      principal: PrincipalContext,
      docId: string,
      spaceId?: string,
      seed = "a",
    ): Promise<
      { ok: true; space_id: string } | { ok: false; error: SpaceError }
    > {
      const objectStore = new S3ObjectStore({
        ...objectStoreConfigFromEnv(),
        region: process.env["S3_REGION"] ?? "us-east-1",
      });
      try {
        const result = await ingestUpload(
          {
            pool,
            objectStore,
            limits: uploadLimitsFromEnv(),
            authorizeDoc: async (p, id) => {
              if (p.roles.includes("kb-admin")) return;
              const facts = await store.resourceFacts(p.tenant_id, id);
              const d = decide(
                p,
                { tenant_id: p.tenant_id, doc_id: id },
                facts,
              );
              if (d.decision === "deny") throw new Error("文档不存在");
            },
          },
          principal,
          {
            filename: `${docId}.md`,
            declaredMime: "text/markdown",
            bytes: Buffer.from(`# 空间上传用例 ${seed}`),
            docId,
            spaceId,
          },
        );
        createdDocs.push(docId);
        return { ok: true, space_id: result.space_id };
      } catch (err) {
        if (err instanceof SpaceError) return { ok: false, error: err };
        throw err;
      }
    }

    /** 用真实 token 解析出主体上下文（与被测 API 的认证链路同构） */
    async function principalOf(token: string): Promise<PrincipalContext> {
      const me = await api("GET", "/me", token);
      expect(me.status).toBe(200);
      return {
        tenant_id: me.body.tenant_id as string,
        principal_id: me.body.principal_id as string,
        group_ids: me.body.group_ids as string[],
        roles: me.body.roles as string[],
        classification_clearance: me.body.classification_clearance as string,
        authz_generation: me.body.authz_generation as number,
      };
    }

    let open: SpaceView;
    let closed: SpaceView;
    let denied: SpaceView;
    const docOpen1 = `doc:sp-open-1-${tag}`;
    const docOpen2 = `doc:sp-open-2-${tag}`;
    const docClosed1 = `doc:sp-closed-1-${tag}`;
    const docDenied1 = `doc:sp-denied-1-${tag}`;
    const docDefault1 = `doc:sp-default-1-${tag}`;
    const GROUP_PRINCIPAL = `group:${GROUP}`;

    beforeAll(async () => {
      pool = new Pool({
        connectionString: process.env["DATABASE_URL"],
        max: 4,
      });
      db = new Client({ connectionString: process.env["DATABASE_URL"] });
      await db.connect();
      app = await buildTestApp();
      store = new PgPolicyStore(pool);
      tokens = {
        admin: await fetchToken("admin"),
        adminB: await fetchToken("admin-b"),
        alice: await fetchToken("alice"),
        bob: await fetchToken("bob"),
      };

      // 组与成员：sp-g 只有 sp-u 一个成员
      const group = await api("POST", "/admin/identity/groups", tokens.admin, {
        name: GROUP,
      });
      expect(group.status).toBe(201);
      groupId = group.body.group!.id;
      createdGroups.push(groupId);
      const user = await api("POST", "/admin/identity/users", tokens.admin, {
        username: USER,
        first_name: "空间",
        last_name: "用例",
        email: `${USER}@kb.local`,
      });
      expect(user.status).toBe(201);
      userId = user.body.user!.id;
      createdUsers.push(userId);
      userPassword = user.body.initial_password!;
      const joined = await api(
        "PUT",
        `/admin/identity/groups/${groupId}/members`,
        tokens.admin,
        { user_ids: [userId] },
      );
      expect(joined.status).toBe(200);
      userToken = await loginAfterFence(joined.body.effect!.token_not_before);

      // 空间与文档
      open = await createSpace(`空间-开放-${tag}`);
      closed = await createSpace(`空间-封闭-${tag}`);
      denied = await createSpace(`空间-拒绝-${tag}`);
      for (const docId of [
        docOpen1,
        docOpen2,
        docClosed1,
        docDenied1,
        docDefault1,
      ]) {
        await createDoc(docId);
      }
      for (const [docId, space] of [
        [docOpen1, open],
        [docOpen2, open],
        [docClosed1, closed],
        [docDenied1, denied],
      ] as const) {
        const moved = await api(
          "PATCH",
          `/documents/${encodeURIComponent(docId)}/space`,
          tokens.admin,
          { space_id: space.space_id },
        );
        expect(moved.status, docId).toBe(200);
        expect(moved.body.from_space_id).toBe(DEFAULT_SPACE_ID);
      }
    });

    afterAll(async () => {
      await app?.close();
      // 删除失败不能吞掉：realm 是持久化的，一次静默失败就会在身份列表里永久留下测试身份。
      // 404 不算失败：用例里已经经 API 删掉的组本来就不在了
      const failed: string[] = [];
      for (const id of createdGroups) {
        const status = await kc("DELETE", `/groups/${id}`);
        if (status >= 300 && status !== 404)
          failed.push(`group ${id}: ${status}`);
      }
      // 测试组在所有空间（含默认空间）里的规则一并清掉
      await db.query(
        `DELETE FROM space_acl WHERE tenant_id = $1 AND principal_id = ANY($2::text[])`,
        [
          TENANT,
          [`group:${GROUP}`, `group:${GROUP2}`, `group:${GROUP2_RENAMED}`],
        ],
      );
      for (const id of createdUsers) {
        const status = await kc("DELETE", `/users/${id}`);
        if (status >= 300 && status !== 404)
          failed.push(`user ${id}: ${status}`);
      }
      if (db) {
        const docs = createdDocs.length > 0 ? createdDocs : ["doc:none"];
        // 上传用例入队的扫描任务必须一起清掉：文档删了之后这些任务永远不可能成功，
        // 留在共享的 job 表里会被同一轮里后面的用例文件（同一个执行器）认领，
        // 白占它们有限的处理批次
        await db.query(
          `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2::text[])`,
          [TENANT, docs],
        );
        await db.query(
          `DELETE FROM outbox WHERE tenant_id = $1
             AND (aggregate_id = ANY($2::text[])
                  OR split_part(aggregate_id, '/', 1) = ANY($2::text[]))`,
          [TENANT, docs],
        );
        await db.query(
          `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
          [TENANT, docs],
        );
        await db.query(
          `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
          [TENANT, docs],
        );
        await db.query(
          `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
          [TENANT, docs],
        );
        await db.query(
          `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = ANY($2::text[])`,
          [TENANT, docs],
        );
        if (createdSpaces.length > 0) {
          await db.query(
            `DELETE FROM space WHERE tenant_id = $1 AND space_id = ANY($2::text[])`,
            [TENANT, createdSpaces],
          );
        }
        await db.end();
        await pool.end();
      }
      if (failed.length > 0) {
        throw new Error(
          `Keycloak 清理失败（realm 里会留下测试身份，需手工删除）: ${failed.join(", ")}`,
        );
      }
    });

    it("默认空间：每个租户恰好一个，新文档默认落在其中", async () => {
      const spaces = await api("GET", "/spaces", tokens.admin);
      expect(spaces.status).toBe(200);
      const defaults = (spaces.body.items as SpaceView[]).filter(
        (s) => s.is_default,
      );
      expect(defaults).toHaveLength(1);
      expect(defaults[0]!.space_id).toBe(DEFAULT_SPACE_ID);
      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docDefault1],
      });
      expect(lookup.body.items![0]).toMatchObject({
        doc_id: docDefault1,
        exists: true,
        space_id: DEFAULT_SPACE_ID,
        inherited: [],
      });
      // 默认空间没有任何规则：存量文档的有效规则 = 文档自己的规则
      expect(
        await access(tokens.alice, docDefault1).then((r) => r.statusCode),
      ).toBe(403);
    });

    it("空间隔离：没有空间 allow 也没有文档级 allow 的用户，列表 / 详情 / 访问检查全部拒绝", async () => {
      // 此时 open 空间还没有任何规则
      expect((await access(userToken, docOpen1)).statusCode).toBe(403);
      expect((await access(userToken, docClosed1)).statusCode).toBe(403);
      const detail = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(docOpen1)}`,
        headers: auth(userToken),
      });
      expect(detail.statusCode).toBe(404);
      const ids = await listedDocIds(userToken);
      expect(ids).not.toContain(docOpen1);
      expect(ids).not.toContain(docClosed1);
    });

    it("空间 allow → 成员立即看得到空间内全部文档（PDP 不等事件）", async () => {
      const res = await setSpaceAcl(open.space_id, [
        {
          principal_type: "group",
          principal_id: GROUP_PRINCIPAL,
          effect: "allow",
        },
      ]);
      expect(res).toMatchObject({ count: 1, affected_docs: 2 });
      expect(res.bumped).toBeGreaterThan(0);
      expect((await access(userToken, docOpen1)).statusCode).toBe(200);
      expect((await access(userToken, docOpen2)).statusCode).toBe(200);
      const detail = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(docOpen1)}`,
        headers: auth(userToken),
      });
      expect(detail.statusCode).toBe(200);
      expect((detail.json() as Body).space_id).toBe(open.space_id);
      expect((detail.json() as Body).space_name).toBe(open.name);
      const ids = await listedDocIds(userToken);
      expect(ids).toContain(docOpen1);
      expect(ids).toContain(docOpen2);
      // 非成员仍然看不到
      expect((await access(tokens.bob, docOpen1)).statusCode).toBe(403);
      expect((await access(tokens.alice, docOpen1)).statusCode).toBe(403);
    });

    it("空间级 deny 覆盖文档级 allow", async () => {
      // 同一层里一个主体只能有一条规则（唯一约束），跨层覆盖才是要验的东西：
      // 空间对「组」deny，文档对「用户」allow
      await setSpaceAcl(denied.space_id, [
        {
          principal_type: "group",
          principal_id: GROUP_PRINCIPAL,
          effect: "deny",
        },
      ]);
      // 同一规则集里给同一主体写两条 → 400，而不是撞唯一约束变成 500
      const duplicate = await api(
        "PUT",
        `/spaces/${denied.space_id}/acl`,
        tokens.admin,
        {
          entries: [
            {
              principal_type: "group",
              principal_id: GROUP_PRINCIPAL,
              effect: "allow",
            },
            {
              principal_type: "group",
              principal_id: GROUP_PRINCIPAL,
              effect: "deny",
            },
          ],
        },
      );
      expect(duplicate.status).toBe(400);
      // 给用户一条文档级 allow：空间级 deny 仍然生效
      await setDocAcl(docDenied1, [
        {
          principal_type: "user",
          principal_id: `user:${userId}`,
          effect: "allow",
        },
      ]);
      expect((await access(userToken, docDenied1)).statusCode).toBe(403);
      const ids = await listedDocIds(userToken);
      expect(ids).not.toContain(docDenied1);
    });

    it("文档级 deny 覆盖空间级 allow", async () => {
      await setDocAcl(docOpen2, [
        {
          principal_type: "user",
          principal_id: `user:${userId}`,
          effect: "deny",
        },
      ]);
      expect((await access(userToken, docOpen2)).statusCode).toBe(403);
      // 同空间的另一篇不受影响
      expect((await access(userToken, docOpen1)).statusCode).toBe(200);
      await setDocAcl(docOpen2, []);
      expect((await access(userToken, docOpen2)).statusCode).toBe(200);
    });

    it("空间规则变更后 PDP 立即生效；acl.replaced 与规则同事务写入", async () => {
      // 撤销空间 allow：立即不可见
      const countEvents = async () =>
        (
          await db.query(
            `SELECT count(*)::int AS n FROM outbox
              WHERE tenant_id = $1 AND event_type = 'acl.replaced'
                AND aggregate_type = 'source_document'
                AND aggregate_id = ANY($2::text[])
                AND payload->>'reason' = 'space_acl'`,
            [TENANT, [docOpen1, docOpen2]],
          )
        ).rows[0].n as number;
      const before = await countEvents();
      const removed = await setSpaceAcl(open.space_id, []);
      expect(removed.affected_docs).toBe(2);
      expect((await access(userToken, docOpen1)).statusCode).toBe(403);
      // 空间里有两篇文档 → 这次变更写了两条事件，与规则同事务提交
      expect((await countEvents()) - before).toBe(2);
      // 不在空间里的文档没有被动到
      const untouched = await db.query(
        `SELECT count(*)::int AS n FROM outbox
          WHERE tenant_id = $1 AND event_type = 'acl.replaced'
            AND aggregate_id = $2 AND payload->>'reason' = 'space_acl'`,
        [TENANT, docClosed1],
      );
      expect(untouched.rows[0].n).toBe(0);
      // 恢复：立即可见
      await setSpaceAcl(open.space_id, [
        {
          principal_type: "group",
          principal_id: GROUP_PRINCIPAL,
          effect: "allow",
        },
      ]);
      expect((await access(userToken, docOpen1)).statusCode).toBe(200);
    });

    it("非管理员可见的空间 = 默认空间 + 对其有 allow 且无 deny 的空间", async () => {
      const mine = await api("GET", "/spaces", userToken);
      expect(mine.status).toBe(200);
      const ids = (mine.body.items as SpaceView[])
        .map((s) => s.space_id)
        .sort();
      expect(ids).toEqual([DEFAULT_SPACE_ID, open.space_id].sort());
      // denied 空间对组是 deny → 不可见；closed 空间没有规则 → 不可见
      expect(ids).not.toContain(denied.space_id);
      // alice 不在组里：只看得到默认空间
      const alice = await api("GET", "/spaces", tokens.alice);
      expect((alice.body.items as SpaceView[]).map((s) => s.space_id)).toEqual([
        DEFAULT_SPACE_ID,
      ]);
      // 管理员看得到本租户全部空间
      const admin = await api("GET", "/spaces", tokens.admin);
      const adminIds = (admin.body.items as SpaceView[]).map((s) => s.space_id);
      for (const s of [open, closed, denied]) {
        expect(adminIds).toContain(s.space_id);
      }
    });

    it("授权矩阵读取：自有规则与继承规则分开返回", async () => {
      await setDocAcl(docOpen1, [
        {
          principal_type: "user",
          principal_id: `user:${userId}`,
          effect: "deny",
        },
      ]);
      const lookup = await api("POST", "/admin/acl/lookup", tokens.admin, {
        doc_ids: [docOpen1, docClosed1, docDefault1],
      });
      type Item = Record<string, unknown> & {
        own: AclRule[];
        inherited: AclRule[];
      };
      const items = lookup.body.items as Item[];
      expect(items).toHaveLength(3);
      const o = items[0]!;
      const c = items[1]!;
      const d = items[2]!;
      expect(o.own).toEqual([
        {
          principal_type: "user",
          principal_id: `user:${userId}`,
          effect: "deny",
          security_domain: null,
        },
      ]);
      expect(o.inherited).toEqual([
        {
          principal_type: "group",
          principal_id: GROUP_PRINCIPAL,
          effect: "allow",
          security_domain: null,
        },
      ]);
      expect(c.inherited).toEqual([]);
      expect(d.space_id).toBe(DEFAULT_SPACE_ID);
      await setDocAcl(docOpen1, []);
    });

    it("上传写权限：非管理员只能传到默认空间或被授权的空间；不通过则不建档", async () => {
      const user = await principalOf(userToken);
      const admin = await principalOf(tokens.admin);

      const toDefault = await uploadAs(user, `doc:sp-up-d-${tag}`, undefined);
      expect(toDefault).toEqual({ ok: true, space_id: DEFAULT_SPACE_ID });
      const toOpen = await uploadAs(user, `doc:sp-up-o-${tag}`, open.space_id);
      expect(toOpen).toEqual({ ok: true, space_id: open.space_id });
      for (const [label, spaceId] of [
        ["closed", closed.space_id],
        ["denied", denied.space_id],
        ["nonexistent", "sp-no-such-space"],
      ] as const) {
        const docId = `doc:sp-up-x-${label}-${tag}`;
        const res = await uploadAs(user, docId, spaceId);
        if (res.ok) throw new Error(`${label}: 应当被拒绝，却上传成功`);
        expect(res.error.statusCode, label).toBe(
          label === "nonexistent" ? 404 : 403,
        );
        // 不通过则整个事务回滚：文档没有被建出来
        const left = await db.query(
          `SELECT 1 FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
          [TENANT, docId],
        );
        expect(left.rowCount, label).toBe(0);
      }
      const badFormat = await uploadAs(
        user,
        `doc:sp-up-bad-${tag}`,
        "Bad Space!",
      );
      expect(badFormat.ok).toBe(false);
      if (badFormat.ok) throw new Error("非法 space_id 不应上传成功");
      expect(badFormat.error.statusCode).toBe(400);

      // 管理员可传到本租户任意空间
      const adminClosed = await uploadAs(
        admin,
        `doc:sp-up-admin-${tag}`,
        closed.space_id,
      );
      expect(adminClosed).toEqual({ ok: true, space_id: closed.space_id });
    });

    it("给既有文档追加版本：不改空间归属，也不受目标空间写权限影响", async () => {
      const user = await principalOf(userToken);
      const docId = `doc:sp-up-append-${tag}`;
      // 用户在 open 空间建了自己的文档（owner allow + 空间 allow）
      const first = await uploadAs(user, docId, open.space_id, "v1");
      expect(first).toEqual({ ok: true, space_id: open.space_id });
      // 管理员把它移到用户没有写权限的 closed 空间
      const moved = await api(
        "PATCH",
        `/documents/${encodeURIComponent(docId)}/space`,
        tokens.admin,
        { space_id: closed.space_id },
      );
      expect(moved.status).toBe(200);
      // 用户仍看得到（owner allow），追加版本成功，空间仍是 closed
      expect((await access(userToken, docId)).statusCode).toBe(200);
      const second = await uploadAs(user, docId, undefined, "v2");
      expect(second).toEqual({ ok: true, space_id: closed.space_id });
      // 请求里指定的空间对既有文档无效
      const third = await uploadAs(user, docId, open.space_id, "v3");
      expect(third).toEqual({ ok: true, space_id: closed.space_id });
    });

    it("文档移动空间：可见面随之变化，同事务发 acl.replaced，落审计", async () => {
      const docId = `doc:sp-move-${tag}`;
      await createDoc(docId);
      expect((await access(userToken, docId)).statusCode).toBe(403);
      const inRes = await api(
        "PATCH",
        `/documents/${encodeURIComponent(docId)}/space`,
        tokens.admin,
        { space_id: open.space_id },
      );
      expect(inRes.status).toBe(200);
      expect(inRes.body).toMatchObject({
        doc_id: docId,
        from_space_id: DEFAULT_SPACE_ID,
        space_id: open.space_id,
      });
      expect((await access(userToken, docId)).statusCode).toBe(200);
      const outRes = await api(
        "PATCH",
        `/documents/${encodeURIComponent(docId)}/space`,
        tokens.admin,
        { space_id: DEFAULT_SPACE_ID },
      );
      expect(outRes.status).toBe(200);
      expect((await access(userToken, docId)).statusCode).toBe(403);
      const { rows } = await db.query(
        `SELECT payload->>'reason' AS reason FROM outbox
          WHERE tenant_id = $1 AND event_type = 'acl.replaced' AND aggregate_id = $2`,
        [TENANT, docId],
      );
      expect(rows.map((r) => r.reason)).toEqual([
        "document_moved",
        "document_moved",
      ]);
      // 同一次移动到同一个空间：无变化，不发事件
      const same = await api(
        "PATCH",
        `/documents/${encodeURIComponent(docId)}/space`,
        tokens.admin,
        { space_id: DEFAULT_SPACE_ID },
      );
      expect(same.status).toBe(200);
      const after = await db.query(
        `SELECT count(*)::int AS n FROM outbox
          WHERE tenant_id = $1 AND event_type = 'acl.replaced' AND aggregate_id = $2`,
        [TENANT, docId],
      );
      expect(after.rows[0].n).toBe(2);
    });

    it("空间 CRUD 约束", async () => {
      // 重名 → 409
      const dup = await api("POST", "/spaces", tokens.admin, {
        name: open.name,
      });
      expect(dup.status).toBe(409);
      // 改名与改描述
      const renamed = await api(
        "PATCH",
        `/spaces/${open.space_id}`,
        tokens.admin,
        { description: "用于空间用例" },
      );
      expect(renamed.status).toBe(200);
      expect(renamed.body.space!.description).toBe("用于空间用例");
      // 默认空间不可改名、不可删除
      const defRename = await api(
        "PATCH",
        `/spaces/${DEFAULT_SPACE_ID}`,
        tokens.admin,
        {
          name: "别的名字",
        },
      );
      expect(defRename.status).toBe(400);
      const defDelete = await api(
        "DELETE",
        `/spaces/${DEFAULT_SPACE_ID}`,
        tokens.admin,
      );
      expect(defDelete.status).toBe(400);
      // 非空空间不可删
      const nonEmpty = await api(
        "DELETE",
        `/spaces/${open.space_id}`,
        tokens.admin,
      );
      expect(nonEmpty.status).toBe(409);
      // 空空间可删
      const scratch = await createSpace(`空间-待删-${tag}`);
      const del = await api(
        "DELETE",
        `/spaces/${scratch.space_id}`,
        tokens.admin,
      );
      expect(del.status).toBe(200);
      const gone = await api(
        "GET",
        `/spaces/${scratch.space_id}/acl`,
        tokens.admin,
      );
      expect(gone.status).toBe(404);
      // 非管理员不能建空间、不能改空间规则
      const forbidden = await api("POST", "/spaces", userToken, { name: "x" });
      expect(forbidden.status).toBe(403);
      const forbiddenAcl = await api(
        "PUT",
        `/spaces/${open.space_id}/acl`,
        userToken,
        { entries: [] },
      );
      expect(forbiddenAcl.status).toBe(403);
      // tenant 级规则只能指回本租户
      const badTenant = await api(
        "PUT",
        `/spaces/${open.space_id}/acl`,
        tokens.admin,
        {
          entries: [
            {
              principal_type: "tenant",
              principal_id: "tenant:b",
              effect: "allow",
            },
          ],
        },
      );
      expect(badTenant.status).toBe(400);
      // 非法名称
      const badName = await api("POST", "/spaces", tokens.admin, {
        name: "   ",
      });
      expect(badName.status).toBe(400);
    });

    it("跨租户：tenant:b 管理员看不到、改不了 tenant:a 的空间，反之亦然", async () => {
      const listB = await api("GET", "/spaces", tokens.adminB);
      const idsB = (listB.body.items as SpaceView[]).map((s) => s.space_id);
      expect(idsB).not.toContain(open.space_id);
      expect(idsB).toContain(DEFAULT_SPACE_ID);
      for (const [method, url, payload] of [
        ["GET", `/spaces/${open.space_id}/acl`, undefined],
        ["PUT", `/spaces/${open.space_id}/acl`, { entries: [] }],
        ["PATCH", `/spaces/${open.space_id}`, { name: "被改" }],
        ["DELETE", `/spaces/${open.space_id}`, undefined],
        [
          "PATCH",
          `/documents/${encodeURIComponent(docOpen1)}/space`,
          { space_id: DEFAULT_SPACE_ID },
        ],
      ] as const) {
        const res = await api(
          method,
          url,
          tokens.adminB,
          payload as Record<string, unknown> | undefined,
        );
        expect(res.status, `admin-b → ${method} ${url}`).toBe(404);
        expect(res.body.error!.code).toBe("not_found");
      }
      // 各租户的默认空间 ID 相同，但寻址永远落在调用方自己的租户：tenant:b 管理员给
      // default 设的规则，不会出现在 tenant:a 的 default 上。
      // 这一段改的是 tenant:b 的默认空间（里面只有一篇测试文档），不碰 tenant:a 的：
      // 规则整体替换会对空间内每篇文档发一条重算事件，在 tenant:a 上做就是全部存量文档，
      // 这些事件会被同一轮里后面的用例文件认领成重算任务，挤占它们有限的处理批次。
      // 原有规则先读出来、结束后原样放回——不假设默认空间上没有规则。
      const beforeB = await api(
        "GET",
        `/spaces/${DEFAULT_SPACE_ID}/acl`,
        tokens.adminB,
      );
      expect(beforeB.status).toBe(200);
      const originalB = beforeB.body.acl as AclRule[];
      const marker = (
        await db.query<{ id: string }>(
          `SELECT coalesce(max(id), 0)::text AS id FROM outbox WHERE tenant_id = 'tenant:b'`,
        )
      ).rows[0]!.id;
      const probeRule = {
        principal_type: "group",
        principal_id: GROUP_PRINCIPAL,
        effect: "allow",
      };
      try {
        const put = await api(
          "PUT",
          `/spaces/${DEFAULT_SPACE_ID}/acl`,
          tokens.adminB,
          {
            entries: [...originalB, probeRule],
          },
        );
        expect(put.status).toBe(200);
        const defaultA = await api(
          "GET",
          `/spaces/${DEFAULT_SPACE_ID}/acl`,
          tokens.admin,
        );
        expect(defaultA.status).toBe(200);
        expect(
          (defaultA.body.acl as AclRule[]).map((r) => r.principal_id),
        ).not.toContain(GROUP_PRINCIPAL);
        const defaultB = await api(
          "GET",
          `/spaces/${DEFAULT_SPACE_ID}/acl`,
          tokens.adminB,
        );
        expect(defaultB.status).toBe(200);
        expect(
          (defaultB.body.acl as AclRule[]).map((r) => r.principal_id),
        ).toContain(GROUP_PRINCIPAL);
      } finally {
        const restored = await api(
          "PUT",
          `/spaces/${DEFAULT_SPACE_ID}/acl`,
          tokens.adminB,
          { entries: originalB },
        );
        expect(restored.status).toBe(200);
        // 规则加了又原样放回，净变化为零：这次试探产生的重算事件没有要收敛的东西，直接清掉
        await db.query(
          `DELETE FROM outbox
            WHERE tenant_id = 'tenant:b' AND id > $1::bigint
              AND event_type = 'acl.replaced' AND payload->>'reason' = 'space_acl'`,
          [marker],
        );
      }
      // tenant:a 管理员移不动别的租户的文档（在本租户里查不到 → 404）
      const crossDoc = await api(
        "PATCH",
        `/documents/${encodeURIComponent("doc:tenant-b-only")}/space`,
        tokens.admin,
        { space_id: DEFAULT_SPACE_ID },
      );
      expect(crossDoc.status).toBe(404);
      // 上面的越权尝试都没有产生效果
      expect((await access(userToken, docOpen1)).statusCode).toBe(200);
      const rules = await api(
        "GET",
        `/spaces/${open.space_id}/acl`,
        tokens.admin,
      );
      expect(rules.body.acl).toEqual([
        {
          principal_type: "group",
          principal_id: GROUP_PRINCIPAL,
          effect: "allow",
          security_domain: null,
        },
      ]);
    });

    it("组改名与删组同步迁移空间级规则", async () => {
      const space = await createSpace(`空间-改名-${tag}`);
      const docId = `doc:sp-ren-${tag}`;
      await createDoc(docId);
      await api(
        "PATCH",
        `/documents/${encodeURIComponent(docId)}/space`,
        tokens.admin,
        {
          space_id: space.space_id,
        },
      );
      await setSpaceAcl(space.space_id, [
        {
          principal_type: "group",
          principal_id: `group:${GROUP2}`,
          effect: "allow",
        },
      ]);
      // 建第二个组并把用例用户拉进去
      const g2 = await api("POST", "/admin/identity/groups", tokens.admin, {
        name: GROUP2,
      });
      expect(g2.status).toBe(201);
      group2Id = g2.body.group!.id;
      createdGroups.push(group2Id);
      const joined = await api(
        "PUT",
        `/admin/identity/groups/${group2Id}/members`,
        tokens.admin,
        { user_ids: [userId] },
      );
      expect(joined.status).toBe(200);
      userToken = await loginAfterFence(joined.body.effect!.token_not_before);
      expect((await access(userToken, docId)).statusCode).toBe(200);

      const renamed = await api(
        "PATCH",
        `/admin/identity/groups/${group2Id}`,
        tokens.admin,
        { name: GROUP2_RENAMED },
      );
      expect(renamed.status).toBe(200);
      expect(renamed.body.acl_docs).toBe(1);
      const rules = await api(
        "GET",
        `/spaces/${space.space_id}/acl`,
        tokens.admin,
      );
      expect(rules.body.acl).toEqual([
        {
          principal_type: "group",
          principal_id: `group:${GROUP2_RENAMED}`,
          effect: "allow",
          security_domain: null,
        },
      ]);
      userToken = await loginAfterFence(renamed.body.effect!.token_not_before);
      expect((await access(userToken, docId)).statusCode).toBe(200);

      // 删组：先移出成员，再删 → 空间规则随之清理。
      // 移出成员会让该用户之前的登录凭证失效（身份变更栅栏），所以要重新登录再断言
      const left = await api(
        "PUT",
        `/admin/identity/groups/${group2Id}/members`,
        tokens.admin,
        {
          user_ids: [],
        },
      );
      expect(left.status).toBe(200);
      userToken = await loginAfterFence(left.body.effect!.token_not_before);
      const removed = await api(
        "DELETE",
        `/admin/identity/groups/${group2Id}`,
        tokens.admin,
      );
      expect(removed.status).toBe(200);
      expect(removed.body.acl_docs).toBe(1);
      const cleared = await api(
        "GET",
        `/spaces/${space.space_id}/acl`,
        tokens.admin,
      );
      expect(cleared.body.acl).toEqual([]);
      expect((await access(userToken, docId)).statusCode).toBe(403);
    });

    it("审计：空间与移动类动作可查到，只记 id 与原因码", async () => {
      // 审计表是整个租户共享、只追加的：E2E 的固定文档、管理员在界面上的操作都在里面。
      // 只看本文件创建的空间与文档，不假设时间窗口里只有自己
      const { rows } = await db.query(
        `SELECT action, resource_type, resource_id, decision, principal_id
           FROM security_audit_log
          WHERE tenant_id = $1 AND action = ANY($2::text[])
            AND ((resource_type = 'space' AND resource_id = ANY($3::text[]))
                 OR (resource_type = 'document' AND resource_id = ANY($4::text[])))
          ORDER BY id`,
        [
          TENANT,
          [
            "space.created",
            "space.acl.replaced",
            "document.moved",
            "space.deleted",
          ],
          createdSpaces,
          createdDocs,
        ],
      );
      const actions = new Set(rows.map((r) => r.action));
      expect(actions).toEqual(
        new Set([
          "space.created",
          "space.acl.replaced",
          "document.moved",
          "space.deleted",
        ]),
      );
      expect(new Set(rows.map((r) => r.principal_id))).toEqual(
        new Set(["user:user-admin"]),
      );
      const moved = rows.find((r) => r.action === "document.moved");
      expect(moved).toMatchObject({ resource_type: "document" });
      expect(createdDocs).toContain(String(moved!.resource_id));
      const serialized = JSON.stringify(rows);
      for (const secret of [USER, "空间用例", `${USER}@kb.local`]) {
        expect(serialized.includes(secret)).toBe(false);
      }
    });
  },
);
