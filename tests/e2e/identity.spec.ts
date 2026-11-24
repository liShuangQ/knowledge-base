/**
 * 身份与权限 + 授权矩阵 E2E（产品化 P0-1，串行；全部真实服务，不 mock 权限）。
 *
 * 演练路线图 P0-1 的验收全流程，被测行为全部走 UI，admin API 只用于准备与清理：
 *   管理入口仅管理员可见 → 建用户组（UI）→ 建用户/重置密码（UI）→ 拉人入组（UI）
 *   → 新用户此刻看不到文档 → 在授权矩阵里给组授权（UI）→ 新用户看得到
 *   → 移出组（UI）→ 新用户旧会话失效、重新登录后看不到。
 *
 * 用户与组用固定名，跨次运行复用：控制台不提供用户硬删除（ADR-0006 §7），
 * 每次新建会在持久化的 realm 里累积。组在结束时删除，用户留着下次重置密码复用。
 */
import {
  expect,
  request,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { login, loginAs } from "./helpers";

const GROUP = "e2e-identity-group";
const USER = "e2e-identity-user";
const DOC = "doc:e2e-identity";
const API = process.env["E2E_API_URL"] ?? "http://localhost:8080";
const KC_TOKEN = process.env["E2E_KEYCLOAK_URL"] ?? "http://localhost:8081";

test.describe.configure({ mode: "serial" });

let api: APIRequestContext;
let password = "";

test.beforeAll(async () => {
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
  const { access_token } = (await tokenRes.json()) as {
    access_token: string;
  };
  api = await request.newContext({
    baseURL: API,
    extraHTTPHeaders: { authorization: `Bearer ${access_token}` },
  });
  // 准备：固定文档资源存在，且从「没有任何授权规则」开始
  expect(
    (
      await api.post("/admin/resources", {
        data: { tenant_id: "tenant:a", doc_id: DOC },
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
  // 清理上次中断的残留：组若还在，先清空成员并删除（本次会经 UI 重建）
  const groups = (await (
    await api.get("/admin/identity/groups?search=e2e-identity")
  ).json()) as {
    items: { id: string; name: string }[];
  };
  for (const g of groups.items.filter((g) => g.name === GROUP)) {
    await api.put(
      `/admin/identity/groups/${encodeURIComponent(g.id)}/members`,
      {
        data: { user_ids: [] },
      },
    );
    const res = await api.delete(
      `/admin/identity/groups/${encodeURIComponent(g.id)}`,
    );
    expect(res.status()).toBe(200);
  }
});

test.afterAll(async () => {
  // 还原：文档规则清空；组清空成员后删除（用户保留，下次复用）
  await api.put(`/documents/${encodeURIComponent(DOC)}/acl`, {
    data: { entries: [] },
  });
  const groups = (await (
    await api.get("/admin/identity/groups?search=e2e-identity")
  ).json()) as {
    items: { id: string; name: string }[];
  };
  for (const g of groups.items.filter((g) => g.name === GROUP)) {
    await api.put(
      `/admin/identity/groups/${encodeURIComponent(g.id)}/members`,
      {
        data: { user_ids: [] },
      },
    );
    await api.delete(`/admin/identity/groups/${encodeURIComponent(g.id)}`);
  }
  await api.dispose();
});

/** 确认框一律接受（重置密码/禁用/移出成员/设为拒绝都会弹确认） */
function acceptDialogs(page: Page) {
  page.on("dialog", (dialog) => void dialog.accept());
}

test("管理入口仅管理员可见；普通用户直达管理页被拒", async ({
  page,
  browser,
}) => {
  await login(page, "admin");
  const nav = page.locator(".nav-links");
  await expect(nav).toContainText("身份与权限");
  await expect(nav).toContainText("授权矩阵");
  await nav.getByRole("link", { name: "身份与权限" }).click();
  await expect(page).toHaveURL(/\/admin\/identity/);
  await expect(page.getByRole("heading", { name: "身份与权限" })).toBeVisible();

  const alice = await browser.newContext().then((ctx) => ctx.newPage());
  await login(alice, "alice");
  await expect(alice.locator(".nav-links")).not.toContainText("身份与权限");
  await expect(alice.locator(".nav-links")).not.toContainText("授权矩阵");
  await alice.goto("/admin/identity");
  // Next 的路由播报器也带 alert 角色：用错误框类名精确定位（同 auth.spec 的做法）
  await expect(alice.locator(".state-block.error")).toContainText("403");
});

test("建用户组 → 建用户（或重置密码）→ 拉人入组", async ({ page }) => {
  acceptDialogs(page);
  await login(page, "admin");
  await page.goto("/admin/identity?tab=groups");
  await page.getByLabel("搜索用户组").fill(GROUP);
  await page.getByRole("button", { name: "搜索" }).click();
  const groupRow = page.locator("tbody tr", { hasText: GROUP }).first();
  if ((await groupRow.count()) === 0) {
    await page.getByLabel("新用户组名称").fill(GROUP);
    await page.getByRole("button", { name: "新建用户组" }).click();
  }
  await expect(page.locator("tbody tr", { hasText: GROUP })).toHaveCount(1);
  await expect(
    page.locator("tbody tr", { hasText: `group:${GROUP}` }),
  ).toHaveCount(1);

  // 用户：不存在就新建并取初始密码；已存在（上次运行留下的）就重置密码
  await page.goto("/admin/identity");
  await page.getByLabel("搜索用户").fill(USER);
  await page.getByRole("button", { name: "搜索" }).click();
  const userRow = page.locator("tbody tr", { hasText: USER }).first();
  if ((await userRow.count()) === 0) {
    await page.getByRole("button", { name: "新建用户" }).click();
    await page.locator("#idm-new-username").fill(USER);
    await page.locator("#idm-new-last").fill("端到端");
    await page.locator("#idm-new-first").fill("身份");
    await page.locator("#idm-new-email").fill(`${USER}@kb.local`);
    await page.getByRole("button", { name: "创建用户" }).click();
  } else {
    // 上次运行若把用户留在了禁用态，先启用
    const enable = userRow.getByRole("button", { name: "启用" });
    if (await enable.isVisible()) await enable.click();
    await page
      .locator("tbody tr", { hasText: USER })
      .first()
      .getByRole("button", { name: "重置密码" })
      .click();
  }
  const reveal = page
    .locator(".alert.warn", { hasText: USER })
    .locator(".mono");
  await expect(reveal).toBeVisible();
  password = (await reveal.textContent()) ?? "";
  expect(password).toMatch(/^Kb-.+9a$/);
  // 只显示一次：隐藏后页面上不再出现
  await page.getByRole("button", { name: "我已转交，隐藏" }).click();
  await expect(page.locator(".alert.warn")).toHaveCount(0);

  // 拉人入组
  await page.goto("/admin/identity?tab=groups");
  await page.getByLabel("搜索用户组").fill(GROUP);
  await page.getByRole("button", { name: "搜索" }).click();
  await page
    .locator("tbody tr", { hasText: GROUP })
    .first()
    .getByRole("button", { name: "成员" })
    .click();
  await page.getByLabel("添加成员").fill(USER);
  await page.locator(".idm-picker button", { hasText: USER }).click();
  const members = page.locator(".idm-subcard table");
  await expect(members.locator("tbody tr", { hasText: USER })).toHaveCount(1);
  // 生效说明：明确告知谁需要重新登录
  await expect(page.locator(".idm-subcard .alert.ok")).toContainText(
    "已即时生效",
  );
});

test("授权前看不到 → 矩阵里给组授权 → 看得到", async ({ page, browser }) => {
  // 先以新用户身份确认：此刻看不到文档
  const userCtx = await browser.newContext();
  const user = await userCtx.newPage();
  await loginAs(user, USER, password);
  await user.goto("/documents");
  await expect(user.getByRole("link", { name: DOC })).toHaveCount(0);

  await login(page, "admin");
  await page.goto("/admin/access");
  await page.getByLabel("搜索文档").fill(DOC);
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(page.locator("tbody tr", { hasText: DOC })).toHaveCount(1);
  const cell = page.getByLabel(`${DOC} 对 ${GROUP} 的授权`);
  await expect(cell).toHaveValue("none");
  await cell.selectOption("allow");
  await expect(page.locator(".alert.ok")).toContainText("已保存");

  // 可见面变化：新用户刷新后看得到
  await user.goto("/documents");
  await expect(user.getByRole("link", { name: DOC })).toHaveCount(1);

  // 撤权：移出组
  await page.goto("/admin/identity?tab=groups");
  acceptDialogs(page);
  await page.getByLabel("搜索用户组").fill(GROUP);
  await page.getByRole("button", { name: "搜索" }).click();
  await page
    .locator("tbody tr", { hasText: GROUP })
    .first()
    .getByRole("button", { name: "成员" })
    .click();
  await page
    .locator(".idm-subcard table tbody tr", { hasText: USER })
    .getByRole("button", { name: "移出" })
    .click();
  await expect(
    page.locator(".idm-subcard table tbody tr", { hasText: USER }),
  ).toHaveCount(0);

  // 传播：新用户的旧会话立即失效（身份变更栅栏 + 会话注销）→ 被引导回登录页
  await user.goto("/documents");
  await expect(user).toHaveURL(/\/login/);
  // 变更所在的那一秒内签发的登录凭证也会被拒（fail closed）：等过这一秒再重新登录
  await page.waitForTimeout(1300);
  await loginAs(user, USER, password);
  await user.goto("/documents");
  // 规则还在（对组的允许），但用户已不在组里 → 匹配不上 → 看不到
  await expect(user.getByRole("link", { name: DOC })).toHaveCount(0);
  await userCtx.close();
});
