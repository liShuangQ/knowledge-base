import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnvFile } from "../src/lib/env.js";
import { runMigrations } from "../src/scripts/migrate-lib.js";

loadEnvFile();
const dsn = process.env["DATABASE_URL"];
const hasDsn = Boolean(dsn);

/**
 * 集成测试：需要先 make up（PostgreSQL 就绪）。
 * hasDsn 为 false 仅发生在完全没有 DATABASE_URL 的极端环境（CI/本地都不会发生）。
 */
describe.skipIf(!hasDsn)("数据库迁移（集成）", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: dsn });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it("重复执行幂等：再次运行 0 个待执行", async () => {
    const first = await runMigrations(dsn!);
    expect(first.applied.length + first.skipped).toBeGreaterThan(0);
    const second = await runMigrations(dsn!);
    expect(second.applied).toHaveLength(0);
    expect(second.skipped).toBe(first.applied.length + first.skipped);
  });

  it("首批 7 张表全部存在", async () => {
    const expected = [
      "job",
      "outbox",
      "query_visibility_manifest",
      "source_acl",
      "source_document",
      "source_version",
      "tenant",
    ];
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [expected],
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual(expected);
  });
});
