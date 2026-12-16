import { Client, Pool } from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backoffDelayMs,
  claimJobs,
  completeJob,
  dispatchOutboxOnce,
  enqueueJob,
  failJob,
  insertOutboxEvent,
  listJobs,
  listOutbox,
  reclaimStaleJobs,
  requeueDeadJob,
} from "../src/lib/queue.js";
import { migrateWithLock } from "./helpers.js";

const pool = new Pool({ connectionString: process.env["DATABASE_URL"] });

beforeAll(async () => {
  await migrateWithLock();
});

afterAll(async () => {
  await pool.end();
});

const uniq = () => randomUUID().slice(0, 8);

describe("backoff 指数退避（注入随机源，确定性）", () => {
  it("delay = min(base*2^(n-1), max) * jitter", () => {
    const mid = () => 0.5; // jitter = 1 + (0.5*2-1)*0.5 = 1.0
    expect(backoffDelayMs(1, mid, 1000, 100_000)).toBe(1000);
    expect(backoffDelayMs(3, mid, 1000, 100_000)).toBe(4000);
    expect(backoffDelayMs(9, mid, 1000, 100_000)).toBe(100_000); // 触顶
    const low = () => 0; // jitter = 1 + (0*2-1)*0.5 = 0.5
    expect(backoffDelayMs(2, low, 1000, 100_000)).toBe(1000);
  });
});

describe("job 幂等入队与认领", () => {
  it("同幂等键重复入队返回同一行且不新建", async () => {
    const key = `k-${uniq()}`;
    const first = await enqueueJob(pool, {
      tenant_id: "acme",
      job_type: "test_job",
      idempotency_key: key,
      payload: { n: 1 },
    });
    const second = await enqueueJob(pool, {
      tenant_id: "acme",
      job_type: "test_job",
      idempotency_key: key,
      payload: { n: 2 },
    });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.payload).toEqual({ n: 1 }); // 保留首次内容
    await pool.query(`DELETE FROM job WHERE id=$1`, [first.job.id]);
  });

  it("优先级小的先被认领；认领后状态 running", async () => {
    const base = `prio-${uniq()}`;
    const created: number[] = [];
    try {
      const low = await enqueueJob(pool, {
        tenant_id: "acme",
        job_type: "test_job",
        idempotency_key: `${base}-low`,
        priority: 9,
      });
      created.push(low.job.id);
      const high = await enqueueJob(pool, {
        tenant_id: "acme",
        job_type: "test_job",
        idempotency_key: `${base}-high`,
        priority: 1,
      });
      created.push(high.job.id);
      // UPDATE RETURNING 不保证顺序：用 limit=1 连续认领验证优先级语义。
      // types 过滤限定 test_job：组合跑时其他文件留下的 pending 任务
      // （tombstone 等同样 priority=1）不得挤进本断言（共享 job 表既有坑）
      const firstClaim = await claimJobs(pool, `w-${uniq()}`, 1, ["test_job"]);
      expect(firstClaim).toHaveLength(1);
      expect(firstClaim[0]!.id).toBe(high.job.id);
      expect(firstClaim[0]!.status).toBe("running");
      const secondClaim = await claimJobs(pool, `w-${uniq()}`, 1, ["test_job"]);
      expect(secondClaim).toHaveLength(1);
      expect(secondClaim[0]!.id).toBe(low.job.id);
      await completeJob(pool, high.job.id);
    } finally {
      // 断言失败也必须清理：否则 pending 尸体污染后续全量跑（2026-12-16 教训，
      // 48 行 prio-* 尸体导致 claimJobs 断言连环失败）
      for (const id of created) {
        await pool
          .query(`DELETE FROM job WHERE id=$1`, [id])
          .catch(() => undefined);
      }
    }
  });

  it("FOR UPDATE SKIP LOCKED：并发认领不重复分配", async () => {
    const key = `skip-${uniq()}`;
    const { job } = await enqueueJob(pool, {
      tenant_id: "acme",
      job_type: "test_job",
      idempotency_key: key,
    });
    const a = new Client({ connectionString: process.env["DATABASE_URL"] });
    const b = new Client({ connectionString: process.env["DATABASE_URL"] });
    await a.connect();
    await b.connect();
    try {
      await a.query("BEGIN");
      // A 认领（事务保持打开 → 行锁持有中）
      const claimA = await a.query(
        `UPDATE job SET status='running', locked_by='wA', locked_at=now()
         WHERE id IN (SELECT id FROM job WHERE id=$1 FOR UPDATE SKIP LOCKED) RETURNING id`,
        [job.id],
      );
      expect(claimA.rowCount).toBe(1);
      // B 同一事务外认领：拿不到 A 锁住的行
      const claimB = await b.query(
        `UPDATE job SET status='running', locked_by='wB', locked_at=now()
         WHERE id IN (SELECT id FROM job WHERE id=$1 FOR UPDATE SKIP LOCKED) RETURNING id`,
        [job.id],
      );
      expect(claimB.rowCount).toBe(0);
      await a.query("ROLLBACK");
    } finally {
      await a.end();
      await b.end();
    }
    await pool.query(`DELETE FROM job WHERE id=$1`, [job.id]);
  });
});

describe("重试、死信与回放", () => {
  it("失败→退避重试→超限进死信→管理员回放", async () => {
    const key = `retry-${uniq()}`;
    const { job } = await enqueueJob(pool, {
      tenant_id: "acme",
      job_type: "test_job",
      idempotency_key: key,
      max_attempts: 2,
    });
    const claimed1 = (await claimJobs(pool, `w-${uniq()}`, 5)).find(
      (j) => j.id === job.id,
    )!;
    const s1 = await failJob(pool, claimed1, "boom", () => 0.5);
    expect(s1).toBe("pending");
    const after1 = (
      await listJobs(pool, { tenant_id: "acme", limit: 500 })
    ).find((j) => j.id === job.id)!;
    expect(after1.attempts).toBe(1);
    expect(after1.last_error).toBe("boom");
    expect(after1.next_attempt_at.getTime()).toBeGreaterThan(Date.now() - 1000);
    // 立即到期重试第二次 → 死信
    await pool.query(`UPDATE job SET next_attempt_at = now() WHERE id=$1`, [
      job.id,
    ]);
    const claimed2 = (await claimJobs(pool, `w-${uniq()}`, 5)).find(
      (j) => j.id === job.id,
    )!;
    const s2 = await failJob(pool, claimed2, "boom again", () => 0.5);
    expect(s2).toBe("dead");
    const dead = (await listJobs(pool, { status: "dead", limit: 500 })).find(
      (j) => j.id === job.id,
    )!;
    expect(dead?.status).toBe("dead");
    // 回放：dead → pending，attempts 清零（H1 加固：限定任务所属租户）
    const ok = await requeueDeadJob(pool, job.id, "acme");
    expect(ok).toBe(true);
    const revived = (await listJobs(pool, { limit: 500 })).find(
      (j) => j.id === job.id,
    )!;
    expect(revived.status).toBe("pending");
    expect(revived.attempts).toBe(0);
    await pool.query(`DELETE FROM job WHERE id=$1`, [job.id]);
  });

  it("僵尸锁回收：running 超时回 pending", async () => {
    const key = `stale-${uniq()}`;
    const { job } = await enqueueJob(pool, {
      tenant_id: "acme",
      job_type: "test_job",
      idempotency_key: key,
    });
    await pool.query(
      `UPDATE job SET status='running', locked_by='crashed', locked_at = now() - interval '10 minutes' WHERE id=$1`,
      [job.id],
    );
    const n = await reclaimStaleJobs(pool, 300);
    expect(n).toBeGreaterThanOrEqual(1);
    const row = (await listJobs(pool, { limit: 500 })).find(
      (j) => j.id === job.id,
    )!;
    expect(row.status).toBe("pending");
    expect(row.locked_by).toBeNull();
    await pool.query(`DELETE FROM job WHERE id=$1`, [job.id]);
  });
});

describe("outbox 可靠分发", () => {
  it("handler 成功标记 processed；失败退避保持未处理；未注册类型不认领", async () => {
    const agg = `agg-${uniq()}`;
    await insertOutboxEvent(pool, {
      event_type: "test.ok",
      tenant_id: "acme",
      aggregate_type: "test",
      aggregate_id: agg,
      payload: { x: 1 },
    });
    await insertOutboxEvent(pool, {
      event_type: "test.bad",
      tenant_id: "acme",
      aggregate_type: "test",
      aggregate_id: agg,
      payload: { x: 2 },
    });
    await insertOutboxEvent(pool, {
      event_type: "test.unhandled",
      tenant_id: "acme",
      aggregate_type: "test",
      aggregate_id: agg,
      payload: { x: 3 },
    });
    const seen: string[] = [];
    const n = await dispatchOutboxOnce(pool, {
      "test.ok": async (e) => {
        seen.push(e.event_type);
      },
      "test.bad": async () => {
        throw new Error("handler 故障");
      },
    });
    expect(n).toBe(1);
    expect(seen).toEqual(["test.ok"]);
    const pending = await listOutbox(pool, {
      unprocessedOnly: true,
      limit: 500,
    });
    const mine = pending.filter((e) => e.aggregate_id === agg);
    const types = mine.map((e) => e.event_type).sort();
    expect(types).toEqual(["test.bad", "test.unhandled"]);
    const bad = mine.find((e) => e.event_type === "test.bad")!;
    expect(bad.last_error).toBe("handler 故障");
    expect(bad.attempts).toBe(1);
    // 清理
    await pool.query(`DELETE FROM outbox WHERE aggregate_id=$1`, [agg]);
  });
});
