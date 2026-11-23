/**
 * 可靠任务队列与事务型 outbox（设计 §4.6；迁移 006/007）。
 * - 幂等：UNIQUE(job_type, idempotency_key)，重复入队返回既有行
 * - 认领：FOR UPDATE SKIP LOCKED（多 worker 无争抢）
 * - 重试：指数退避 + 抖动；超过 max_attempts 进死信（dead）
 * - 优先级：priority 小者先执行
 * 状态机：pending → running → succeeded | pending(重试) | dead
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { JobStatus } from "@kb/contracts";

/** 连接池或事务客户端（同一事务内入队 = 事务型任务写入） */
export type Querier = Pool | PoolClient;

export interface JobRecord {
  id: number;
  tenant_id: string;
  job_type: string;
  idempotency_key: string;
  status: JobStatus;
  priority: number;
  payload: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  locked_by: string | null;
  last_error: string | null;
}

export interface EnqueueInput {
  tenant_id: string;
  job_type: string;
  idempotency_key: string;
  priority?: number;
  max_attempts?: number;
  payload?: Record<string, unknown>;
}

/** 指数退避（含抖动）：delay = min(base*2^(attempt-1), max) * (1 ± jitter) */
export function backoffDelayMs(
  attempt: number,
  rand: () => number = Math.random,
  baseMs = 2000,
  maxMs = 300_000,
  jitterRatio = 0.5,
): number {
  const exp = Math.min(baseMs * 2 ** (attempt - 1), maxMs);
  const jitter = 1 + (rand() * 2 - 1) * jitterRatio;
  return Math.round(Math.min(exp, maxMs) * jitter);
}

/** 入队（幂等）：已存在同幂等键任务时返回既有任务行，不新建 */
export async function enqueueJob(
  pool: Querier,
  input: EnqueueInput,
): Promise<{ job: JobRecord; created: boolean }> {
  const insert = await pool.query<JobRow>(
    `INSERT INTO job (tenant_id, job_type, idempotency_key, priority, max_attempts, payload)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (job_type, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      input.tenant_id,
      input.job_type,
      input.idempotency_key,
      input.priority ?? 5,
      input.max_attempts ?? 5,
      input.payload ?? null,
    ],
  );
  const row =
    insert.rows[0] ??
    (
      await pool.query<JobRow>(
        `SELECT * FROM job WHERE job_type = $1 AND idempotency_key = $2`,
        [input.job_type, input.idempotency_key],
      )
    ).rows[0];
  if (!row) throw new Error("入队后无法读取任务行（不应发生）");
  return { job: mapJob(row), created: insert.rowCount === 1 };
}

interface JobRow {
  id: string;
  tenant_id: string;
  job_type: string;
  idempotency_key: string;
  status: JobStatus;
  priority: number;
  payload: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  locked_by: string | null;
  last_error: string | null;
}

function mapJob(r: JobRow): JobRecord {
  return {
    id: Number(r.id),
    tenant_id: r.tenant_id,
    job_type: r.job_type,
    idempotency_key: r.idempotency_key,
    status: r.status,
    priority: r.priority,
    payload: r.payload,
    attempts: r.attempts,
    max_attempts: r.max_attempts,
    next_attempt_at: new Date(r.next_attempt_at),
    locked_by: r.locked_by,
    last_error: r.last_error,
  };
}

/** 认领到期任务（FOR UPDATE SKIP LOCKED）：pending + 到期，按优先级；
 *  types 指定本 worker 处理的类型（多消费者各取所需，不抢他人任务） */
export async function claimJobs(
  pool: Querier,
  workerId: string,
  limit: number,
  types?: string[],
): Promise<JobRecord[]> {
  const typeFilter = types && types.length > 0 ? `AND job_type = ANY($3)` : "";
  const params: unknown[] = [workerId, limit];
  if (types && types.length > 0) params.push(types);
  const { rows } = await pool.query<JobRow>(
    `UPDATE job SET status = 'running', locked_by = $1, locked_at = now(), updated_at = now()
     WHERE id IN (
       SELECT id FROM job
       WHERE status = 'pending' AND next_attempt_at <= now() ${typeFilter}
       ORDER BY priority, next_attempt_at, id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    params,
  );
  return rows.map(mapJob);
}

export async function completeJob(pool: Querier, jobId: number): Promise<void> {
  await pool.query(
    `UPDATE job SET status = 'succeeded', locked_by = NULL, locked_at = NULL,
       attempts = attempts + 1, updated_at = now()
     WHERE id = $1`,
    [jobId],
  );
}

/** 失败：未达 max_attempts → pending + 退避；达到 → dead（死信） */
export async function failJob(
  pool: Querier,
  job: JobRecord,
  errorMessage: string,
  rand: () => number = Math.random,
): Promise<"pending" | "dead"> {
  const nextAttempts = job.attempts + 1;
  const dead = nextAttempts >= job.max_attempts;
  const delayMs = backoffDelayMs(nextAttempts, rand);
  const status = dead ? "dead" : "pending";
  await pool.query(
    `UPDATE job SET status = $2, attempts = $3, last_error = $4,
       next_attempt_at = now() + make_interval(secs => $5),
       locked_by = NULL, locked_at = NULL, updated_at = now()
     WHERE id = $1`,
    [job.id, status, nextAttempts, errorMessage.slice(0, 2000), delayMs / 1000],
  );
  return status;
}

/** 死信回放：dead → pending，attempts 清零（管理员操作；限定本租户，防跨租户回放） */
export async function requeueDeadJob(
  pool: Querier,
  jobId: number,
  tenantId: string,
): Promise<boolean> {
  const r = await pool.query(
    `UPDATE job SET status = 'pending', attempts = 0, next_attempt_at = now(),
       locked_by = NULL, locked_at = NULL, updated_at = now()
     WHERE id = $1 AND tenant_id = $2 AND status = 'dead'`,
    [jobId, tenantId],
  );
  return (r.rowCount ?? 0) === 1;
}

/** 崩溃恢复：running 且锁龄超阈值的任务回到 pending（不吞 attempt，等下次失败再计） */
export async function reclaimStaleJobs(
  pool: Querier,
  staleSeconds: number,
): Promise<number> {
  const r = await pool.query(
    `UPDATE job SET status = 'pending', locked_by = NULL, locked_at = NULL, updated_at = now()
     WHERE status = 'running' AND locked_at < now() - make_interval(secs => $1)`,
    [staleSeconds],
  );
  return r.rowCount ?? 0;
}

export async function listJobs(
  pool: Querier,
  filter: { status?: JobStatus; tenant_id?: string; limit?: number } = {},
): Promise<JobRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    params.push(filter.status);
    clauses.push(`status = $${params.length}`);
  }
  if (filter.tenant_id) {
    params.push(filter.tenant_id);
    clauses.push(`tenant_id = $${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 50, 500));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const { rows } = await pool.query<JobRow>(
    `SELECT * FROM job ${where} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(mapJob);
}

// ---------------------------------------------------------------------------
// outbox：事务型事件（与业务写入同事务落库；本步仅提供可靠分发原语与只读视图，
// 真正的搜索索引消费者在 Step 5 接入——未注册 handler 的事件保持 pending，不假处理）
// ---------------------------------------------------------------------------

export interface OutboxRecord {
  id: number;
  event_id: string;
  event_type: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  priority: number;
  attempts: number;
  processed_at: Date | null;
  last_error: string | null;
}

export async function insertOutboxEvent(
  pool: Querier,
  input: {
    event_type: string;
    tenant_id: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
    priority?: number;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type, aggregate_id, payload, priority)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      randomUUID(),
      input.tenant_id,
      input.event_type,
      input.aggregate_type,
      input.aggregate_id,
      JSON.stringify(input.payload),
      input.priority ?? 5,
    ],
  );
}

export async function listOutbox(
  pool: Querier,
  filter: { tenantId?: string; unprocessedOnly?: boolean; limit?: number } = {},
): Promise<OutboxRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.tenantId) {
    params.push(filter.tenantId);
    clauses.push(`tenant_id = $${params.length}`);
  }
  if (filter.unprocessedOnly) {
    clauses.push("processed_at IS NULL");
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(Math.min(filter.limit ?? 50, 500));
  const { rows } = await pool.query(
    `SELECT * FROM outbox ${where} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((r: Record<string, unknown>) => ({
    id: Number(r["id"]),
    event_id: String(r["event_id"]),
    event_type: String(r["event_type"]),
    tenant_id: String(r["tenant_id"]),
    aggregate_type: String(r["aggregate_type"]),
    aggregate_id: String(r["aggregate_id"]),
    payload: r["payload"] as Record<string, unknown>,
    priority: Number(r["priority"]),
    attempts: Number(r["attempts"]),
    processed_at: r["processed_at"]
      ? new Date(r["processed_at"] as string)
      : null,
    last_error: r["last_error"] ? String(r["last_error"]) : null,
  }));
}

/** 分发一批未处理事件给已注册的 handler（FOR UPDATE SKIP LOCKED 认领） */
export async function dispatchOutboxOnce(
  pool: Querier,
  handlers: Record<string, (event: OutboxRecord) => Promise<void>>,
  limit = 20,
): Promise<number> {
  const types = Object.keys(handlers);
  if (types.length === 0) return 0;
  const { rows } = await pool.query(
    `UPDATE outbox SET attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM outbox
       WHERE processed_at IS NULL AND next_attempt_at <= now()
         AND event_type = ANY($1)
       ORDER BY priority, id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [types, limit],
  );
  let handled = 0;
  for (const raw of rows as Record<string, unknown>[]) {
    const event: OutboxRecord = {
      id: Number(raw["id"]),
      event_id: String(raw["event_id"]),
      event_type: String(raw["event_type"]),
      tenant_id: String(raw["tenant_id"]),
      aggregate_type: String(raw["aggregate_type"]),
      aggregate_id: String(raw["aggregate_id"]),
      payload: raw["payload"] as Record<string, unknown>,
      priority: Number(raw["priority"]),
      attempts: Number(raw["attempts"]),
      processed_at: null,
      last_error: raw["last_error"] ? String(raw["last_error"]) : null,
    };
    try {
      await handlers[event.event_type]!(event);
      await pool.query(`UPDATE outbox SET processed_at = now() WHERE id = $1`, [
        event.id,
      ]);
      handled++;
    } catch (err) {
      await pool.query(
        `UPDATE outbox SET last_error = $2,
           next_attempt_at = now() + make_interval(secs => $3)
         WHERE id = $1`,
        [
          event.id,
          (err instanceof Error ? err.message : String(err)).slice(0, 2000),
          backoffDelayMs(event.attempts) / 1000,
        ],
      );
    }
  }
  return handled;
}
