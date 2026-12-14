/**
 * 进程内任务执行器（Step 3）：周期 tick = 回收僵尸锁 → 认领 → 执行 →
 * 成功/失败（退避或死信）。Step 4 起解析 Worker 以同一张 job 表接入，协议不变。
 * outbox 分发器同理：只分发已注册 handler 的事件类型（本步无注册 → 保持 pending）。
 *
 * 批次4（ADR-0008 §4）：tick 里加时钟投递——每小时窗口投递一个 purge_due job
 * （幂等键 purge:due:<yyyyMMDDhh>，UNIQUE(job_type, idempotency_key) 天然去重），
 * job handler 扫当期到期登记逐篇清除。多副本并发安全：谁投都只有一个 job；
 * 认领走 SKIP LOCKED，重试幂等（purgeDocument 对已 purged 空操作）。
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  claimJobs,
  completeJob,
  dispatchOutboxOnce,
  enqueueJob,
  failJob,
  reclaimStaleJobs,
  type JobRecord,
  type OutboxRecord,
} from "../lib/queue.js";
import { ClamdUnavailableError } from "../lib/clamd.js";
import { metrics as tm } from "@kb/telemetry";

export type JobHandler = (job: JobRecord) => Promise<void>;
export type OutboxHandler = (event: OutboxRecord) => Promise<void>;

export interface RunnerDeps {
  pool: Pool;
  handlers: Record<string, JobHandler>;
  outboxHandlers?: Record<string, OutboxHandler>;
  /** clamd 不可用时标记版本 fail closed（扫描任务专用） */
  onClamdUnavailable?: (
    job: JobRecord,
    err: ClamdUnavailableError,
  ) => Promise<void>;
  workerId?: string;
  pollMs?: number;
  batchSize?: number;
  staleSeconds?: number;
  /** 批次4：到期清除时钟投递覆盖（测试/生产注入；缺省看 PURGE_SCHEDULER_ENABLED） */
  purgeScheduler?: boolean;
}

export interface Runner {
  tick(): Promise<number>;
  stop(): Promise<void>;
}

/**
 * 时钟投递开关（批次4）：缺省关闭（fail closed，与 ENABLE_OPENAPI 同风格）——
 * 集成测试直接调 runJobBatch，误投递会跨测试清掉其他文件种下的回收站登记。
 * 生产 compose 显式设 PURGE_SCHEDULER_ENABLED=true 开启到期自动清除。
 */
export function purgeSchedulerEnabled(): boolean {
  return process.env["PURGE_SCHEDULER_ENABLED"] === "true";
}

/**
 * 时钟投递（批次4）：投递「当前小时窗口」的 purge_due job。
 * 幂等键按小时取整（purge:due:2026121400）——同一小时多个副本/多轮 tick 只会
 * 有一个 job（UNIQUE 去重）；job 执行时扫描当期到期登记逐篇清除。
 * 投递失败不阻断任务执行（下一轮 tick 会重试）。
 */
export async function deliverDuePurgeJob(pool: Pool): Promise<boolean> {
  const now = new Date();
  const window = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(
    now.getUTCDate(),
  ).padStart(2, "0")}${String(now.getUTCHours()).padStart(2, "0")}`;
  try {
    const { created } = await enqueueJob(pool, {
      tenant_id: "system",
      job_type: "purge_due",
      idempotency_key: `purge:due:${window}`,
      priority: 2,
      payload: { window },
    });
    return created;
  } catch {
    return false; // 投递失败（库瞬断等）：下轮 tick 重试，不阻断任务执行
  }
}

/** 执行一批到期任务；返回处理数。测试可直接调用以获得确定性。 */
export async function runJobBatch(
  deps: RunnerDeps,
  workerId: string,
): Promise<number> {
  await reclaimStaleJobs(deps.pool, deps.staleSeconds ?? 300);
  // 批次4：时钟投递（缺省关，PURGE_SCHEDULER_ENABLED=true 显式开启；见 purgeSchedulerEnabled）
  if (deps.purgeScheduler ?? purgeSchedulerEnabled()) {
    await deliverDuePurgeJob(deps.pool);
  }
  const jobs = await claimJobs(
    deps.pool,
    workerId,
    deps.batchSize ?? 5,
    Object.keys(deps.handlers), // 只认领本执行器处理的类型，不抢其他 Worker 的任务
  );
  // Step 12：任务积压 gauge（pending 存量，按类型分维度；只查计数）
  try {
    const backlog = await deps.pool.query<{ job_type: string; n: string }>(
      `SELECT job_type, COUNT(*) AS n FROM job WHERE status = 'pending' GROUP BY job_type`,
    );
    for (const row of backlog.rows) {
      tm.jobBacklog.set({ type: row.job_type }, Number(row.n));
    }
  } catch {
    // 指标失败不影响任务执行
  }
  for (const job of jobs) {
    const handler = deps.handlers[job.job_type];
    if (!handler) {
      // 防御路径（类型过滤后正常不会发生）：按失败重试，不静默吞任务
      await failJob(deps.pool, job, `无已注册处理器: ${job.job_type}`);
      tm.indexJobs.inc({ type: job.job_type, status: "failed" });
      continue;
    }
    try {
      await handler(job);
      await completeJob(deps.pool, job.id);
      tm.indexJobs.inc({ type: job.job_type, status: "ok" });
    } catch (err) {
      if (
        err instanceof ClamdUnavailableError &&
        job.job_type === "scan_version" &&
        deps.onClamdUnavailable
      ) {
        // 标记版本 scan_verdict=unavailable（fail closed）；标记失败不影响任务失败路径
        await deps.onClamdUnavailable(job, err).catch(() => undefined);
      }
      const message = err instanceof Error ? err.message : String(err);
      await failJob(deps.pool, job, message);
      tm.indexJobs.inc({ type: job.job_type, status: "failed" });
    }
  }
  if (deps.outboxHandlers && Object.keys(deps.outboxHandlers).length > 0) {
    await dispatchOutboxOnce(deps.pool, deps.outboxHandlers);
  }
  return jobs.length;
}

/** 启动周期执行器（server.ts 生产路径；测试一般直接用 runJobBatch） */
export function startJobRunner(deps: RunnerDeps): Runner {
  const workerId = deps.workerId ?? `api-${randomUUID().slice(0, 8)}`;
  const pollMs = deps.pollMs ?? 1000;
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  const loop = () => {
    if (stopped) return;
    inFlight = runJobBatch(deps, workerId)
      .then(() => undefined)
      .catch(() => undefined) // 单轮失败不终止执行器
      .finally(() => {
        inFlight = undefined;
      });
  };
  const timer = setInterval(() => {
    if (!inFlight) loop();
  }, pollMs);
  timer.unref?.();

  return {
    tick: () => runJobBatch(deps, workerId),
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (inFlight) await inFlight.catch(() => undefined);
    },
  };
}
