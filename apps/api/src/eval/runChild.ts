/**
 * 评测运行子进程入口（evalAdminService.spawnEvalChild 派生）。
 *
 * 为什么是子进程：评测 runner 需要 pin 住进程 env 的 provider 做管线指纹
 * 裁决（mock 播种/真实基线），在 API 主进程内执行会污染线上管线指纹。
 * 子进程以 DB 行（eval_run）为唯一事实源推进状态机：
 *   queued →（认领）running → passed | failed（门禁判定）| error（异常）
 *
 * 代际对齐说明（与 make eval-ci/baseline 包装同语义，折叠进子进程）：
 * mock 运行前把活跃索引代际切到 mock 指纹（rebuildGeneration 蓝绿），
 * 运行后恢复为原 provider 代际；real 运行前对齐 env 真实指纹（通常已对齐）。
 * 这意味着共享栈上 mock 运行期间活跃代际为 mock——与 make eval-ci 的
 * 行为一致，是 v1 单活跃代际设计下的既定取舍。
 */
import { Pool } from "pg";
import {
  OpenSearchClient,
  buildEmbedder,
  getActiveGeneration,
  pipelineFingerprint,
  rebuildGeneration,
  resolvePipeline,
  RETRIEVAL_PIPELINE_VERSION,
} from "@kb/retrieval";
import { loadEnvFile } from "../lib/env.js";
import { GENERATION_PIPELINE_VERSION } from "../services/generationVersion.js";
import {
  buildBaselineEvalDeps,
  buildMockEvalDeps,
  cleanupEvalCorpus,
  runEvalSuite,
  seedEvalCorpus,
  type EvalDeps,
} from "./runner.js";
import { loadBuiltinCases } from "./builtin.js";
import type { EvalCase } from "./schema.js";
import type { PrincipalContext } from "@kb/policy";

const ENV_PIPELINE_KEYS = [
  "EMBEDDING_PROVIDER",
  "EMBEDDING_MODEL",
  "EMBEDDING_DIM",
] as const;

async function alignGeneration(
  pool: Pool,
  os: OpenSearchClient,
  label: string,
): Promise<void> {
  const pipeline = resolvePipeline();
  const wantFp = pipelineFingerprint(pipeline);
  const active = await getActiveGeneration(pool);
  if (active && active.fingerprint === wantFp) return;
  await rebuildGeneration({
    pool,
    os,
    embedder: buildEmbedder(pipeline.embedding),
  });
  console.log(`[eval-child:${label}] 索引代际已对齐 fp=${wantFp}`);
}

async function main(): Promise<void> {
  loadEnvFile();
  const runId = process.env["EVAL_RUN_ID"];
  const dsn = process.env["DATABASE_URL"];
  const osNode = process.env["OPENSEARCH_NODE"];
  if (!runId) throw new Error("缺少 EVAL_RUN_ID（须由 evalAdminService 派生）");
  if (!dsn || !osNode) throw new Error("缺少 DATABASE_URL / OPENSEARCH_NODE");

  const pool = new Pool({ connectionString: dsn });
  const os = new OpenSearchClient(osNode);
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.tenant_id, r.run_scope, r.config, r.case_set_id,
              s.source AS set_source, s.cases AS set_cases
       FROM eval_run r JOIN eval_case_set s ON s.id = r.case_set_id
       WHERE r.id = $1`,
      [runId],
    );
    const run = rows[0] as
      | {
          id: string;
          tenant_id: string;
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
          case_set_id: string;
          set_source: "builtin" | "custom";
          set_cases: EvalCase[] | null;
        }
      | undefined;
    if (!run) throw new Error(`运行行不存在: ${runId}`);
    if (run.run_scope !== run.set_source) {
      throw new Error("run_scope 与用例集 source 不一致（数据异常）");
    }

    // 认领：仅 queued 可进入 running（幂等；被 stale 兜底标记过的直接退出）
    const claimed = await pool.query(
      `UPDATE eval_run SET status = 'running', started_at = now()
       WHERE id = $1 AND status = 'queued' RETURNING id`,
      [runId],
    );
    if (claimed.rowCount === 0) {
      console.log(`[eval-child] ${runId} 非 queued 状态，退出（不重复执行）`);
      return;
    }

    const provider = run.config.provider;
    const isBuiltin = run.run_scope === "builtin";

    // 原代际快照（mock 切换后恢复用）
    const envSnapshot = new Map<string, string | undefined>(
      ENV_PIPELINE_KEYS.map((k) => [k, process.env[k]]),
    );

    let deps: EvalDeps;
    let cases: EvalCase[];
    if (provider === "real") {
      if (
        (process.env["EMBEDDING_PROVIDER"] ?? "mock") === "mock" ||
        (process.env["GENERATION_PROVIDER"] ?? "mock") === "mock"
      ) {
        throw new Error(
          "real 模式要求真实 provider env（fail closed，不得以 mock 冒充）",
        );
      }
      deps = buildBaselineEvalDeps(pool, os);
      await alignGeneration(pool, os, runId);
      cases = isBuiltin ? loadBuiltinCases() : (run.set_cases ?? []);
    } else {
      // 钉死 mock（与 make eval-ci 的 reindex:mock 同语义）
      process.env["EMBEDDING_PROVIDER"] = "mock";
      delete process.env["EMBEDDING_MODEL"];
      delete process.env["EMBEDDING_DIM"];
      await alignGeneration(pool, os, `${runId}:mock`);
      deps = buildMockEvalDeps(pool, os); // 内部再次钉死四个 provider（进程内安全）
      cases = isBuiltin ? loadBuiltinCases() : (run.set_cases ?? []);
    }

    const customPrincipal: PrincipalContext | undefined = run.config.principal
      ? {
          ...run.config.principal,
          classification_clearance: "internal",
          authz_generation: 1,
        }
      : undefined;

    /** 代际互斥（ADR-0009 §3）：mock/real 都先取评测入队同一把 advisory lock，
     *  防止与平台索引重建并发对齐互相踩代际。session 级锁在 pool.end() 后自动释放。 */
    await pool.query(
      `SELECT pg_advisory_lock(hashtext('kb-eval-run-enqueue'))`,
    );

    let status: "passed" | "failed" = "passed";
    let evalError: Error | null = null;
    try {
      if (isBuiltin) {
        await seedEvalCorpus(deps);
      }
      const result = await runEvalSuite(deps, {
        // mock = eval-ci 同款（含 CI 检索回归门禁）；real = baseline 单配置口径
        mode: provider === "real" ? "baseline" : "ci",
        config: run.config.useRerank ? "rerank" : "baseline",
        useRerank: run.config.useRerank,
        gradeQuality: provider === "real",
        ...(run.config.limit > 0 ? { limit: run.config.limit } : {}),
        cases,
        ...(customPrincipal ? { customPrincipal } : {}),
      });
      status = result.gates.every((g) => g.pass) ? "passed" : "failed";
      const failing = result.cases
        .filter((c) => c.failureNotes.length > 0)
        .slice(0, 500)
        .map((c) => ({
          case_id: c.case_id,
          tags: c.tags,
          failureNotes: c.failureNotes,
        }));
      // 红线：明细只存结构性失败说明，不存模型回答与证据原文
      await pool.query(
        `UPDATE eval_run SET
           status = $2, totals = $3::jsonb, slices = $4::jsonb, gates = $5::jsonb,
           failing_cases = $6::jsonb, versions = $7::jsonb, finished_at = now()
         WHERE id = $1`,
        [
          runId,
          status,
          JSON.stringify(result.totals),
          JSON.stringify(result.slices),
          JSON.stringify(result.gates),
          JSON.stringify(failing),
          JSON.stringify({
            ...result.versions,
            retrieval: RETRIEVAL_PIPELINE_VERSION,
            generationPipeline: GENERATION_PIPELINE_VERSION,
          }),
        ],
      );
      console.log(
        `[eval-child] ${runId} 完成 status=${status} gates=${result.gates.map((g) => `${g.pass ? "PASS" : "FAIL"}:${g.name}`).join(" | ")}`,
      );
    } catch (err) {
      evalError = err instanceof Error ? err : new Error(String(err));
      throw err;
    } finally {
      if (isBuiltin) {
        await cleanupEvalCorpus(deps).catch((err) => {
          console.error(
            `[eval-child] 清理评测语料失败（可重跑自愈）: ${err instanceof Error ? err.message : err}`,
          );
        });
      }
      // ADR-0009 §3：mock 运行后**无条件**恢复原代际——恢复此前在 runEvalSuite 的
      // try/finally 之外，评测中途抛错会让全局活跃代际永久停在 mock 指纹，
      // 生产侧索引任务全部 fail closed。恢复本身失败也要可见，不得静默。
      if (provider === "mock") {
        for (const k of ENV_PIPELINE_KEYS) {
          const v = envSnapshot.get(k);
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        try {
          await alignGeneration(pool, os, `${runId}:restore`);
        } catch (restoreErr) {
          const msg =
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          console.error(
            `[eval-child] ${runId} 代际恢复失败（活跃代际可能停留在 mock，需人工执行 pnpm --filter @kb/api run reindex:env 对齐）: ${msg}`,
          );
          await pool
            .query(
              `UPDATE eval_run SET error = $2, finished_at = now()
               WHERE id = $1 AND status IN ('queued','running')`,
              [
                runId,
                `代际恢复失败（需人工对齐 reindex:env）: ${msg.slice(0, 300)}`,
              ],
            )
            .catch(() => undefined);
        }
      }
    }
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      500,
    );
    await pool
      .query(
        `UPDATE eval_run SET status = 'error', error = $2, finished_at = now()
         WHERE id = $1 AND status IN ('queued','running')`,
        [runId, message],
      )
      .catch(() => undefined);
    console.error(`[eval-child] ${runId} 失败: ${message}`);
    process.exitCode = 1;
    return;
  } finally {
    await pool.end();
  }
}

void main();
