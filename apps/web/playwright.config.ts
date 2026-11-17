import { defineConfig } from "@playwright/test";

/**
 * Step 7 E2E：真实走 UI + compose 栈（Keycloak/上传/扫描/解析/索引全部真实服务）。
 * 用系统 Chrome（channel: chrome）避免外网下载浏览器；串行单 worker 保证业务流时序。
 */
export default defineConfig({
  testDir: "../../tests/e2e",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL:
      process.env["E2E_BASE_URL"] ??
      `http://localhost:${process.env["WEB_PORT"] ?? "3300"}`,
    channel: "chrome",
    headless: true,
    locale: "zh-CN",
    screenshot: "only-on-failure",
  },
});
