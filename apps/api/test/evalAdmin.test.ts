/**
 * 评测中心测试（产品化）：
 * - 离线：内置集常量与 tests/eval/seed-cases.jsonl 防漂移；custom 模式校验
 *   （scenario 拒绝 / JSON 行错误 / case_id 重复 / 仅内置切片 warning）
 * - PG：内置集幂等就位；自建集创建（gold 引用存在性，正/负例）与重名冲突；
 *   运行状态机与单飞（同租户 409、内置全局串行、终态后可再入队）；stale 兜底
 * - HTTP（真实 Keycloak）：非 kb-admin 403；real 模式缺配置 503；跨租户 404；
 *   用例集列表（内置集自动出现）；坏 JSONL 400 且逐行错误回显
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { loadEnvFile } from "../src/lib/env.js";
import { builtinCasesSha256, loadBuiltinCases } from "../src/eval/builtin.js";
import {
  builtinOnlyTagWarnings,
  parseCasesText,
  seedCasesSha256,
} from "../src/eval/schema.js";
import { EVAL_SNAPSHOT } from "../src/eval/corpus.js";
import { seedVersion } from "../src/eval/seed.js";
import {
  createCaseSet,
  ensureBuiltinCaseSet,
  EvalAdminError,
  listCaseSets,
  listRuns,
  startRun,
} from "../src/services/evalAdminService.js";
import type { PrincipalContext } from "@kb/policy";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const kc = Boolean(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081");
const hasDeps = Boolean(dsn) && kc;
const d = hasDeps ? describe : describe.skip;

let pool: Pool;
let app: FastifyInstance;
let adminToken: string;
let aliceToken: string;

const uniq = () => randomUUID().slice(0, 8);
const principalOf = (tenant: string, id: string): PrincipalContext => ({
  tenant_id: tenant,
  principal_id: id,
  group_ids: [],
  roles: ["kb-admin"],
  classification_clearance: "internal",
  authz_generation: 1,
});

// ---------------------------------------------------------------------------
// 离线（无外部依赖）
// ---------------------------------------------------------------------------

describe("eval 内置集常量与校验（离线）", () => {
  it("内置常量与 tests/eval/seed-cases.jsonl 逐字节一致（防漂移）", () => {
    expect(builtinCasesSha256()).toBe(seedCasesSha256());
  });

  it("内置集解析通过严格校验（快照一致、≥120 条）", () => {
    const cases = loadBuiltinCases();
    expect(cases.length).toBeGreaterThanOrEqual(120);
    expect(cases.every((c) => c.snapshot === EVAL_SNAPSHOT)).toBe(true);
  });

  it("custom 模式：scenario 拒绝；快照缺省 live；principal 自由描述", () => {
    const base = {
      case_id: "c:x1",
      question: "测试问题？",
      principal_fixture: "admin",
      as_of: null,
      answerability: "answerable",
      gold_evidence: [
        { doc_id: "doc:a", version_id: "ver:1", block_id: "blk:1" },
      ],
      expected_answer: { facts: ["答案"], must_not: [] },
      expect_mode: "answer",
      leak_markers: [],
      tags: ["fact"],
      risk: "low",
    };
    const ok = parseCasesText(JSON.stringify(base), { mode: "custom" });
    expect(ok.errors).toHaveLength(0);
    expect(ok.cases[0]!.snapshot).toBe("live");

    const withScenario = parseCasesText(
      JSON.stringify({ ...base, scenario: { kind: "delete" } }),
      { mode: "custom" },
    );
    expect(withScenario.cases).toHaveLength(0);
    expect(withScenario.errors[0]!.messages.join()).toContain("scenario");

    // builtin 模式同数据应报未知 fixture 与快照（模式差异）
    const asBuiltin = parseCasesText(JSON.stringify(base), {
      mode: "builtin",
    });
    expect(asBuiltin.errors.length).toBeGreaterThan(0);
  });

  it("custom 模式：坏 JSON / case_id 重复逐行报错", () => {
    const line = JSON.stringify({
      case_id: "c:dup",
      question: "q",
      principal_fixture: "admin",
      answerability: "answerable",
      gold_evidence: [{ doc_id: "d", version_id: "v", block_id: "b" }],
      expected_answer: { facts: ["a"], must_not: [] },
      expect_mode: "answer",
      tags: ["fact"],
      risk: "low",
    });
    const bad = parseCasesText(`not-json\n${line}\n${line}`, {
      mode: "custom",
    });
    expect(bad.errors.map((e) => e.line)).toEqual([1, 3]);
    expect(bad.cases).toHaveLength(1);
  });

  it("仅内置有意义的切片在自建集校验时给出 warning", () => {
    const w = builtinOnlyTagWarnings([
      {
        case_id: "c:1",
        snapshot: "live",
        question: "q",
        principal_fixture: "admin",
        as_of: null,
        answerability: "answerable",
        gold_evidence: [],
        expected_answer: { facts: [], must_not: [] },
        expect_mode: "any",
        leak_markers: [],
        tags: ["permission", "fact"],
        risk: "low",
        scenario: null,
      },
    ]);
    expect(w.join()).toContain("permission");
  });
});

// ---------------------------------------------------------------------------
// PG + HTTP（真实 Keycloak）
// ---------------------------------------------------------------------------

d("评测中心服务与路由（真实 PG + Keycloak）", () => {
  const TENANT = `t-evaladmin-${uniq()}`;
  const OTHER = `t-evaladmin-x-${uniq()}`;

  beforeAll(async () => {
    const { buildTestApp, fetchToken } = await import("./helpers.js");
    app = await buildTestApp();
    pool = new Pool({ connectionString: dsn });
    adminToken = await fetchToken("admin");
    aliceToken = await fetchToken("alice");
    await pool.query(
      `INSERT INTO tenant (tenant_id, name) VALUES ($1,$1),($2,$2)
       ON CONFLICT DO NOTHING`,
      [TENANT, OTHER],
    );
    // gold 引用存在性校验用的真实文档行（只需 DB，不需 OS）
    await seedVersion(pool, {
      tenantId: TENANT,
      docId: "doc:evadmin-1",
      versionId: "ver:evadmin-1-1",
      acl: [
        { principal_type: "tenant", principal_id: TENANT, effect: "allow" },
      ],
      blocks: [
        {
          block_id: "blk:evadmin-p1",
          type: "paragraph",
          text: "测试条款：金额上限 600 元。",
          section_path: ["测试"],
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
  });

  afterAll(async () => {
    if (!hasDeps) return;
    await pool
      .query(`DELETE FROM tenant WHERE tenant_id = ANY($1)`, [[TENANT, OTHER]])
      .catch(() => undefined);
    await app.close().catch(() => undefined);
    await pool.end();
  });

  const goodCase = (id: string) =>
    JSON.stringify({
      case_id: id,
      snapshot: "live",
      question: "测试条款金额上限是多少？",
      principal_fixture: "admin",
      as_of: null,
      answerability: "answerable",
      gold_evidence: [
        {
          doc_id: "doc:evadmin-1",
          version_id: "ver:evadmin-1-1",
          block_id: "blk:evadmin-p1",
        },
      ],
      expected_answer: { facts: ["600"], must_not: [] },
      expect_mode: "answer",
      leak_markers: [],
      tags: ["fact"],
      risk: "low",
      scenario: null,
    });

  it("内置集幂等就位（两次 ensure 只一行，134 条）", async () => {
    await ensureBuiltinCaseSet(pool, TENANT);
    await ensureBuiltinCaseSet(pool, TENANT);
    const sets = await listCaseSets(pool, TENANT);
    const builtin = sets.filter((s) => s.source === "builtin");
    expect(builtin).toHaveLength(1);
    expect(builtin[0]!.cases).toHaveLength(134);
  });

  it("自建集创建：gold 存在 → 成功；gold 不存在 → 逐条错误", async () => {
    const created = await createCaseSet(pool, TENANT, "user:admin", {
      name: `回归集-${uniq()}`,
      cases_jsonl: `${goodCase("c:ok1")}\n${goodCase("c:ok2")}`,
    });
    expect(created.row.cases).toHaveLength(2);
    expect(created.warnings).toHaveLength(0);

    const bad = `${goodCase("c:bad")}`.replace("blk:evadmin-p1", "blk:none");
    await expect(
      createCaseSet(pool, TENANT, "user:admin", {
        name: `坏集-${uniq()}`,
        cases_jsonl: bad,
      }),
    ).rejects.toMatchObject({
      constructor: EvalAdminError,
    });
    try {
      await createCaseSet(pool, TENANT, "user:admin", {
        name: `坏集2-${uniq()}`,
        cases_jsonl: bad,
      });
      expect.unreachable("应抛 EvalAdminError");
    } catch (err) {
      expect(err).toBeInstanceOf(EvalAdminError);
      const detail = (err as EvalAdminError).validation as {
        messages: string[];
      }[];
      expect(detail[0]!.messages.join()).toContain("块不存在");
    }
  });

  it("运行单飞：同租户 409；终态后可再入队；内置全局串行（跨租户）", async () => {
    const p = principalOf(TENANT, "user:admin");
    const sets = await listCaseSets(pool, TENANT);
    const custom = sets.find((s) => s.source === "custom")!;
    const builtin = sets.find((s) => s.source === "builtin")!;

    const r1 = await startRun(
      pool,
      p,
      custom.id,
      { provider: "mock" },
      { spawn: false },
    );
    expect(r1.status).toBe("queued");
    expect(r1.config.principal?.principal_id).toBe("user:admin");
    await expect(
      startRun(pool, p, custom.id, { provider: "mock" }, { spawn: false }),
    ).rejects.toMatchObject({ constructor: EvalAdminError });
    // 终态后可再入队
    await pool.query(
      `UPDATE eval_run SET status='error', finished_at=now() WHERE id=$1`,
      [r1.id],
    );
    const r2 = await startRun(
      pool,
      p,
      custom.id,
      { provider: "mock" },
      { spawn: false },
    );
    expect(r2.status).toBe("queued");

    // 内置全局串行：另一租户的内置运行也被拦
    await ensureBuiltinCaseSet(pool, OTHER);
    const pOther = principalOf(OTHER, "user:other-admin");
    await expect(
      startRun(
        pool,
        pOther,
        builtin.id,
        { provider: "mock" },
        { spawn: false },
      ),
    ).rejects.toMatchObject({ constructor: EvalAdminError });
    await pool.query(
      `UPDATE eval_run SET status='error', finished_at=now() WHERE id=$1`,
      [r2.id],
    );
  });

  it("stale 兜底：超时 queued 运行被列表读取标记 error", async () => {
    const p = principalOf(TENANT, "user:admin");
    const sets = await listCaseSets(pool, TENANT);
    const custom = sets.find((s) => s.source === "custom")!;
    const r = await startRun(
      pool,
      p,
      custom.id,
      { provider: "mock" },
      { spawn: false },
    );
    await pool.query(
      `UPDATE eval_run SET created_at = now() - interval '3 hours' WHERE id=$1`,
      [r.id],
    );
    const runs = await listRuns(pool, TENANT, 10);
    const row = runs.find((x) => x.id === r.id)!;
    expect(row.status).toBe("error");
    expect(row.error).toContain("超时");
  });

  it("HTTP：非 kb-admin 403；real 缺配置 503；坏 JSONL 400 逐行回显", async () => {
    const forbidden = await app.inject({
      method: "GET",
      url: "/admin/eval/case-sets",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(forbidden.statusCode).toBe(403);

    const real = await app.inject({
      method: "POST",
      url: "/admin/eval/runs",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      payload: { case_set_id: "evs:any", provider: "real" },
    });
    // 测试环境 provider 钉死 mock → real 不可用（不冒充）
    expect(real.statusCode).toBe(503);

    const bad = await app.inject({
      method: "POST",
      url: "/admin/eval/case-sets",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      payload: { name: `http-${uniq()}`, cases_jsonl: "{oops" },
    });
    expect(bad.statusCode).toBe(400);
    const detail = (
      bad.json() as {
        error: { details: { line: number; messages: string[] }[] };
      }
    ).error.details;
    expect(detail[0]!.messages.join()).toContain("JSON");
  });

  it("HTTP：admin 列表含内置集；跨租户运行 404", async () => {
    const list = await app.inject({
      url: "/admin/eval/case-sets",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(list.statusCode).toBe(200);
    const items = (list.json() as { items: { source: string }[] }).items;
    expect(items.some((s) => s.source === "builtin")).toBe(true);

    // 运行行挂在别的租户：当前主体不可见（404，不解释存在性）
    const pOther = principalOf(OTHER, "user:other-admin");
    await ensureBuiltinCaseSet(pool, OTHER);
    const otherSets = await listCaseSets(pool, OTHER);
    const otherRun = await startRun(
      pool,
      pOther,
      otherSets.find((s) => s.source === "builtin")!.id,
      { provider: "mock" },
      { spawn: false },
    );
    const cross = await app.inject({
      url: `/admin/eval/runs/${encodeURIComponent(otherRun.id)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(cross.statusCode).toBe(404);
    await pool.query(
      `UPDATE eval_run SET status='error', finished_at=now() WHERE id=$1`,
      [otherRun.id],
    );
  });

  it("HTTP：capabilities 反映 real 不可用（mock 测试环境）", async () => {
    const caps = await app.inject({
      url: "/admin/eval/capabilities",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(caps.statusCode).toBe(200);
    expect(
      (caps.json() as { realProviderAvailable: boolean }).realProviderAvailable,
    ).toBe(false);
  });
});
