/**
 * 评测中心服务（产品化）：用例集 CRUD、运行入队与状态机、子进程调度。
 *
 * 执行架构取舍（为什么不复用 job 队列 / ingestion worker）：
 * - 既有 job 队列的消费者是 API 进程内 runner（解析任务）与 Python
 *   ingestion-worker；评测运行器是 TS、直连 PG/OS 且需要 pin 住进程 env
 *   的 provider（管线指纹裁决依赖 env，见 runner.buildMockEvalDeps）——
 *   放进 API 主进程会污染运行中的管线指纹，放进 Python worker 则要整套
 *   TS 运行时。因此采用「API 进程内调度 + 独立子进程执行」：
 *   入队只写 eval_run 行（queued），由 spawn 的子进程（src/eval/runChild.ts）
 *   认领并推进状态机，DB 行是唯一事实源；子进程崩溃由 stale 兜底标记。
 * - 单飞：同租户（uq_eval_run_tenant_active）+ 同用例集
 *   （uq_eval_run_set_active）DB 兜底；内置集跨租户的全局串行由
 *   入队事务内的咨询锁 + 活跃内置运行检查保证（019 迁移注释）。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { PrincipalContext } from "@kb/policy";
import {
  writeSecurityAuditHard,
  writeSecurityAuditInTx,
} from "./securityAudit.js";
import {
  builtinCasesSha256,
  loadBuiltinCases,
  BUILTIN_CASE_SET_NAME,
} from "../eval/builtin.js";
import {
  builtinOnlyTagWarnings,
  casesSha256,
  parseCasesText,
  type EvalCase,
} from "../eval/schema.js";

/** 运行卡死兜底：queued/running 超过该时长未推进即标记 error（毫秒） */
const EVAL_RUN_STALE_MS =
  Number(process.env["EVAL_RUN_STALE_MS"] ?? 0) || 2 * 60 * 60 * 1000;

export type EvalRunStatus =
  "queued" | "running" | "passed" | "failed" | "error";

export interface EvalCaseSetRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  cases: EvalCase[];
  cases_sha256: string;
  source: "builtin" | "custom";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface EvalRunRow {
  id: string;
  tenant_id: string;
  case_set_id: string;
  run_scope: "builtin" | "custom";
  config: {
    provider: "mock" | "real";
    useRerank: boolean;
    limit: number;
    principal?: Pick<
      PrincipalContext,
      "tenant_id" | "principal_id" | "group_ids" | "roles"
    >;
  };
  status: EvalRunStatus;
  totals: Record<string, unknown> | null;
  slices: unknown[] | null;
  gates: { name: string; pass: boolean; detail: string }[] | null;
  failing_cases:
    { case_id: string; tags: string[]; failureNotes: string[] }[] | null;
  versions: Record<string, string> | null;
  error: string | null;
  created_by: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// 错误类型（路由层映射 HTTP 状态码）
// ---------------------------------------------------------------------------

export class EvalAdminError extends Error {
  /** 根错误处理器（app.ts）按 statusCode 映射；400+validation 走 details 通道 */
  public readonly statusCode: number;
  /** 逐行校验错误（kind=validation 时为数组，经根 handler 的 details 透出） */
  public readonly validation?: unknown;

  constructor(
    public readonly kind:
      | "not_found"
      | "validation"
      | "conflict"
      | "real_unavailable"
      | "forbidden"
      | "spawn_error",
    message: string,
    detail?: unknown,
  ) {
    super(message);
    this.statusCode =
      kind === "not_found"
        ? 404
        : kind === "validation"
          ? 400
          : kind === "conflict"
            ? 409
            : kind === "real_unavailable"
              ? 503
              : kind === "spawn_error"
                ? 500
                : 403;
    if (kind === "validation" && detail !== undefined) {
      this.validation = detail;
    }
  }
}

// ---------------------------------------------------------------------------
// 用例集
// ---------------------------------------------------------------------------

function mapCaseSet(r: Record<string, unknown>): EvalCaseSetRow {
  return {
    id: r["id"] as string,
    tenant_id: r["tenant_id"] as string,
    name: r["name"] as string,
    description: r["description"] as string,
    cases: r["cases"] as EvalCase[],
    cases_sha256: r["cases_sha256"] as string,
    source: r["source"] as "builtin" | "custom",
    created_by: r["created_by"] as string,
    created_at: new Date(r["created_at"] as string).toISOString(),
    updated_at: new Date(r["updated_at"] as string).toISOString(),
  };
}

/** 每租户确保内置集行存在且内容与代码同版（幂等 upsert，不覆盖同名自建集） */
export async function ensureBuiltinCaseSet(
  pool: Pool,
  tenantId: string,
): Promise<void> {
  const cases = loadBuiltinCases();
  await pool.query(
    `INSERT INTO eval_case_set (id, tenant_id, name, description, cases, cases_sha256, source, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'builtin', 'system')
     ON CONFLICT (tenant_id, name) DO UPDATE
       SET cases = EXCLUDED.cases,
           cases_sha256 = EXCLUDED.cases_sha256,
           description = EXCLUDED.description,
           updated_at = now()
       WHERE eval_case_set.source = 'builtin'`,
    [
      `evs:builtin:${tenantId}`,
      tenantId,
      BUILTIN_CASE_SET_NAME,
      "134 条 fixture 种子（eval-snap-11 独立租户语料；每次运行播种、跑完清理）",
      JSON.stringify(cases),
      builtinCasesSha256(),
    ],
  );
}

export async function listCaseSets(
  pool: Pool,
  tenantId: string,
): Promise<EvalCaseSetRow[]> {
  await ensureBuiltinCaseSet(pool, tenantId);
  const { rows } = await pool.query(
    `SELECT * FROM eval_case_set WHERE tenant_id = $1 ORDER BY created_at DESC`,
    [tenantId],
  );
  return rows.map(mapCaseSet);
}

export async function getCaseSet(
  pool: Pool,
  tenantId: string,
  id: string,
): Promise<EvalCaseSetRow> {
  const { rows } = await pool.query(
    `SELECT * FROM eval_case_set WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  const row = rows[0];
  if (!row) throw new EvalAdminError("not_found", "用例集不存在");
  return mapCaseSet(row);
}

export interface CustomValidationResult {
  cases: EvalCase[];
  warnings: string[];
}

/**
 * 自建用例集校验：schema（custom 模式）+ gold 引用对租户真实文档的存在性。
 * 返回逐行错误（不抛出——UI 需要一次看全）。
 */
export async function validateCustomCases(
  pool: Pool,
  tenantId: string,
  casesJsonl: string,
): Promise<
  | { ok: true; result: CustomValidationResult }
  | { ok: false; errors: { line: number; messages: string[] }[] }
> {
  const parsed = parseCasesText(casesJsonl, { mode: "custom" });
  if (parsed.errors.length > 0) return { ok: false, errors: parsed.errors };
  const cases = parsed.cases;

  // gold 引用存在性：doc/version 在本租户已发布，block 在该版本 IR 块列表内
  const refs = new Map<string, Set<string>>(); // doc|version → block 集合
  for (const c of cases) {
    for (const g of c.gold_evidence) {
      const key = `${g.doc_id}|${g.version_id}`;
      if (!refs.has(key)) refs.set(key, new Set());
      refs.get(key)!.add(g.block_id);
    }
  }
  const errors: { line: number; messages: string[] }[] = [];
  for (const [key, blocks] of refs) {
    const [docId, versionId] = key.split("|");
    const { rows } = await pool.query(
      `SELECT ir FROM document_ir WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3
       AND EXISTS (SELECT 1 FROM source_version sv
                   WHERE sv.tenant_id = $1 AND sv.doc_id = $2 AND sv.version_id = $3)`,
      [tenantId, docId, versionId],
    );
    const row = rows[0] as
      { ir: { blocks: { block_id: string }[] } } | undefined;
    if (!row) {
      errors.push({
        line: 0,
        messages: [`gold 引用的文档/版本不存在: ${docId} @ ${versionId}`],
      });
      continue;
    }
    const known = new Set(row.ir.blocks.map((b) => b.block_id));
    for (const b of blocks) {
      if (!known.has(b)) {
        errors.push({
          line: 0,
          messages: [`gold 引用的块不存在: ${b}（${docId} @ ${versionId}）`],
        });
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    result: { cases, warnings: builtinOnlyTagWarnings(cases) },
  };
}

export async function createCaseSet(
  pool: Pool,
  tenantId: string,
  createdBy: string,
  input: { name: string; description?: string; cases_jsonl: string },
  opts: { requestId?: string } = {},
): Promise<{ row: EvalCaseSetRow; warnings: string[] }> {
  const name = input.name.trim();
  if (name.length === 0 || name.length > 128) {
    throw new EvalAdminError("validation", "名称须为 1~128 字符");
  }
  const v = await validateCustomCases(pool, tenantId, input.cases_jsonl);
  if (!v.ok) {
    throw new EvalAdminError("validation", "用例集校验未通过", v.errors);
  }
  const id = `evs:${randomUUID()}`;
  try {
    const { rows } = await pool.query(
      `INSERT INTO eval_case_set (id, tenant_id, name, description, cases, cases_sha256, source, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'custom', $7) RETURNING *`,
      [
        id,
        tenantId,
        name,
        input.description?.trim() ?? "",
        JSON.stringify(v.result.cases),
        casesSha256(input.cases_jsonl),
        createdBy,
      ],
    );
    const row = mapCaseSet(rows[0]!);
    // N1：用例集是 eval-ci 门禁的判定输入——创建必须可审计（硬模式：
    // 审计写失败抛错，客户端收 5xx 重试；reason 只记摘要与 sha 指纹，内容不进审计）
    await writeSecurityAuditHard(pool, {
      tenant_id: tenantId,
      principal_id: createdBy,
      action: "eval.caseset.created",
      resource_type: "eval_case_set",
      resource_id: id,
      decision: "changed",
      reason: `name=${name};cases=${v.result.cases.length};sha=${row.cases_sha256.slice(0, 8)}`,
      request_id: opts.requestId,
    });
    return { row, warnings: v.result.warnings };
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes("duplicate key value violates unique constraint")
    ) {
      throw new EvalAdminError("conflict", "同名用例集已存在");
    }
    throw err;
  }
}

export async function updateCaseSet(
  pool: Pool,
  tenantId: string,
  id: string,
  actor: string,
  input: { name?: string; description?: string; cases_jsonl?: string },
  opts: { requestId?: string } = {},
): Promise<{ row: EvalCaseSetRow; warnings: string[] }> {
  const existing = await getCaseSet(pool, tenantId, id);
  if (existing.source === "builtin") {
    throw new EvalAdminError(
      "forbidden",
      "内置评测集不可编辑（随代码版本更新）",
    );
  }
  let cases = existing.cases;
  let sha = existing.cases_sha256;
  let warnings: string[] = [];
  if (input.cases_jsonl !== undefined) {
    const v = await validateCustomCases(pool, tenantId, input.cases_jsonl);
    if (!v.ok) {
      throw new EvalAdminError("validation", "用例集校验未通过", v.errors);
    }
    cases = v.result.cases;
    sha = casesSha256(input.cases_jsonl);
    warnings = v.result.warnings;
  }
  const name = input.name?.trim() ?? existing.name;
  if (name.length === 0 || name.length > 128) {
    throw new EvalAdminError("validation", "名称须为 1~128 字符");
  }
  const { rows } = await pool.query(
    `UPDATE eval_case_set
     SET name = $3, description = $4, cases = $5::jsonb, cases_sha256 = $6, updated_at = now()
     WHERE tenant_id = $1 AND id = $2
     RETURNING *`,
    [
      tenantId,
      id,
      name,
      input.description !== undefined
        ? input.description.trim()
        : existing.description,
      JSON.stringify(cases),
      sha,
    ],
  );
  const row = mapCaseSet(rows[0]!);
  // N1：变更可改判定输入——硬模式审计。reason 记前后指纹与字段摘要：
  // 对照 created 时的 sha 即可发现「门禁用的用例集被换过内容」
  await writeSecurityAuditHard(pool, {
    tenant_id: tenantId,
    principal_id: actor,
    action: "eval.caseset.updated",
    resource_type: "eval_case_set",
    resource_id: id,
    decision: "changed",
    reason: `name=${row.name};cases=${row.cases.length};sha=${existing.cases_sha256.slice(0, 8)}->${row.cases_sha256.slice(0, 8)};fields=${Object.keys(input).join(",")}`,
    request_id: opts.requestId,
  });
  return { row, warnings };
}

export async function deleteCaseSet(
  pool: Pool,
  tenantId: string,
  id: string,
  actor: string,
  opts: { requestId?: string } = {},
): Promise<{ deleted: true }> {
  const existing = await getCaseSet(pool, tenantId, id);
  if (existing.source === "builtin") {
    throw new EvalAdminError(
      "forbidden",
      "内置评测集不可删除（随代码版本更新）",
    );
  }
  // 活跃运行中不允许删（级联会带走运行记录且子进程仍在写）
  const active = await pool.query(
    `SELECT 1 FROM eval_run WHERE case_set_id = $1 AND status IN ('queued','running')`,
    [id],
  );
  if (active.rowCount && active.rowCount > 0) {
    throw new EvalAdminError(
      "conflict",
      "该用例集有正在排队/执行的运行，先等其结束",
    );
  }
  await pool.query(
    `DELETE FROM eval_case_set WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  // N1：删除是最无痕的篡改面（行没了、后续无对照）——硬模式审计，
  // reason 保留名称/条数/终态指纹作为事后核对锚点
  await writeSecurityAuditHard(pool, {
    tenant_id: tenantId,
    principal_id: actor,
    action: "eval.caseset.deleted",
    resource_type: "eval_case_set",
    resource_id: id,
    decision: "changed",
    reason: `name=${existing.name};cases=${existing.cases.length};sha=${existing.cases_sha256.slice(0, 8)}`,
    request_id: opts.requestId,
  });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

function mapRun(r: Record<string, unknown>): EvalRunRow {
  return {
    id: r["id"] as string,
    tenant_id: r["tenant_id"] as string,
    case_set_id: r["case_set_id"] as string,
    run_scope: r["run_scope"] as "builtin" | "custom",
    config: r["config"] as EvalRunRow["config"],
    status: r["status"] as EvalRunStatus,
    totals: (r["totals"] as Record<string, unknown> | null) ?? null,
    slices: (r["slices"] as unknown[] | null) ?? null,
    gates: (r["gates"] as EvalRunRow["gates"]) ?? null,
    failing_cases: (r["failing_cases"] as EvalRunRow["failing_cases"]) ?? null,
    versions: (r["versions"] as Record<string, string> | null) ?? null,
    error: (r["error"] as string | null) ?? null,
    created_by: r["created_by"] as string,
    started_at: r["started_at"]
      ? new Date(r["started_at"] as string).toISOString()
      : null,
    finished_at: r["finished_at"]
      ? new Date(r["finished_at"] as string).toISOString()
      : null,
    created_at: new Date(r["created_at"] as string).toISOString(),
  };
}

/** real 模式可用性：嵌入与生成均为真实 provider（缺配置不得冒充质量结果） */
export function realProviderConfigured(): boolean {
  const embed = process.env["EMBEDDING_PROVIDER"] ?? "mock";
  const gen = process.env["GENERATION_PROVIDER"] ?? "mock";
  return embed !== "mock" && gen !== "mock";
}

export interface StartRunInput {
  provider: "mock" | "real";
  useRerank?: boolean;
  limit?: number;
}

export async function startRun(
  pool: Pool,
  principal: PrincipalContext,
  caseSetId: string,
  input: StartRunInput,
  opts: { spawn?: boolean; requestId?: string } = {},
): Promise<EvalRunRow> {
  // 能力门禁先于资源查询：real 不可用时无论 case_set 是否存在都应 503（不冒充）
  if (input.provider === "real" && !realProviderConfigured()) {
    throw new EvalAdminError(
      "real_unavailable",
      "真实 provider 未配置（EMBEDDING_PROVIDER / GENERATION_PROVIDER 为 mock 或缺省），real 模式不可用",
    );
  }
  const caseSet = await getCaseSet(pool, principal.tenant_id, caseSetId);
  const limit = Math.max(0, Math.min(1000, Math.floor(input.limit ?? 0)));
  const id = `evr:${randomUUID()}`;
  const config: EvalRunRow["config"] = {
    provider: input.provider,
    useRerank: input.useRerank ?? true,
    limit,
    // 自建集：以触发运行的管理员主体执行（v1 口径；快照存档便于追溯）
    ...(caseSet.source === "custom"
      ? {
          principal: {
            tenant_id: principal.tenant_id,
            principal_id: principal.principal_id,
            group_ids: principal.group_ids,
            roles: principal.roles,
          },
        }
      : {}),
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 入队串行化：内置集全局单飞（跨租户也互斥——共享 t-eval 评测租户语料）
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('kb-eval-run-enqueue'))`,
    );
    if (caseSet.source === "builtin") {
      const active = await client.query(
        `SELECT 1 FROM eval_run WHERE run_scope = 'builtin' AND status IN ('queued','running') LIMIT 1`,
      );
      if (active.rowCount && active.rowCount > 0) {
        throw new EvalAdminError(
          "conflict",
          "已有内置评测集运行在排队/执行中（内置语料全局串行），请稍后再试",
        );
      }
    }
    const { rows } = await client.query(
      `INSERT INTO eval_run (id, tenant_id, case_set_id, run_scope, config, status, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'queued', $6)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        id,
        principal.tenant_id,
        caseSetId,
        caseSet.source,
        JSON.stringify(config),
        principal.principal_id,
      ],
    );
    if (rows.length === 0) {
      throw new EvalAdminError(
        "conflict",
        "本租户已有评测运行在排队/执行中（单飞），请等其结束",
      );
    }
    // N1：运行触发与入队同事务审计（事务模式——回滚则审计不落，
    // 「202 = 审计已落」严格成立）。reason 只记 scope/provider/条数摘要
    await writeSecurityAuditInTx(client, {
      tenant_id: principal.tenant_id,
      principal_id: principal.principal_id,
      action: "eval.run.started",
      resource_type: "eval_run",
      resource_id: id,
      decision: "changed",
      reason: `scope=${caseSet.source};provider=${input.provider};rerank=${config.useRerank};limit=${limit};set=${caseSetId}/sha=${caseSet.cases_sha256.slice(0, 8)}`,
      request_id: opts.requestId,
    });
    await client.query("COMMIT");
    const row = mapRun(rows[0]!);
    if (opts?.spawn !== false) {
      try {
        spawnEvalChild(row.id);
      } catch (err) {
        await failRun(
          pool,
          row.id,
          `评测子进程启动失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw new EvalAdminError(
          "spawn_error",
          "评测子进程启动失败（已标记运行失败），请查看 API 日志",
        );
      }
    }
    return row;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** 子进程启动失败/异常路径的兜底终态 */
export async function failRun(
  pool: Pool,
  runId: string,
  message: string,
): Promise<void> {
  await pool.query(
    `UPDATE eval_run SET status = 'error', error = $2, finished_at = now()
     WHERE id = $1 AND status IN ('queued','running')`,
    [runId, message.slice(0, 500)],
  );
}

/**
 * 派生评测子进程。入口解析：
 * - 容器/构建产物：dist/eval/runChild.js（node 直跑）
 * - 仓库开发态：tsx 运行 src/eval/runChild.ts（node_modules/.bin/tsx）
 * detached + unref：API 重启不拖死子进程，运行由 DB 行承载，可自然完成。
 */
export function spawnEvalChild(runId: string): void {
  // 本文件位于 apps/api/src/services/；入口在 src/eval/（dist 构建产物镜像同构）
  const here = path.dirname(fileURLToPath(import.meta.url));
  const apiRoot = path.resolve(here, "../..");
  const distEntry = path.resolve(apiRoot, "dist/eval/runChild.js");
  const tsxEntry = path.resolve(apiRoot, "src/eval/runChild.ts");
  const tsxBin = path.resolve(apiRoot, "node_modules/.bin/tsx");

  let cmd: string;
  let args: string[];
  if (existsSync(distEntry)) {
    cmd = process.execPath;
    args = [distEntry];
  } else if (existsSync(tsxEntry) && existsSync(tsxBin)) {
    cmd = tsxBin;
    args = [tsxEntry];
  } else {
    throw new Error(
      `评测子进程入口不可用（dist=${existsSync(distEntry)}, tsx=${existsSync(tsxBin)}）`,
    );
  }
  const child = spawn(cmd, args, {
    env: { ...process.env, EVAL_RUN_ID: runId, FORCE_COLOR: "0" },
    stdio: "ignore",
    detached: true,
  });
  child.on("error", (err) => {
    // 异步启动失败（ENOENT 等）：尽力标记失败（池由路由层传入更可靠——
    // 此处不持有 pool，交由 stale 兜底与下次读取发现）
    void err;
  });
  child.unref();
}

/** 列表前把卡死的 queued/running 标记为 error（子进程被 SIGKILL 等场景） */
async function reapStaleRuns(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE eval_run SET status = 'error',
       error = '执行超时未上报（子进程可能被杀），已自动标记失败',
       finished_at = now()
     WHERE status IN ('queued','running')
       AND coalesce(started_at, created_at) < now() - make_interval(secs => $1 / 1000.0)`,
    [EVAL_RUN_STALE_MS],
  );
}

export async function listRuns(
  pool: Pool,
  tenantId: string,
  limit = 50,
): Promise<EvalRunRow[]> {
  await reapStaleRuns(pool);
  const { rows } = await pool.query(
    `SELECT * FROM eval_run WHERE tenant_id = $1
     ORDER BY created_at DESC LIMIT $2`,
    [tenantId, Math.max(1, Math.min(200, limit))],
  );
  return rows.map(mapRun);
}

export async function getRun(
  pool: Pool,
  tenantId: string,
  id: string,
): Promise<EvalRunRow> {
  await reapStaleRuns(pool);
  const { rows } = await pool.query(
    `SELECT * FROM eval_run WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  const row = rows[0];
  if (!row) throw new EvalAdminError("not_found", "运行记录不存在");
  return mapRun(row);
}
