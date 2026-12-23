/**
 * 产品化控制台回归：
 * - 运营指标页：真实聚合渲染、时间范围切换、管理端导航入口；
 * - Wiki 关系图：交互式搜索/节点详情抽屉；
 * - 身份与权限：用户概览卡、筛选、详情抽屉与操作入口。
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";

test.describe.configure({ mode: "serial" });

test("admin 可打开运营指标并切换时间范围", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/metrics");
  await expect(page.locator(".page-title")).toContainText("运营指标");
  await expect(page.locator(".metrics-grid")).toBeVisible();
  await expect(page.locator(".metric-chart-card")).toHaveCount(3);
  await expect(page.locator(".metrics-definitions")).toContainText("活跃主体");
  await page
    .locator(".metrics-range")
    .getByRole("link", { name: "近 30 天" })
    .click();
  await expect(page).toHaveURL(/range=30d/);
  await expect(page.locator(".page-title")).toContainText("运营指标");
  // 普通管理导航中可见，但不替换既有运维入口
  await expect(page.locator(".sb-gov-children")).toContainText("运营指标");
  await expect(page.locator(".sb-gov-children")).toContainText("运维");
});

test("问答页可选择检索方式并关闭 Wiki 辅助", async ({ page }) => {
  await login(page, "alice");
  await page.goto("/ask");
  await expect(page.locator("#ask-strategy")).toHaveValue("auto");
  await expect(page.locator("#ask-wiki")).toBeChecked();
  await page.locator("#ask-strategy").selectOption("keyword");
  await page.locator("#ask-wiki").uncheck();
  await page.locator("#ask-question").fill("不存在的主题 zz-no-evidence");
  await page.getByRole("button", { name: "提问" }).click();
  await expect(page.getByText("检索 关键词", { exact: false })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText("Wiki 辅助关闭", { exact: false })).toBeVisible();
});

test("Wiki 默认展示知识关系图并支持搜索/节点详情交互", async ({ page }) => {
  await login(page, "alice");
  await page.goto("/wiki");
  await expect(page.locator(".page-title")).toContainText("Wiki 知识库");
  await expect(page.locator(".tabs")).toContainText("知识关系图");
  await expect(page.locator(".tabs")).toContainText("溯源关系图");
  const stage = page.locator(".wiki-graph-stage");
  if ((await stage.count()) === 0) {
    await expect(page.locator(".state-block.empty")).toBeVisible();
    return;
  }
  await expect(page.locator(".wiki-relation-node").first()).toBeVisible();
  const search = page.getByLabel("搜索关系图节点");
  await expect(search).toBeVisible();
  await search.fill("不存在的节点-xyz");
  await expect(page.locator(".wiki-relation-node")).toHaveCount(0);
  await page.getByRole("button", { name: "清除" }).click();
  const node = page.locator(".wiki-relation-node").first();
  await expect(node).toBeVisible();
  await node.click();
  await expect(page.locator(".wiki-graph-detail")).toBeVisible();
  await expect(page.locator(".wiki-graph-detail")).toContainText("打开知识页");
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".wiki-graph-detail")).toHaveCount(0);
  // 溯源关系图入口仍可切换
  await page.goto("/wiki?view=trace");
  await expect(page.locator(".tabs")).toContainText("溯源关系图");
  await expect(page.locator(".page-title")).toContainText("Wiki 知识库");
});

test("Wiki 关系图支持搜索和节点详情交互", async ({ page }) => {
  await login(page, "alice");
  await page.goto("/wiki/graph");
  await expect(page.locator(".page-title")).toContainText("文档与知识页关系图");
  const stage = page.locator(".wiki-graph-stage");
  if ((await stage.count()) === 0) {
    await expect(page.locator(".state-block.empty")).toBeVisible();
    return;
  }
  const search = page.getByLabel("搜索关系图节点");
  await expect(search).toBeVisible();
  await search.fill("不存在的节点-xyz");
  await expect(page.locator(".wiki-graph-node")).toHaveCount(0);
  await page.getByRole("button", { name: "清除" }).click();
  const node = page.locator(".wiki-graph-node").first();
  await expect(node).toBeVisible();
  await node.click();
  await expect(page.locator(".wiki-graph-detail")).toBeVisible();
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".wiki-graph-detail")).toHaveCount(0);
});

test("身份与权限页提供用户概览、筛选和详情抽屉", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/identity");
  await expect(page.locator(".page-title")).toContainText("身份与权限");
  await expect(page.locator(".idm-overview .idm-stat-card")).toHaveCount(4);
  await expect(page.getByLabel("搜索用户")).toBeVisible();
  await expect(page.getByRole("button", { name: "新建用户" })).toBeVisible();
  const row = page.locator("tbody tr").first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".idm-drawer")).toBeVisible();
  await expect(page.locator(".idm-drawer")).toContainText("所属用户组");
  await expect(page.locator(".idm-drawer")).toContainText("重置密码");
  await page
    .locator(".idm-drawer")
    .getByRole("button", { name: "关闭" })
    .click();
  await expect(page.locator(".idm-drawer")).toHaveCount(0);
});
