import { Pool } from "pg";

let pool: Pool | undefined;

/** 进程级连接池（测试与应用共用；app close 时经 closePool 释放） */
export function getPool(): Pool {
  if (!pool) {
    const dsn = process.env["DATABASE_URL"];
    if (!dsn) {
      throw new Error(
        "缺少环境变量 DATABASE_URL（复制 .env.example 为 .env，或通过环境注入）",
      );
    }
    pool = new Pool({ connectionString: dsn, max: 10 });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}
