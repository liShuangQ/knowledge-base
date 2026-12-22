/**
 * 认证与权限上下文（真实 Keycloak）：
 * - 登录成功后导航展示当前用户/租户/组上下文
 * - 错误密码有明确错误态、不进入应用
 * - 会话缺失访问受保护页 → 统一 401 引导回登录页
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";

test("alice 登录后显示用户/租户/组/权限上下文", async ({ page }) => {
  await login(page, "alice");
  await expect(page.locator(".nav-user-name")).toContainText("user:");
  await expect(page.locator(".nav-user-sub")).toContainText("tenant:a");
  await expect(page.locator(".nav-user-sub")).toContainText("group:finance");
  // 普通用户不可见管理入口（角色自适应：治理中心入口仅 kb-admin 可见）
  await expect(page.locator(".nav-links")).not.toContainText("治理中心");
});

test("admin 登录后可见管理入口", async ({ page }) => {
  await login(page, "admin");
  await expect(page.locator(".nav-links")).toContainText("治理中心");
});

test("错误密码：Keycloak 明确错误态且不进入应用", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("link", { name: "使用 Keycloak 登录" }).click();
  await expect(page).toHaveURL(/client_id=kb-web/);
  await expect(page).toHaveURL(/code_challenge_method=S256/);
  await page.locator("#username").fill("alice");
  await page.locator("#password").fill("wrong-password");
  await page.locator("#kc-login").click();
  await expect(page.locator("#username")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(
    page.getByText(/Invalid username or password|用户名或密码/),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/realms\/kb-local\//);
});

test("无会话访问受保护页统一引导到登录页", async ({ page }) => {
  await page.goto("/documents");
  await expect(page).toHaveURL(/\/login/);
});
