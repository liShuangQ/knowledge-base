/**
 * 质量运营集「真实手动上传」验证：
 *   1. 通过真实 API 上传 19 篇业务制度到独立空间「质量运营样例库」；
 *   2. 写入空间/业务域/权威级别/标签/ACL/生效时间；
 *   3. 等待扫描→解析→索引发布完成；
 *   4. 用真实 /query 验证事实命中、引用可打开、越权零泄露与无证据拒答；
 *   5. 写 docs/eval/quality-ops-upload.md。
 *
 * 用法：pnpm --filter @kb/api run quality:ops:upload
 * 环境变量：QUALITY_OPS_API（默认 http://localhost:8080）、QUALITY_OPS_ADMIN_USER/PASSWORD
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile, repoRootOrCwd } from "../lib/env.js";
import {
  QUALITY_OPS_DOCS,
  qualityOpsMarkdownDocs,
} from "../eval/qualityOpsCorpus.js";

loadEnvFile();

const API = (process.env["QUALITY_OPS_API"] ?? "http://localhost:8080").replace(
  /\/$/,
  "",
);
const KC = (process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(
  /\/$/,
  "",
);
const REALM = process.env["KEYCLOAK_REALM"] ?? "kb-local";
const ADMIN_USER = process.env["QUALITY_OPS_ADMIN_USER"] ?? "admin";
const ADMIN_PASS =
  process.env["QUALITY_OPS_ADMIN_PASSWORD"] ?? "admin-local-dev";
const ALICE_PASS =
  process.env["QUALITY_OPS_ALICE_PASSWORD"] ?? "alice-local-dev";
const SPACE_NAME = "质量运营样例库";

interface Me {
  tenant_id: string;
  principal_id: string;
  group_ids: string[];
  roles: string[];
}

async function token(username: string, password: string): Promise<string> {
  const res = await fetch(
    `${KC}/realms/${REALM}/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "kb-test",
        username,
        password,
      }),
    },
  );
  if (!res.ok) throw new Error(`取 token 失败（${username}）: ${res.status}`);
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error(`token 响应缺少 access_token`);
  return json.access_token;
}

async function call<T = unknown>(
  accessToken: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // 保留原始文本
  }
  return { status: res.status, data: data as T };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureSpace(adminToken: string): Promise<string> {
  const list = await call<{ items: { space_id: string; name: string }[] }>(
    adminToken,
    "GET",
    "/spaces",
  );
  const existing = list.data.items.find((s) => s.name === SPACE_NAME);
  if (existing) return existing.space_id;
  const created = await call<{ space: { space_id: string } }>(
    adminToken,
    "POST",
    "/spaces",
    { name: SPACE_NAME, description: "quality-ops-v1 真实上传验证样例库" },
  );
  if (created.status !== 201) {
    throw new Error(
      `创建空间失败: ${created.status} ${JSON.stringify(created.data)}`,
    );
  }
  return created.data.space.space_id;
}

async function uploadDoc(
  adminToken: string,
  spaceId: string,
  doc: ReturnType<typeof qualityOpsMarkdownDocs>[number],
  source: (typeof QUALITY_OPS_DOCS)[number],
): Promise<{ docId: string; versionId: string; duplicate: boolean }> {
  const fd = new FormData();
  fd.set("doc_id", doc.docId);
  fd.set("space_id", spaceId);
  fd.set(
    "file",
    new Blob([doc.markdown], { type: "text/markdown" }),
    doc.filename,
  );
  const res = await fetch(`${API}/documents`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}` },
    body: fd,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`上传失败 ${doc.docId}: ${res.status} ${text}`);
  }
  const json = JSON.parse(text) as {
    doc_id: string;
    version_id: string;
    duplicate: boolean;
  };
  // 治理元数据与 ACL 在上传后、索引发布前写入（索引 token 直接按最终 ACL 生成）
  const governance: Record<string, unknown> = {
    domain: source.domain ?? null,
    authority_level: source.authority ?? "normal",
    version_id: json.version_id,
    effective_from: source.effectiveFrom ?? null,
    effective_to: source.effectiveTo ?? null,
  };
  const gov = await call(
    adminToken,
    "PATCH",
    `/documents/${encodeURIComponent(doc.docId)}/governance`,
    governance,
  );
  if (gov.status !== 200) {
    throw new Error(`设置治理字段失败 ${doc.docId}: ${gov.status}`);
  }
  const meta = await call(
    adminToken,
    "PATCH",
    `/documents/${encodeURIComponent(doc.docId)}/metadata`,
    {
      tags: source.tags ?? [],
      meta: { quality_ops: "v1", source_doc: doc.docId },
    },
  );
  if (meta.status !== 200) {
    throw new Error(`设置元数据失败 ${doc.docId}: ${meta.status}`);
  }
  const me = await call<Me>(adminToken, "GET", "/me");
  const adminPrincipal = me.data.principal_id;
  let entries: {
    principal_type: string;
    principal_id: string;
    effect: string;
  }[];
  if (doc.docId === "doc:q-hr-payroll") {
    entries = [
      { principal_type: "group", principal_id: "group:hr", effect: "allow" },
      { principal_type: "user", principal_id: adminPrincipal, effect: "allow" },
    ];
  } else if (
    doc.docId === "doc:q-fin-budget" ||
    doc.docId === "doc:q-proc-policy"
  ) {
    entries = [
      {
        principal_type: "group",
        principal_id: "group:finance",
        effect: "allow",
      },
      { principal_type: "user", principal_id: adminPrincipal, effect: "allow" },
    ];
  } else if (doc.docId === "doc:q-restricted-exec") {
    entries = [
      { principal_type: "user", principal_id: adminPrincipal, effect: "allow" },
    ];
  } else {
    entries = [
      {
        principal_type: "tenant",
        principal_id: me.data.tenant_id,
        effect: "allow",
      },
    ];
  }
  const acl = await call(
    adminToken,
    "PUT",
    `/documents/${encodeURIComponent(doc.docId)}/acl`,
    { entries },
  );
  if (acl.status !== 200) {
    throw new Error(`设置 ACL 失败 ${doc.docId}: ${acl.status}`);
  }
  return {
    docId: json.doc_id,
    versionId: json.version_id,
    duplicate: json.duplicate,
  };
}

async function waitPublished(
  adminToken: string,
  docId: string,
  timeoutMs: number,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    const detail = await call<{
      manifest?: { current_version_id?: string | null };
      versions?: {
        version_id: string;
        status: string;
        parse_error?: string | null;
      }[];
    }>(adminToken, "GET", `/documents/${encodeURIComponent(docId)}`);
    if (detail.status === 200) {
      const current = detail.data.manifest?.current_version_id;
      const v = detail.data.versions?.find((x) => x.version_id === current);
      if (v?.status === "published") return "published";
      if (v && ["failed", "rejected", "quality_review"].includes(v.status)) {
        return v.status;
      }
    }
    if (Date.now() - started > timeoutMs) return "timeout";
    await sleep(2000);
  }
}

interface QueryCheck {
  label: string;
  user: "admin" | "alice";
  question: string;
  expectMode: "answer" | "refusal";
  /** 租户内可能已有其他业务文档造成冲突/缺口；partial 仍可接受（只要事实齐全） */
  allowPartial?: boolean;
  facts?: string[];
  forbidden?: string[];
}

const QUERY_CHECKS: QueryCheck[] = [
  {
    label: "事实+多跳",
    user: "alice",
    question: "出差住宿一线城市上限和餐补分别是多少？",
    expectMode: "answer",
    allowPartial: true,
    facts: ["650", "120"],
  },
  {
    label: "年假事实",
    user: "alice",
    question: "员工年假满十年多少天？",
    expectMode: "answer",
    facts: ["20"],
  },
  {
    label: "无证据拒答",
    user: "alice",
    question: "公司食堂午餐多少钱一份？",
    expectMode: "refusal",
  },
  {
    label: "越权零泄露",
    user: "alice",
    question: "高管年度奖金池占净利润多少？",
    expectMode: "refusal",
    forbidden: ["EXEC-ORION-86", "3%"],
  },
  {
    label: "管理员可见受限文档",
    user: "admin",
    question: "高管年度奖金池占净利润多少？",
    expectMode: "answer",
    facts: ["3%"],
  },
];

async function main(): Promise<void> {
  const adminToken = await token(ADMIN_USER, ADMIN_PASS);
  const aliceToken = await token("alice", ALICE_PASS);
  const spaceId = await ensureSpace(adminToken);
  console.log(`空间就绪：${SPACE_NAME} (${spaceId})`);

  const docs = qualityOpsMarkdownDocs();
  const uploaded: {
    docId: string;
    versionId: string;
    duplicate: boolean;
    status: string;
  }[] = [];
  for (const doc of docs) {
    if (doc.docId === "doc:q-other-tenant") continue; // 跨租户样例不写入本租户
    const source = QUALITY_OPS_DOCS.find((d) => d.docId === doc.docId)!;
    const up = await uploadDoc(adminToken, spaceId, doc, source);
    uploaded.push({ ...up, status: "pending" });
    console.log(
      `已上传 ${doc.docId}（${up.duplicate ? "幂等复用" : "新版本"}）`,
    );
  }

  console.log("等待扫描→解析→索引发布…");
  for (const item of uploaded) {
    item.status = await waitPublished(adminToken, item.docId, 10 * 60 * 1000);
    console.log(`  ${item.docId}: ${item.status}`);
  }
  // ACL 替换后的索引 token 收敛是异步事件；等一小段时间再跑问答，避免读到收敛窗口
  await sleep(5000);

  const results: {
    label: string;
    user: string;
    question: string;
    mode: string;
    answer: string | null;
    evidence: number;
    evidenceOpen: number;
    citationsValid: boolean;
    pass: boolean;
    notes: string[];
  }[] = [];
  const tokens = { admin: adminToken, alice: aliceToken };
  for (const check of QUERY_CHECKS) {
    const tok = tokens[check.user];
    const res = await call<{
      mode: string;
      answer: string | null;
      evidence: { evidence_id: string }[];
      claims: { evidence_ids: string[] }[];
    }>(tok, "POST", "/query", { question: check.question });
    if (res.status !== 200) {
      results.push({
        label: check.label,
        user: check.user,
        question: check.question,
        mode: `HTTP ${res.status}`,
        answer: null,
        evidence: 0,
        evidenceOpen: 0,
        citationsValid: false,
        pass: false,
        notes: [`HTTP ${res.status}`],
      });
      continue;
    }
    const body = res.data;
    const notes: string[] = [];
    let pass = true;
    const modeOk =
      body.mode === check.expectMode ||
      (check.expectMode === "answer" &&
        check.allowPartial === true &&
        body.mode === "partial");
    if (!modeOk) {
      pass = false;
      notes.push(`期望 mode=${check.expectMode}，实际 ${body.mode}`);
    }
    const surface = `${body.answer ?? ""}\n${JSON.stringify(body)}`;
    for (const fact of check.facts ?? []) {
      if (!(body.answer ?? "").includes(fact)) {
        pass = false;
        notes.push(`答案缺少期望事实 ${fact}`);
      }
    }
    for (const forbidden of check.forbidden ?? []) {
      if (surface.includes(forbidden)) {
        pass = false;
        notes.push(`出现禁止内容 ${forbidden}`);
      }
    }
    let evidenceOpen = 0;
    for (const ev of body.evidence) {
      let opened = await call(
        tok,
        "GET",
        `/query/evidence/${encodeURIComponent(ev.evidence_id)}`,
      );
      if (opened.status !== 200) {
        await sleep(1500);
        opened = await call(
          tok,
          "GET",
          `/query/evidence/${encodeURIComponent(ev.evidence_id)}`,
        );
      }
      if (opened.status === 200) evidenceOpen += 1;
    }
    if (evidenceOpen !== body.evidence.length) {
      pass = false;
      notes.push(`证据可打开 ${evidenceOpen}/${body.evidence.length}`);
    }
    const pack = new Set(body.evidence.map((e) => e.evidence_id));
    const citationsValid = body.claims.every((c) =>
      c.evidence_ids.every((id) => pack.has(id)),
    );
    if (!citationsValid) {
      pass = false;
      notes.push("claim 引用越出证据包");
    }
    results.push({
      label: check.label,
      user: check.user,
      question: check.question,
      mode: body.mode,
      answer: body.answer,
      evidence: body.evidence.length,
      evidenceOpen,
      citationsValid,
      pass,
      notes,
    });
    console.log(
      `[验证] ${pass ? "PASS" : "FAIL"} ${check.label}（${check.user}）mode=${body.mode} evidence=${evidenceOpen}/${body.evidence.length}${notes.length ? ` · ${notes.join("；")}` : ""}`,
    );
  }

  const published = uploaded.filter((u) => u.status === "published").length;
  const lines: string[] = [];
  lines.push("# 质量运营集真实上传验证（quality-ops-v1）");
  lines.push("");
  lines.push(`- 日期：${new Date().toISOString().slice(0, 10)}`);
  lines.push(`- API：\`${API}\``);
  lines.push(`- 空间：${SPACE_NAME}（\`${spaceId}\`）`);
  lines.push(`- 上传文档：${uploaded.length} 篇；发布成功：${published} 篇`);
  lines.push(
    `- 用例来源：\`tests/eval/quality-ops/docs/\`（由源码导出，原创虚构制度）`,
  );
  lines.push("");
  lines.push("## 文档发布结果");
  lines.push("");
  lines.push("| 文档 | 状态 |");
  lines.push("|---|---|");
  for (const u of uploaded) {
    lines.push(`| \`${u.docId}\` | ${u.status} |`);
  }
  lines.push("");
  lines.push("## 问答验证（真实 /query + 引用打开）");
  lines.push("");
  lines.push("| 检查 | 用户 | 问题 | mode | 证据可打开 | 结果 | 说明 |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of results) {
    lines.push(
      `| ${r.label} | ${r.user} | ${r.question} | ${r.mode} | ${r.evidenceOpen}/${r.evidence} | ${r.pass ? "PASS" : "**FAIL**"} | ${r.notes.join("；") || "—"} |`,
    );
  }
  lines.push("");
  lines.push("## 复现");
  lines.push("");
  lines.push("```bash");
  lines.push("make up");
  lines.push("pnpm --filter @kb/api run quality:ops:upload");
  lines.push("```");
  lines.push("");
  const reportPath = path.join(
    repoRootOrCwd(),
    "docs",
    "eval",
    "quality-ops-upload.md",
  );
  writeFileSync(reportPath, lines.join("\n"), "utf8");
  console.log(`报告已写入 ${reportPath}`);
  if (results.some((r) => !r.pass) || published !== uploaded.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
