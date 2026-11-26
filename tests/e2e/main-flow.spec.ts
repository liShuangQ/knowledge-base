/**
 * Step 7 全流程 E2E（串行）：登录/上传/状态轮询/ACL 授权/发布/问答/证据/反馈/
 * 越权不可见/管理页/删除级联失效。全部真实服务（Keycloak、ClamAV、解析 Worker、
 * OpenSearch），不 mock 权限过滤。
 */
import {
  test,
  expect,
  request,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { fixtureDoc, login } from "./helpers";

const CODE = "KB-2026-E2E7";
const SECRET = "12 个工作日";
const API = process.env["E2E_API_URL"] ?? "http://localhost:8080";
const KC_TOKEN = process.env["E2E_KEYCLOAK_URL"] ?? "http://localhost:8081";

let docId = "";

test.describe.configure({ mode: "serial" });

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

/** 清理历史 E2E 残留文档（doc:upload-*），保证反馈级联断言不依赖旧数据 */
test.beforeAll(async () => {
  const api = await adminApi();
  const res = await api.get("/documents?limit=200");
  if (res.ok()) {
    const { items } = (await res.json()) as { items: { doc_id: string }[] };
    for (const item of items) {
      if (item.doc_id.startsWith("doc:upload-")) {
        await api.delete(`/documents/${encodeURIComponent(item.doc_id)}`, {
          data: { reason: "E2E 清理历史残留" },
        });
      }
    }
  }
  await api.dispose();
});

async function logout(page: Page) {
  // 信息架构方向A：登出按钮收纳进顶栏头像下拉，先展开再退出
  await page.getByRole("button", { name: "用户菜单" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  await expect(page).toHaveURL(/\/login/);
}

/** 在 /documents/<docId> 详情页等待版本到达目标状态。
 *  只认「当前步骤高亮」与版本卡徽标——状态机上常驻的步骤标签（如"已发布"字样）
 *  任何时候都存在，不能作为状态判据（假通过教训）。 */
async function waitStatus(page: Page, texts: string[], timeout = 240_000) {
  await expect
    .poll(
      async () => {
        await page.reload();
        const current = await page
          .locator(".version-card .step.current")
          .first()
          .textContent()
          .catch(() => null);
        const headBadges = await page
          .locator(".version-card .version-head .badge")
          .allTextContents();
        return [current ?? "", ...headBadges].some((b) =>
          texts.some((t) => b.includes(t)),
        );
      },
      { timeout, interval: 5_000 },
    )
    .toBeTruthy();
}

async function currentStatusText(page: Page): Promise<string> {
  const steps = await page
    .locator(".version-card .step.current")
    .allTextContents();
  return steps[0] ?? "";
}

test("alice 上传 fixture 文档并进入状态机可视化", async ({ page }) => {
  await login(page, "alice");
  await page.goto("/upload");
  const doc = fixtureDoc();
  await page.locator("#upload-file").setInputFiles({
    name: doc.name,
    mimeType: doc.mimeType,
    buffer: doc.buffer,
  });
  await page.getByRole("button", { name: "上传", exact: true }).click();
  const success = page.getByRole("status");
  await expect(success).toContainText("上传成功", { timeout: 60_000 });
  const link = success.locator("a");
  docId = decodeURIComponent(
    (await link.getAttribute("href"))!.replace("/documents/", ""),
  );
  expect(docId).toMatch(/^doc:/);
  // 上传同事务落 owner allow ACL：alice 立即可见自己的文档与状态机可视化
  await link.click();
  await expect(page.locator(".page-title")).toContainText(docId, {
    timeout: 30_000,
  });
  await expect(page.locator(".stateflow")).toBeVisible();
  await logout(page);
});

test("admin 在管理页为文档配置 ACL（group:finance allow）", async ({
  page,
}) => {
  await login(page, "admin");
  await page.goto(`/admin?doc=${encodeURIComponent(docId)}`);
  // ACL 编辑器加载完成（新文档无规则 → 提示行）
  // 操作面板加载：ACL 表至少含上传时的 owner allow 规则行
  await expect(page.getByRole("button", { name: "保存 ACL" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator(".card table input").first()).toHaveValue(
    /user:user-alice/,
  );
  // 追加 group:finance allow 规则（新行在表尾）
  await page.getByRole("button", { name: "添加规则" }).click();
  const row = page.locator(".card table tbody tr").last();
  await row.locator("select").first().selectOption("group");
  await row.locator('input[type="text"]').first().fill("group:finance");
  await row.locator("select").nth(1).selectOption("allow");
  await page.getByRole("button", { name: "保存 ACL" }).click();
  await expect(page.locator(".alert.info").first()).toContainText("ACL 已保存");
  // 顺带设置业务域 finance（供问答页按业务域过滤用例使用）
  const domainInput = page
    .locator(".card .section-divider")
    .first()
    .locator('input[type="text"]');
  await domainInput.fill("finance");
  await page.getByRole("button", { name: "保存业务属性" }).click();
  await expect(page.locator(".alert.info").first()).toContainText(
    "业务属性已更新",
  );
  await logout(page);
});

test("文档走完扫描/解析/质检，必要时重建索引直至已发布", async ({ page }) => {
  test.setTimeout(420_000);
  await login(page, "admin");
  await page.goto(`/documents/${encodeURIComponent(docId)}`);
  // 等 pipeline 到达 质检通过 或 已发布（真实 ClamAV 扫描 + Worker 解析 + 索引）
  await waitStatus(page, ["质检通过", "已发布"]);
  // 若停在 质检通过（无 ACL 时索引 fail closed 的路径），管理员重建该版本索引
  if ((await currentStatusText(page)).includes("质检通过")) {
    // 等待 20s 观察是否自动进入 indexing（ACL 在解析前已配置时会自动流转）
    await page.waitForTimeout(20_000);
    await page.reload();
    if ((await currentStatusText(page)).includes("质检通过")) {
      await page.goto(`/admin?doc=${encodeURIComponent(docId)}`);
      await page.getByRole("button", { name: "重建该版本索引" }).click();
      await expect(page.getByRole("status")).toContainText(
        "已入队重建索引任务",
      );
      await page.goto(`/documents/${encodeURIComponent(docId)}`);
    }
  }
  await waitStatus(page, ["已发布"]);
  // 终态必须是真实的"已发布"（当前步骤高亮），且 manifest 已有当前版本（非 "—"）
  await expect(page.locator(".stateflow .step.current").first()).toContainText(
    "已发布",
  );
  await expect(page.locator(".alert.ok")).toContainText("当前版本 ver:");
  await logout(page);
});

test("alice 问答：答案带引用，可打开证据原文定位并提交反馈", async ({
  page,
}) => {
  await login(page, "alice");
  // 授权后 alice 可见文档详情：文件名标题 + 解析内容预览 + 状态机可视化（已发布）
  await page.goto(`/documents/${encodeURIComponent(docId)}`);
  await expect(page.locator(".page-title")).toContainText("travel-policy-e2e");
  await expect(page.locator(".preview-blocks")).toBeVisible();
  await expect(
    page.locator(".preview-block").filter({ hasText: CODE }),
  ).toBeVisible();
  await expect(page.locator(".stateflow")).toBeVisible();
  await expect(page.locator(".stateflow .step.current")).toContainText(
    "已发布",
  );
  // 列表以文件名展示（搜索框可用）
  await page.goto("/documents");
  await expect(
    page.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toContainText("travel-policy-e2e");
  await page.locator("#filter-q").fill("travel-policy-e2e");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(
    page.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toBeVisible();
  // 问答：可按业务域限定（finance 命中；错误域拒答零泄露）
  await page.goto("/ask");
  await page.locator("#ask-domain").fill("finance");
  await page
    .locator("#ask-question")
    .fill(`${CODE} 报销单需要在多少个工作日内提交财务部`);
  await page.getByRole("button", { name: "提问" }).click();
  await expect(page.getByText("回答完成")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".answer-block")).toContainText(SECRET);
  await page.locator("#ask-domain").fill("legal-not-exists");
  await page.getByRole("button", { name: "提问" }).click();
  await expect(page.getByText("本次未作答")).toBeVisible({ timeout: 60_000 });
  await page.locator("#ask-domain").fill("");
  await page
    .locator("#ask-question")
    .fill(`${CODE} 报销单需要在多少个工作日内提交财务部`);
  await page.getByRole("button", { name: "提问" }).click();
  await expect(page.getByText("回答完成")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".answer-block")).toContainText(SECRET);
  // 证据面板出现且带原文定位信息
  await expect(page.locator(".evidence-item").first()).toBeVisible();
  await page.locator(".evidence-item").first().click();
  await expect(page.locator(".drawer")).toBeVisible();
  await expect(page.locator(".drawer")).toContainText("版本为当前可见版本");
  await expect(page.locator(".drawer .kv")).toContainText("页码");
  await expect(page.locator(".drawer .excerpt").last()).toContainText(CODE);
  // 关闭证据抽屉后提交反馈（只进待审核队列）
  await page.getByRole("button", { name: "关闭" }).click({ timeout: 10_000 });
  await expect(page.locator(".drawer")).toHaveCount(0);
  await page.getByRole("button", { name: "有帮助" }).click();
  await expect(page.locator(".feedback-bar .done")).toContainText("已记录");
  await logout(page);
});

test("alice 文档库全文检索能按正文找到文档；bob 搜不到", async ({
  page,
  browser,
}) => {
  // 文档此刻已发布（上一条用例走到已发布）。全文检索与问答同一套安全结构：
  // 关键词取 fixture 里的编号，文件名和 doc_id 里都没有它
  await login(page, "alice");
  await page.goto("/documents");
  await page.locator("#filter-scope").selectOption("content");
  await page.locator("#filter-q").fill(CODE);
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator(".alert.info")).toContainText("按正文内容检索");
  await expect(
    page.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toBeVisible();
  // 没有任何词命中：仍然是空结果，不标记放宽
  await page.locator("#filter-q").fill("qzxwvutsrqponmlkjihg");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(
    page.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toHaveCount(0);
  await expect(page.locator(".alert.info")).not.toContainText("已放宽");
  await logout(page);

  const bobCtx = await browser.newContext();
  const bob = await bobCtx.newPage();
  await login(bob, "bob");
  await bob.goto("/documents");
  await bob.locator("#filter-scope").selectOption("content");
  await bob.locator("#filter-q").fill(CODE);
  await bob.getByRole("button", { name: "筛选" }).click();
  await expect(bob.locator(".alert.info")).toContainText("按正文内容检索");
  await expect(bob.locator("body")).not.toContainText(SECRET);
  await expect(
    bob.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toHaveCount(0);
  await bobCtx.close();
});

test("bob 无权限：列表/详情不可见、问答不泄露、管理页 403", async ({
  page,
}) => {
  await login(page, "bob");
  // 列表不出现该文档（API 侧 PDP 已过滤，前端无从显示）
  await page.goto("/documents");
  await expect(
    page.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toHaveCount(0);
  // 详情直链 404
  await page.goto(`/documents/${encodeURIComponent(docId)}`);
  await expect(page.locator(".state-block.error")).toContainText("404");
  // 问答：bob 只能看到自己有权的残库文档；无论作答与否，本次上传文档的
  // 内容与 doc_id 都不得出现在答案/证据中（零泄露）
  await page.goto("/ask");
  await page
    .locator("#ask-question")
    .fill(`${CODE} 报销单需要在多少个工作日内提交财务部`);
  await page.getByRole("button", { name: "提问" }).click();
  await expect(
    page.locator(".answer-block, .card .alert.warn").first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(SECRET)).toHaveCount(0);
  await expect(page.getByText(docId)).toHaveCount(0);
  // 管理页 403
  await page.goto("/admin");
  await expect(page.locator(".state-block.error")).toContainText("403");
});

test("admin 反馈队列显示有效反馈（脱敏，不含证据原文）", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin/feedback");
  await expect(page.locator(".card").first()).toContainText("证据有效", {
    timeout: 30_000,
  });
  await expect(page.locator(".card").first()).toContainText("有帮助");
  // 反馈页不显示证据原文敏感数值（普通 UI 不回显原文全文）
  await expect(page.getByText("730")).toHaveCount(0);
  await expect(page.locator(".card").first()).toContainText(CODE);
});

test("admin 删除文档：反馈级联失效不回显、alice 侧立即不可见", async ({
  page,
}) => {
  await login(page, "admin");
  await page.goto(`/admin?doc=${encodeURIComponent(docId)}`);
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "删除文档…" }).click();
  await expect(page.locator(".alert.info").first()).toContainText(
    "文档已删除",
    { timeout: 30_000 },
  );
  // 反馈队列：关联证据失效 → 不回显摘要（本套件开头已清残库，此处全量失效）
  await page.goto("/admin/feedback");
  await expect(page.locator(".badge.danger").first()).toContainText("已失效", {
    timeout: 30_000,
  });
  await expect(page.getByText("问题摘要：")).toHaveCount(0);
  await expect(page.getByText(`${CODE} 报销单`, { exact: false })).toHaveCount(
    0,
  );

  // alice：列表与问答立即不可见（可见性栅栏 + 索引退出）
  const aliceCtx: BrowserContext = await page.context().browser()!.newContext();
  const alice = await aliceCtx.newPage();
  await login(alice, "alice");
  await alice.goto("/documents");
  await expect(
    alice.locator(`a[href*="${encodeURIComponent(docId)}"]`),
  ).toHaveCount(0);
  await alice.goto("/ask");
  await alice
    .locator("#ask-question")
    .fill(`${CODE} 报销单需要在多少个工作日内提交财务部`);
  await alice.getByRole("button", { name: "提问" }).click();
  // 删除后该内容从索引退出：无论残库是否可作答，本文档内容零泄露
  await expect(
    alice.locator(".answer-block, .card .alert.warn").first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(alice.getByText(SECRET)).toHaveCount(0);
  await expect(alice.getByText(docId)).toHaveCount(0);
  await aliceCtx.close();
});
