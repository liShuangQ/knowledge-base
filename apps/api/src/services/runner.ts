/**
 * 进程内任务执行器（Step 3）：周期 tick = 回收僵尸锁 → 认领 → 执行 →
 * 成功/失败（退避或死信）。Step 4 起解析 Worker 以同一张 job 表接入，协议不变。
 * outbox 分发器同理：只分发已注册 handler 的事件类型（本步无注册 → 保持 pending）。
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  claimJobs,
  completeJob,
  dispatchOutboxOnce,
  failJob,
  reclaimStaleJobs,
  type JobRecord,
  type OutboxRecord,
} from "../lib/queue.js";
import { ClamdUnavailableError } from "../lib/clamd.js";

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
}

export interface Runner {
  tick(): Promise<number>;
  stop(): Promise<void>;
}

/** 执行一批到期任务；返回处理数。测试可直接调用以获得确定性。 */
export async function runJobBatch(
  deps: RunnerDeps,
  workerId: string,
): Promise<number> {
  await reclaimStaleJobs(deps.pool, deps.staleSeconds ?? 300);
  const jobs = await claimJobs(
    deps.pool,
    workerId,
    deps.batchSize ?? 5,
    Object.keys(deps.handlers), // 只认领本执行器处理的类型，不抢其他 Worker 的任务
  );
  for (const job of jobs) {
    const handler = deps.handlers[job.job_type];
    if (!handler) {
      // 防御路径（类型过滤后正常不会发生）：按失败重试，不静默吞任务
      await failJob(deps.pool, job, `无已注册处理器: ${job.job_type}`);
      continue;
    }
    try {
      await handler(job);
      await completeJob(deps.pool, job.id);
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
