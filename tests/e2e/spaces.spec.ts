/**
 * 空间模型 E2E（产品化 P0-2，ADR-0007；串行；全部真实服务，不 mock 权限）。
 *
 * 演练路线图 P0-2 的验收全流程，被测行为走 UI，admin API 只用于准备与清理：
 *   成员看不到文档 → 新建空间（UI）→ 在空间上给用户组授权（UI）→ 把文档移进空间（UI）
 *   → 授权矩阵里该文档对组显示「继承允许」（UI）→ 成员在文档库看得到，并带空间名
 *   → 空间改成拒绝（UI）→ 文档级的允许也救不回来（拒绝优先）→ 成员立即看不到
 *   → 成员被授权后可上传到该空间（UI 选空间）；撤权后上传表单不再提供这个空间
 *   → 删除空间：非空时拒绝，清空后可删（UI）。
 *
 * 空间、用户组、用户、文档都用固定名，跨次运行复用：空间在结束时删除（下次仍经 UI 新建），
 * 组在结束时删除，用户留着下次重置密码复用（控制台不提供用户硬删除，ADR-0006 §7）。
 */
import {
  expect,
  request,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { fixtureDoc, login, loginAs } from "./helpers";

const SPACE_NAME = "e2e-spaces-qa";
const GROUP = "e2e-spaces-group";
const USER = "e2e-spaces-user";
const DOC = "doc:e2e-spaces";
const TENANT = "tenant:a";
const API = process.env["E2E_API_URL"] ?? "http://localhost:8080";
const KC_TOKEN = process.env["E2E_KEYCLOAK_URL"] ?? "http://localhost:8081";

test.describe.configure({ mode: "serial" });

let api: APIRequestContext;
let groupId = "";
let userId = "";
let password = "";
let spaceId = "";
/** 本次运行里经 UI 上传进空间的文档：清理时删除并移回默认空间 */
const uploadedDocs: string[] = [];

/** admin API 令牌（数据准备/清理用；被测行为仍全部走 UI） */
async function adminApi(): Promise<APIRequestContext> {
  const tokenRes = await request.newContext().then((ctx) =>
    ctx.post(`${KC_TOKEN}/realms/kb-local/protocol/openid-connect/token`, {
      form: {
        grant_type: "password",
        client_id: "kb-test",
        username: "admin",
        password: "admin-local-dev",
      },
    }),
  );
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return await request.newContext({
    baseURL: API,
    extraHTTPHeaders: { authorization: `Bearer ${access_token}` },
  });
}

interface SpaceItem {
  space_id: string;
  name: string;
}

/** 把一个空间清空（文档全部移回默认空间）——删除空间的前置条件 */
async function drainSpace(id: string): Promise<void> {
  const docs = (await (
    await api.get(`/documents?space_id=${encodeURIComponent(id)}&limit=200`)
  ).json()) as { items: { doc_id: string }[] };
  for (const d of docs.items) {
    const res = await api.patch(
      `/documents/${encodeURIComponent(d.doc_id)}/space`,
      { data: { space_id: "default" } },
    );
    expect(res.status(), `移出文档 ${d.doc_id}`).toBe(200);
  }
}

test.beforeAll(async () => {
  api = await adminApi();
  // 清理上次中断的残留：同名空间若还在，清空并删除（本次会经 UI 重建）
  const spaces = (await (await api.get("/spaces")).json()) as {
    items: SpaceItem[];
  };
  const stale = spaces.items.find((s) => s.name === SPACE_NAME);
  if (stale) {
    expect(
      (
        await api.put(`/spaces/${encodeURIComponent(stale.space_id)}/acl`, {
          data: { entries: [] },
        })
      ).status(),
    ).toBe(200);
    await drainSpace(stale.space_id);
    expect(
      (
        await api.delete(`/spaces/${encodeURIComponent(stale.space_id)}`)
      ).status(),
    ).toBe(200);
  }
  // 固定文档资源：存在、在默认空间、没有任何文档级规则——可见性只来自空间继承
  expect(
    (
      await api.post("/admin/resources", {
        data: { tenant_id: TENANT, doc_id: DOC },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await api.patch(`/documents/${encodeURIComponent(DOC)}/space`, {
        data: { space_id: "default" },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await api.put(`/documents/${encodeURIComponent(DOC)}/acl`, {
        data: { entries: [] },
      })
    ).status(),
  ).toBe(200);

  // 用户组：不存在就建
  const groups = (await (
    await api.get(`/admin/identity/groups?search=${encodeURIComponent(GROUP)}`)
  ).json()) as { items: { id: string; name: string }[] };
  const found = groups.items.find((g) => g.name === GROUP);
  if (found) {
    groupId = found.id;
  } else {
    const res = await api.post("/admin/identity/groups", {
      data: { name: GROUP },
    });
    expect(res.status()).toBe(201);
    groupId = ((await res.json()) as { group: { id: string } }).group.id;
  }

  // 用户：不存在就新建并取初始密码；已存在（上次运行留下的）就重置密码
  const users = (await (
    await api.get(`/admin/identity/users?search=${encodeURIComponent(USER)}`)
  ).json()) as { items: { id: string; username: string; enabled: boolean }[] };
  const user = users.items.find((u) => u.username === USER);
  if (!user) {
    const res = await api.post("/admin/identity/users", {
      data: {
        username: USER,
        first_name: "空间",
        last_name: "端到端",
        email: `${USER}@kb.local`,
      },
    });
    expect(res.status()).toBe(201);
    const body = (await res.json()) as {
      user: { id: string };
      initial_password: string;
    };
    userId = body.user.id;
    password = body.initial_password;
  } else {
    userId = user.id;
    if (!user.enabled) {
      expect(
        (await api.post(`/admin/identity/users/${userId}/enable`)).status(),
      ).toBe(200);
    }
    const res = await api.post(
      `/admin/identity/users/${userId}/reset-password`,
    );
    expect(res.status()).toBe(200);
    password = ((await res.json()) as { password: string }).password;
  }

  // 拉人入组：空间授权按组继承，成员身份来自这里
  const added = await api.put(
    `/admin/identity/groups/${encodeURIComponent(groupId)}/members`,
    { data: { user_ids: [userId] } },
  );
  expect(added.status()).toBe(200);
  // 身份变更栅栏：变更所在的那一秒内签发的登录凭证也会被拒（fail closed）。
  // 等过这一秒，后面经登录页签发的凭证才在栅栏之后
  await new Promise((r) => setTimeout(r, 1300));
});

test.afterAll(async () => {
  // 还原：文档规则清空、移回默认空间；本次上传的文档删除后也移回默认空间
  // （已删除的文档行仍在，占着指向空间的外键）；空间删除；组清空成员后删除（用户保留）
  await api.put(`/documents/${encodeURIComponent(DOC)}/acl`, {
    data: { entries: [] },
  });
  await api.patch(`/documents/${encodeURIComponent(DOC)}/space`, {
    data: { space_id: "default" },
  });
  for (const id of uploadedDocs) {
    await api.delete(`/documents/${encodeURIComponent(id)}`, {
      data: { reason: "E2E 清理" },
    });
    await api.patch(`/documents/${encodeURIComponent(id)}/space`, {
      data: { space_id: "default" },
    });
  }
  if (spaceId) {
    await drainSpace(spaceId);
    await api.delete(`/spaces/${encodeURIComponent(spaceId)}`);
  }
  if (groupId) {
    await api.put(
      `/admin/identity/groups/${encodeURIComponent(groupId)}/members`,
      {
        data: { user_ids: [] },
      },
    );
    await api.delete(`/admin/identity/groups/${encodeURIComponent(groupId)}`);
  }
  await api.dispose();
});

/** 新开一个以组成员身份登录的页面 */
async function memberPage(browser: NonNullable<Page["browser"]>): Promise<{
  ctx: Awaited<ReturnType<typeof browser.newContext>>;
  page: Page;
}> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await loginAs(page, USER, password);
  return { ctx, page };
}

test("新建空间 → 空间级授权 → 文档移入空间 → 成员可见且带空间名", async ({
  page,
  browser,
}) => {
  // 授权前：成员看不到这篇文档（没有任何规则）
  const member = await memberPage(browser);
  await member.page.goto("/documents");
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(0);
  // 普通用户看不到管理入口
  await expect(member.page.locator(".nav-links")).not.toContainText("空间管理");

  await login(page, "admin");
  await expect(page.locator(".nav-links")).toContainText("空间管理");
  await page.goto("/admin/spaces");
  await expect(page.getByRole("heading", { name: "空间管理" })).toBeVisible();
  // 默认空间：带「默认」标记，不可删除
  const defaultRow = page.locator('tr[data-space-id="default"]');
  await expect(defaultRow).toContainText("默认空间");
  await expect(defaultRow).toContainText("默认");
  await expect(defaultRow.getByRole("button", { name: "删除" })).toBeDisabled();

  // 新建空间
  await page.getByLabel("新空间名称").fill(SPACE_NAME);
  await page.getByLabel("新空间描述").fill("端到端用：按空间批量授权");
  await page.getByRole("button", { name: "新建空间" }).click();
  await expect(page.locator(".alert.ok")).toContainText("已创建空间");
  const row = page.locator("tbody tr", { hasText: SPACE_NAME }).first();
  await expect(row).toContainText("端到端用：按空间批量授权");
  spaceId = (await row.getAttribute("data-space-id"))!;

  // 空间级授权：给用户组「允许」
  await row.getByRole("button", { name: "管理" }).click();
  const panel = page.locator(".idm-subcard");
  await expect(panel).toContainText("暂无规则");
  await panel.getByRole("button", { name: "添加规则" }).click();
  const ruleRow = panel.locator("tbody tr").last();
  await ruleRow.getByLabel("规则 1 的主体类型").selectOption("group");
  await ruleRow
    .getByLabel("规则 1 的主体", { exact: true })
    .fill(`group:${GROUP}`);
  await panel.getByRole("button", { name: "保存空间授权" }).click();
  await expect(page.locator(".alert.ok")).toContainText("已保存空间");
  await expect(page.locator(".alert.ok")).toContainText("空间内目前没有文档");

  // 把文档移进空间（文档治理面板）
  await page.goto(`/admin?doc=${encodeURIComponent(DOC)}`);
  await page.locator("#doc-move-space").selectOption(SPACE_NAME);
  await page.getByRole("button", { name: "移动到该空间" }).click();
  await expect(page.locator(".alert.info").first()).toContainText(
    `文档已移到空间「${SPACE_NAME}」`,
  );
  // 文档治理面板：继承自空间的规则只读列出
  await expect(page.locator(".sp-inherit-note")).toContainText(
    `继承自空间「${SPACE_NAME}」的规则（只读`,
  );
  await expect(page.locator(".sp-inherit-note")).toContainText(
    `group:${GROUP}`,
  );

  // 授权矩阵：文档自己的规则是「—」，下方标出从空间继承的允许
  await page.goto("/admin/access");
  await page.getByLabel("按空间筛选").selectOption(SPACE_NAME);
  await expect(page.locator("tbody tr", { hasText: DOC })).toHaveCount(1);
  const cell = page.getByLabel(`${DOC} 对 ${GROUP} 的授权`);
  await expect(cell).toHaveValue("none");
  await expect(page.locator(".mx-inherit.allow")).toHaveText("继承允许");
  await expect(page.locator("tbody tr", { hasText: DOC })).toContainText(
    `空间 ${SPACE_NAME}`,
  );

  // 成员：列表里看得到，行里带空间名；按空间筛选筛得到；详情页带空间名
  await member.page.goto("/documents");
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(1);
  await expect(member.page.locator("tbody tr", { hasText: DOC })).toContainText(
    SPACE_NAME,
  );
  await member.page
    .locator("#filter-space")
    .selectOption({ label: SPACE_NAME });
  await member.page.getByRole("button", { name: "筛选" }).click();
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(1);
  await member.page.goto(`/documents/${encodeURIComponent(DOC)}`);
  await expect(member.page.locator(".page-sub")).toContainText(
    `空间 ${SPACE_NAME}`,
  );
  await member.ctx.close();
});

test("空间改成拒绝：文档级的允许也救不回来，成员立即看不到", async ({
  page,
  browser,
}) => {
  // 文档级：直接给成员本人「允许」（准备）
  expect(
    (
      await api.put(`/documents/${encodeURIComponent(DOC)}/acl`, {
        data: {
          entries: [
            {
              principal_type: "user",
              principal_id: `user:${userId}`,
              effect: "allow",
              security_domain: null,
            },
          ],
        },
      })
    ).status(),
  ).toBe(200);
  const member = await memberPage(browser);
  await member.page.goto("/documents");
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(1);

  // 空间级：把用户组改成「拒绝」（UI）
  await login(page, "admin");
  await page.goto("/admin/spaces");
  await page
    .locator("tbody tr", { hasText: SPACE_NAME })
    .first()
    .getByRole("button", { name: "管理" })
    .click();
  await page.getByLabel("规则 1 的效果", { exact: true }).selectOption("deny");
  await page.getByRole("button", { name: "保存空间授权" }).click();
  await expect(page.locator(".alert.ok")).toContainText(
    "空间内 1 篇文档继承新规则",
  );

  // 拒绝优先：空间级拒绝盖过文档级允许。授权判定立即生效，成员无需重新登录
  await member.page.goto("/documents");
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(0);
  await member.page.goto(`/documents/${encodeURIComponent(DOC)}`);
  await expect(member.page.locator(".state-block.error")).toContainText("404");
  await member.ctx.close();

  // 文档治理面板把这条「挑不掉的拒绝」明示出来
  await page.goto(`/admin?doc=${encodeURIComponent(DOC)}`);
  await expect(page.locator(".sp-inherit-note")).toContainText(
    "其中的拒绝优先于上面任何允许",
  );
  // 授权矩阵：文档级「允许」与继承的「拒绝」并存
  await page.goto("/admin/access");
  await page.getByLabel("搜索文档").fill(DOC);
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(page.locator(".mx-inherit.deny")).toHaveText("继承拒绝");
});

test("上传选空间：被授权的成员可上传到该空间；撤权后表单里不再有它", async ({
  page,
  browser,
}) => {
  // 准备：空间规则恢复成对用户组「允许」；文档级规则清空
  expect(
    (
      await api.put(`/spaces/${encodeURIComponent(spaceId)}/acl`, {
        data: {
          entries: [
            {
              principal_type: "group",
              principal_id: `group:${GROUP}`,
              effect: "allow",
              security_domain: null,
            },
          ],
        },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await api.put(`/documents/${encodeURIComponent(DOC)}/acl`, {
        data: { entries: [] },
      })
    ).status(),
  ).toBe(200);

  // 成员上传：表单列出对其授权的空间，选中后上传成功并落在该空间
  const member = await memberPage(browser);
  await member.page.goto("/upload");
  const doc = fixtureDoc();
  await member.page.locator("#upload-file").setInputFiles({
    name: doc.name,
    mimeType: doc.mimeType,
    buffer: doc.buffer,
  });
  await member.page
    .locator("#upload-space")
    .selectOption({ label: SPACE_NAME });
  await member.page.getByRole("button", { name: "上传", exact: true }).click();
  const success = member.page.getByRole("status");
  await expect(success).toContainText("上传成功", { timeout: 60_000 });
  await expect(success).toContainText(`所在空间「${SPACE_NAME}」`);
  const uploadedId = decodeURIComponent(
    (await success.locator("a").getAttribute("href"))!.replace(
      "/documents/",
      "",
    ),
  );
  uploadedDocs.push(uploadedId);

  // 撤权：删掉空间上的规则（UI）
  await login(page, "admin");
  await page.goto("/admin/spaces");
  await page
    .locator("tbody tr", { hasText: SPACE_NAME })
    .first()
    .getByRole("button", { name: "管理" })
    .click();
  await page
    .locator(".idm-subcard tbody tr")
    .first()
    .getByRole("button", { name: "删除" })
    .click();
  await expect(page.locator(".idm-subcard")).toContainText("暂无规则");
  await page.getByRole("button", { name: "保存空间授权" }).click();
  await expect(page.locator(".alert.ok")).toContainText("的 0 条授权规则");

  // 成员刷新上传页：这个空间不再提供，只剩默认空间；文档库里也筛不到它，
  // 只靠空间授权的文档随之不可见。成员自己上传的文档靠上传时的文档级规则仍然可见
  await member.page.goto("/upload");
  await expect(member.page.locator("#upload-space option")).toHaveCount(1);
  await expect(member.page.locator("#upload-space")).toHaveValue("");
  await member.page.goto("/documents");
  await expect(
    member.page.locator("#filter-space option", { hasText: SPACE_NAME }),
  ).toHaveCount(0);
  await expect(member.page.getByRole("link", { name: DOC })).toHaveCount(0);
  await expect(
    member.page.locator(`a[href*="${encodeURIComponent(uploadedId)}"]`),
  ).toHaveCount(1);
  await member.ctx.close();
});

test("删除空间：非空时删除入口不可用并说明原因；清空后可删", async ({
  page,
}) => {
  await login(page, "admin");
  await page.goto("/admin/spaces");
  const row = page.locator("tbody tr", { hasText: SPACE_NAME }).first();
  const docCount = row.locator('a[href^="/documents?space_id="]');
  const del = row.getByRole("button", { name: "删除" });
  await expect(docCount).toHaveText("2");

  // 空间里还有 2 篇文档：删除按钮不可用，悬停说明原因。
  // 服务端对非空空间同样以 409 拒绝（apps/api/test/spaces.test.ts），界面不是唯一的防线
  await expect(del).toBeDisabled();
  await expect(del).toHaveAttribute("title", "空间内仍有文档，请先全部移出");

  // 清空（准备）：文档移回默认空间，上传的文档删除后同样移回
  await drainSpace(spaceId);
  for (const id of uploadedDocs) {
    await api.delete(`/documents/${encodeURIComponent(id)}`, {
      data: { reason: "E2E 清理" },
    });
    await api.patch(`/documents/${encodeURIComponent(id)}/space`, {
      data: { space_id: "default" },
    });
  }
  await page.reload();
  await expect(docCount).toHaveText("0");
  await expect(del).toBeEnabled();

  // 空空间：确认后删除，列表里不再出现
  page.on("dialog", (dialog) => void dialog.accept());
  await del.click();
  await expect(page.locator(".alert.ok")).toContainText("已删除空间");
  await expect(page.locator("tbody tr", { hasText: SPACE_NAME })).toHaveCount(
    0,
  );
  spaceId = "";
});
