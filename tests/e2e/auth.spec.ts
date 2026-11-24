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
  // 普通用户不可见管理入口（信息架构方向A：管理区入口=侧边栏「知识治理」组的「文档治理」等项）
  await expect(page.locator(".nav-links")).not.toContainText("文档治理");
});

test("admin 登录后可见管理入口", async ({ page }) => {
  await login(page, "admin");
  await expect(page.locator(".nav-links")).toContainText("文档治理");
});

test("错误密码：明确错误态且不进入应用", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("用户名").fill("alice");
  await page.getByLabel("密码").fill("wrong-password");
  await page.getByRole("button", { name: "登录" }).click();
  // Next 路由播报器也是 role=alert，用错误框类名精确定位
  await expect(page.locator(".alert.danger")).toContainText("登录失败");
  await expect(page).toHaveURL(/\/login/);
});

test("无会话访问受保护页统一引导到登录页", async ({ page }) => {
  await page.goto("/documents");
  await expect(page).toHaveURL(/\/login/);
});
