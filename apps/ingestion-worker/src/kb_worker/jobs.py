"""PostgreSQL 任务队列客户端 —— 与 apps/api/src/lib/queue.ts 严格同协议：

- 认领：FOR UPDATE SKIP LOCKED + 按类型过滤（与 TS 执行器互不争抢）
- 成功：succeeded，attempts+1
- 失败：指数退避 + 抖动（同 TS backoffDelayMs 参数）；达到 max_attempts → dead
- 回收：running 且锁龄超阈值的任务回到 pending（不吞 attempt）
"""
from __future__ import annotations

import random
import uuid
from dataclasses import dataclass
from typing import Any, Sequence

import psycopg
from psycopg.rows import dict_row

BACKOFF_BASE_MS = 2000
BACKOFF_MAX_MS = 300_000
BACKOFF_JITTER_RATIO = 0.5


@dataclass(slots=True)
class JobRecord:
    id: int
    tenant_id: str
    job_type: str
    idempotency_key: str
    status: str
    priority: int
    payload: dict[str, Any] | None
    attempts: int
    max_attempts: int
    locked_by: str | None
    last_error: str | None


def backoff_delay_ms(attempt: int, rand: random.Random) -> int:
    """min(base*2^(n-1), max) * (1 ± jitter) —— 与 TS 侧同公式。"""
    exp = min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS)
    jitter = 1 + (rand.random() * 2 - 1) * BACKOFF_JITTER_RATIO
    return round(min(exp, BACKOFF_MAX_MS) * jitter)


def _map_job(row: dict[str, Any]) -> JobRecord:
    return JobRecord(
        id=int(row["id"]),
        tenant_id=row["tenant_id"],
        job_type=row["job_type"],
        idempotency_key=row["idempotency_key"],
        status=row["status"],
        priority=int(row["priority"]),
        payload=row["payload"],
        attempts=int(row["attempts"]),
        max_attempts=int(row["max_attempts"]),
        locked_by=row["locked_by"],
        last_error=row["last_error"],
    )


def claim_jobs(
    conn: psycopg.Connection,
    worker_id: str,
    limit: int,
    types: Sequence[str],
) -> list[JobRecord]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            UPDATE job SET status = 'running', locked_by = %s, locked_at = now(),
                   updated_at = now()
            WHERE id IN (
              SELECT id FROM job
              WHERE status = 'pending' AND next_attempt_at <= now()
                AND job_type = ANY(%s)
              ORDER BY priority, next_attempt_at, id
              LIMIT %s
              FOR UPDATE SKIP LOCKED
            )
            RETURNING *
            """,
            (worker_id, list(types), limit),
        )
        return [_map_job(r) for r in cur.fetchall()]


def complete_job(conn: psycopg.Connection, job_id: int) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE job SET status = 'succeeded', locked_by = NULL, locked_at = NULL,
                   attempts = attempts + 1, updated_at = now()
            WHERE id = %s
            """,
            (job_id,),
        )


def fail_job(
    conn: psycopg.Connection,
    job: JobRecord,
    error_message: str,
    rand: random.Random | None = None,
) -> str:
    """返回 'pending'（退避重试）或 'dead'（死信）。"""
    rng = rand or random.Random()
    next_attempts = job.attempts + 1
    dead = next_attempts >= job.max_attempts
    delay_s = backoff_delay_ms(next_attempts, rng) / 1000.0
    status = "dead" if dead else "pending"
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE job SET status = %s, attempts = %s, last_error = %s,
                   next_attempt_at = now() + make_interval(secs => %s),
                   locked_by = NULL, locked_at = NULL, updated_at = now()
            WHERE id = %s
            """,
            (status, next_attempts, error_message[:2000], delay_s, job.id),
        )
    return status


def reclaim_stale_jobs(conn: psycopg.Connection, stale_seconds: int) -> int:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE job SET status = 'pending', locked_by = NULL, locked_at = NULL,
                   updated_at = now()
            WHERE status = 'running' AND locked_at < now() - make_interval(secs => %s)
            """,
            (stale_seconds,),
        )
        return cur.rowcount


def enqueue_job(
    conn: psycopg.Connection,
    *,
    tenant_id: str,
    job_type: str,
    idempotency_key: str,
    payload: dict[str, Any] | None = None,
    priority: int = 5,
    max_attempts: int = 5,
) -> tuple[JobRecord, bool]:
    """幂等入队：已存在同键任务返回既有行（与 TS enqueueJob 同语义）。"""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO job (tenant_id, job_type, idempotency_key, priority,
                             max_attempts, payload)
            VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (job_type, idempotency_key) DO NOTHING
            RETURNING *
            """,
            (tenant_id, job_type, idempotency_key, priority, max_attempts,
             psycopg.types.json.Jsonb(payload or {})),
        )
        row = cur.fetchone()
        created = row is not None
        if row is None:
            cur.execute(
                "SELECT * FROM job WHERE job_type = %s AND idempotency_key = %s",
                (job_type, idempotency_key),
            )
            row = cur.fetchone()
    assert row is not None, "入队后无法读取任务行（不应发生）"
    return _map_job(row), created


def insert_outbox_event(
    conn: psycopg.Connection,
    *,
    event_type: str,
    tenant_id: str,
    aggregate_type: str,
    aggregate_id: str,
    payload: dict[str, Any],
    priority: int = 5,
) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO outbox (event_id, tenant_id, event_type, aggregate_type,
                                aggregate_id, payload, priority)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            """,
            (str(uuid.uuid4()), tenant_id, event_type, aggregate_type,
             aggregate_id, psycopg.types.json.Jsonb(payload), priority),
        )
