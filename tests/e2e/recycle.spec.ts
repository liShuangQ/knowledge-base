/**
 * 回收站 E2E（产品化 P0-3 / ADR-0008；串行；全部真实服务，不 mock 权限）。
 *
 * 演练：管理员在文档治理里删除文档 → 回收站页看到登记（删除人/原因/保留期）→ 点恢复
 * → 提示已恢复、登记状态转为「已恢复」→ 文档详情页重新走管线直到已发布 → 内容重新可见。
 * 普通用户没有回收站入口。
 *
 * 文档经 API 以 alice 身份上传（唯一文件名）；等待发布轮询只认当前步骤高亮与版本徽标
 * （与 main-flow 相同的反作弊判据）。空间与文档在结束时清理。
 */
import {
  expect,
  request,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { login } from "./helpers";

const API = process.env["E2E_API_URL"] ?? "http://localhost:8080";
const KC = process.env["E2E_KEYCLOAK_URL"] ?? "http://localhost:8081";

let api: APIRequestContext;
let aliceApi: APIRequestContext;
let docId = "";
const stamp = Date.now().toString(36);
const NAME = `e2e-recycle-${stamp}.md`;

test.describe.configure({ mode: "serial" });

async function tokenContext(username: string, password: string) {
  const tokenRes = await request.newContext().then((ctx) =>
    ctx.post(`${KC}/realms/kb-local/protocol/openid-connect/token`, {
      form: {
        grant_type: "password",
        client_id: "kb-test",
        username,
        password,
      },
    }),
  );
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return await request.newContext({
    baseURL: API,
    extraHTTPHeaders: { authorization: `Bearer ${access_token}` },
  });
}

const BODY = "# e2e 回收站用例\n\n只用于删除、登记与恢复的端到端验证。\n";

test.beforeAll(async () => {
  api = await tokenContext("admin", "admin-local-dev");
  aliceApi = await tokenContext("alice", "alice-local-dev");
  const res = await aliceApi.post("/documents", {
    multipart: {
      file: {
        name: NAME,
        mimeType: "text/markdown",
        buffer: Buffer.from(BODY),
      },
    },
  });
  expect(res.status()).toBe(201);
  docId = ((await res.json()) as { doc_id: string }).doc_id;
});

test.afterAll(async () => {
  // 文档已在用例中删除/恢复；若恢复未完成，删除并登记一次，清理交给既有删除闭环
  if (docId) {
    await api.delete(`/documents/${encodeURIComponent(docId)}`, {
      data: { reason: "E2E 清理" },
    });
  }
  await api.dispose();
  await aliceApi.dispose();
});

async function logoutLocal(page: Page) {
  await page.getByRole("button", { name: "用户菜单" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  await expect(page).toHaveURL(/\/login/);
}

test("admin 删除文档 → 回收站登记 → 恢复 → 重新发布", async ({ page }) => {
  await login(page, "admin");
  // 删除（文档治理面板）
  await page.goto(`/admin?doc=${encodeURIComponent(docId)}`);
  await expect(page.getByRole("button", { name: "保存 ACL" })).toBeVisible({
    timeout: 30_000,
  });
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "删除文档…" }).click();
  await expect(page.locator(".alert.info").first()).toContainText(
    "文档已删除",
    { timeout: 30_000 },
  );

  // 回收站：登记可见（删除人、原因、保留期至）
  await page.goto("/admin/recycle");
  const row = page.locator("tbody tr", { hasText: docId }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText("user:user-admin");
  await expect(row).toContainText("回收站中");

  // 恢复：提示已恢复，登记状态转为「已恢复」
  await row.getByRole("button", { name: "恢复" }).click();
  await expect(page.locator(".alert.ok")).toContainText("已恢复文档", {
    timeout: 30_000,
  });
  await expect(row).toContainText("已恢复");

  // 文档详情：新版本走完管线直到已发布（alice 授权来自删除时保留的 owner 规则？——
  // 删除时规则保留；owner 规则是 alice 上传时写入的，仍有效）
  await logoutLocal(page);
  await login(page, "alice");
  await page.goto(`/documents/${encodeURIComponent(docId)}`);
  await expect
    .poll(
      async () => {
        await page.reload();
        const current = await page
          .locator(".version-card .step.current")
          .first()
          .textContent()
          .catch(() => null);
        const badges = await page
          .locator(".version-card .version-head .badge")
          .allTextContents();
        return [current ?? "", ...badges].some((t) => t.includes("已发布"));
      },
      { timeout: 240_000, interval: 5_000 },
    )
    .toBeTruthy();
  await expect(page.locator(".alert.ok")).toContainText("当前版本 ver:");
  await logoutLocal(page);
});

test("普通用户没有回收站入口", async ({ page }) => {
  await login(page, "alice");
  await expect(page.locator(".nav-links")).not.toContainText("回收站");
  await page.goto("/admin/recycle");
  await expect(page.locator(".state-block.error")).toContainText("403");
  await logoutLocal(page);
});
