/** E2E 共享工具：固定测试身份（infra/keycloak/realm-kb-local.json.tpl）与 UI 登录 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

export const PASSWORDS = {
  admin: "admin-local-dev",
  alice: "alice-local-dev",
  bob: "bob-local-dev",
} as const;

export type E2eUser = keyof typeof PASSWORDS;

/** 通过登录页完成真实 Keycloak 登录（授权码 + PKCE → BFF 会话 Cookie） */
export async function login(page: Page, user: E2eUser): Promise<void> {
  await loginAs(page, user, PASSWORDS[user]);
}

/**
 * 同上，但接受任意账号密码——控制台新建的用户没有固定密码（产品化 P0-1 的身份流程用）。
 * 仍只经登录页：被测的是真实的登录链路，不绕过它。
 */
export async function loginAs(
  page: Page,
  username: string,
  password: string,
): Promise<void> {
  await page.goto("/login");
  await page.getByRole("link", { name: "使用 Keycloak 登录" }).click();
  await page.waitForLoadState("domcontentloaded");
  const usernameInput = page.locator("#username");
  if (await usernameInput.isVisible().catch(() => false)) {
    await usernameInput.fill(username);
    await page.locator("#password").fill(password);
    await page.locator("#kc-login").click();
  }
  // 信息架构方向A：登录落地 = 工作台（/）
  await expect(page).toHaveURL(/\/$/, { timeout: 30_000 });
}

/** 读取 fixture 文档内容（上传时以唯一文件名发出，内容保持固定以便断言） */
export function fixtureDoc(): {
  name: string;
  mimeType: string;
  buffer: Buffer;
} {
  const file = path.join(__dirname, "fixtures", "travel-policy-e2e.md");
  return {
    name: `travel-policy-e2e-${Date.now()}.md`,
    mimeType: "text/markdown",
    buffer: readFileSync(file),
  };
}
