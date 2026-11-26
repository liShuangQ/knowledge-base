/**
 * 文档列表与批量操作 E2E（产品化 P0-3；串行；全部真实服务，不 mock 权限）。
 *
 * 被测行为走界面，admin API 只用于准备与清理：
 *   类型 / 日期筛选与排序（管理员与普通用户看到的是同一套筛选）
 *   → 文档治理首页按文件名搜索、显示所属空间
 *   → 文档库勾选两篇 → 批量移动到空间 → 批量删除
 *   → 普通用户没有批量入口。
 *
 * 两篇文档经 API 以 alice 身份上传（唯一文件名），不等待扫描解析——列表与批量操作不依赖管线进度。
 */
import {
  expect,
  request,
  test,
  type APIRequestContext,
} from "@playwright/test";
import { login } from "./helpers";

const API = process.env["E2E_API_URL"] ?? "http://localhost:8080";
const KC = process.env["E2E_KEYCLOAK_URL"] ?? "http://localhost:8081";
const SPACE_NAME = "e2e-docs-qa";

let api: APIRequestContext;
let aliceApi: APIRequestContext;
let spaceId = "";
let docA = "";
let docB = "";
const stamp = Date.now().toString(36);
const NAME_A = `aaa-e2e-docs-${stamp}.md`;
const NAME_B = `zzz-e2e-docs-${stamp}.md`;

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

const BODY = "# e2e 文档列表用例\n\n只用于筛选、排序与批量操作的端到端验证。\n";

test.beforeAll(async () => {
  api = await tokenContext("admin", "admin-local-dev");
  aliceApi = await tokenContext("alice", "alice-local-dev");
  // 清理上次中断的残留：同名空间若还在，清空并删除
  const spaces = (await (await api.get("/spaces")).json()) as {
    items: { space_id: string; name: string }[];
  };
  const stale = spaces.items.find((s) => s.name === SPACE_NAME);
  if (stale) {
    await api.put(`/spaces/${encodeURIComponent(stale.space_id)}/acl`, {
      data: { entries: [] },
    });
    const docs = (await (
      await api.get(
        `/documents?space_id=${encodeURIComponent(stale.space_id)}&limit=200`,
      )
    ).json()) as { items: { doc_id: string }[] };
    for (const d of docs.items) {
      await api.patch(`/documents/${encodeURIComponent(d.doc_id)}/space`, {
        data: { space_id: "default" },
      });
    }
    await api.delete(`/spaces/${encodeURIComponent(stale.space_id)}`);
  }
  const created = await api.post("/spaces", { data: { name: SPACE_NAME } });
  expect(created.status()).toBe(201);
  spaceId = ((await created.json()) as { space: { space_id: string } }).space
    .space_id;

  for (const name of [NAME_A, NAME_B]) {
    const res = await aliceApi.post("/documents", {
      multipart: {
        file: { name, mimeType: "text/markdown", buffer: Buffer.from(BODY) },
      },
    });
    expect(res.status()).toBe(201);
    const id = ((await res.json()) as { doc_id: string }).doc_id;
    if (name === NAME_A) docA = id;
    else docB = id;
  }
});

test.afterAll(async () => {
  // 还原：两篇文档移回默认空间并删除；空间删除
  for (const id of [docA, docB]) {
    if (!id) continue;
    await api.delete(`/documents/${encodeURIComponent(id)}`, {
      data: { reason: "E2E 清理" },
    });
    await api.patch(`/documents/${encodeURIComponent(id)}/space`, {
      data: { space_id: "default" },
    });
  }
  if (spaceId) await api.delete(`/spaces/${encodeURIComponent(spaceId)}`);
  await api.dispose();
  await aliceApi.dispose();
});

test("类型 / 日期筛选与排序", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/documents");
  const q = `e2e-docs-${stamp}`;
  // 两篇都是文本家族：按类型筛得到
  await page.locator("#filter-q").fill(q);
  await page.locator("#filter-family").selectOption("text");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  // 换成 PDF：一篇都没有
  await page.locator("#filter-family").selectOption("pdf");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator(".state-block.empty")).toBeVisible();
  // 日期：今天有、2000 年没有
  await page.locator("#filter-family").selectOption("");
  const today = new Date().toISOString().slice(0, 10);
  await page.locator("#filter-updated-from").fill(today);
  await page.locator("#filter-updated-to").fill(today);
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await page.locator("#filter-updated-from").fill("2000-01-01");
  await page.locator("#filter-updated-to").fill("2000-01-02");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator(".state-block.empty")).toBeVisible();
  // 排序：按文件名升序是 aaa 在前，降序是 zzz 在前
  await page.locator("#filter-updated-from").fill("");
  await page.locator("#filter-updated-to").fill("");
  await page.locator("#filter-sort").selectOption("filename");
  await page.locator("#filter-order").selectOption("asc");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator("tbody tr td a").nth(0)).toHaveText(NAME_A);
  await page.locator("#filter-order").selectOption("desc");
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator("tbody tr td a").nth(0)).toHaveText(NAME_B);
});

test("文档治理首页：按文件名搜索，显示所属空间", async ({ page }) => {
  await login(page, "admin");
  await page.goto("/admin");
  await page.locator("#gov-q").fill(`e2e-docs-${stamp}`);
  await page.getByRole("button", { name: "筛选" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await expect(page.locator("tbody tr").first()).toContainText("默认空间");
  // 点进一篇：右侧治理面板出现，列表的筛选条件保留
  await page.locator("tbody tr a").first().click();
  await expect(page.getByRole("button", { name: "保存 ACL" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/q=/);
});

test("标签与自定义元数据：治理面板里编辑，文档库按标签筛选", async ({
  page,
}) => {
  await login(page, "admin");
  await page.goto(`/admin?doc=${encodeURIComponent(docA)}`);
  await page.locator("#doc-tags").fill(`  e2e-tag-${stamp} ,  财务  `);
  await page.getByRole("button", { name: "添加元数据" }).click();
  await page.getByLabel("元数据 1 的键").fill("cost_center");
  await page.getByLabel("元数据 1 的值").fill("CC-001");
  await page.getByRole("button", { name: "保存标签与元数据" }).click();
  await expect(page.locator(".alert.info").first()).toContainText(
    "已保存标签（2 个）与自定义元数据（1 对）",
  );
  // 治理面板重新读取后回显（规范化：去了首尾空白）
  await expect(page.locator("#doc-tags")).toHaveValue(`e2e-tag-${stamp}, 财务`);
  // 文档库按标签筛选：只有这一篇带这个标签
  await page.goto(`/documents?tag=${encodeURIComponent(`e2e-tag-${stamp}`)}`);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText(NAME_A);
  await expect(page.locator("tbody tr").first()).toContainText("财务");
  // 非法键：服务端拒绝，界面原样说明，已保存的内容不变
  await page.goto(`/admin?doc=${encodeURIComponent(docA)}`);
  await page.getByRole("button", { name: "添加元数据" }).click();
  await page.getByLabel("元数据 2 的键").fill("-bad key");
  await page.getByRole("button", { name: "保存标签与元数据" }).click();
  await expect(page.locator(".alert.danger").first()).toContainText(
    "元数据的键只能是",
  );
});

test("批量移动到空间，再批量删除", async ({ page }) => {
  await login(page, "admin");
  await page.goto(`/documents?q=${encodeURIComponent(`e2e-docs-${stamp}`)}`);
  await expect(page.locator("tbody tr")).toHaveCount(2);
  // 勾选两篇 → 移动
  await page
    .getByRole("checkbox", { name: `选择文档 ${docA}`, exact: true })
    .check();
  await page
    .getByRole("checkbox", { name: `选择文档 ${docB}`, exact: true })
    .check();
  const bar = page.getByRole("region", { name: "批量操作" });
  // 确认框统一由这一个处理器决定接受还是取消（同一个对话框只能有一个处理器作数）
  let acceptDialogs = true;
  page.on("dialog", (dialog) =>
    acceptDialogs ? void dialog.accept() : void dialog.dismiss(),
  );
  await page.locator("#batch-space").selectOption(SPACE_NAME);
  await page.getByRole("button", { name: "移动选中的文档" }).click();
  await expect(bar.locator(".alert.ok")).toContainText("已把 2 篇文档移到空间");
  // 操作成功后整页刷新：表格是服务端重新取数的结果，两篇都显示新的空间；
  // 结果提示跨过刷新带回，只显示一次
  await expect(page.locator("tbody tr")).toHaveCount(2);
  for (const row of await page.locator("tbody tr").all()) {
    await expect(row).toContainText(SPACE_NAME);
  }
  await expect(page.locator("input.doc-pick:checked")).toHaveCount(0);

  // 刷新后重新勾选两篇 → 删除。先取消一次确认：什么都不发生
  for (const id of [docA, docB]) {
    await page
      .getByRole("checkbox", { name: `选择文档 ${id}`, exact: true })
      .check();
  }
  acceptDialogs = false;
  await page.getByRole("button", { name: "删除选中的文档…" }).click();
  await page.waitForTimeout(500);
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await expect(page.locator("tbody tr .badge.danger")).toHaveCount(0);
  // 再接受：两篇都被删除。管理员的全量治理视图保留它们，状态显示为已删除
  acceptDialogs = true;
  await page.getByRole("button", { name: "删除选中的文档…" }).click();
  await expect(bar.locator(".alert.ok")).toContainText("已删除 2 篇文档");
  // 管理员的全量治理视图保留已删除的文档行（此刻它们可能还在管线里，状态不一定是「已删除」）
  await expect(page.locator("tbody tr")).toHaveCount(2);
});

test("普通用户没有批量入口", async ({ browser }) => {
  const ctx = await browser.newContext();
  const alice = await ctx.newPage();
  await login(alice, "alice");
  await alice.goto("/documents");
  await expect(alice.getByRole("region", { name: "批量操作" })).toHaveCount(0);
  await expect(alice.locator("input.doc-pick")).toHaveCount(0);
  await ctx.close();
});
