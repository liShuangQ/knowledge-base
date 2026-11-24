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

  // ---- 产品化 P0-2（ADR-0007）：空间模型的不变量 ----

  it("021 空间模型：每个租户恰有一个默认空间、文档不悬空、有效规则视图存在", async () => {
    // 每个租户恰好一个默认空间，且固定 ID 为 default
    const defaults = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM tenant t
         LEFT JOIN space s ON s.tenant_id = t.tenant_id AND s.is_default
        GROUP BY t.tenant_id
       HAVING count(s.space_id) <> 1 OR min(s.space_id) <> 'default'`,
    );
    expect(defaults.rows).toEqual([]);
    // 没有归属到不存在空间的文档
    const orphans = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM source_document d
         LEFT JOIN space s ON s.tenant_id = d.tenant_id AND s.space_id = d.space_id
        WHERE s.space_id IS NULL`,
    );
    expect(orphans.rows[0]?.n).toBe(0);
    const view = await client.query(
      `SELECT 1 FROM information_schema.views
        WHERE table_schema = 'public' AND table_name = 'source_acl_effective'`,
    );
    expect(view.rowCount).toBe(1);
  });

  it("021 新建租户自动带出默认空间（触发器，不依赖代码路径）", async () => {
    const tenantId = `t-mig-probe-${Date.now()}`;
    try {
      await client.query(
        `INSERT INTO tenant (tenant_id, name) VALUES ($1, '迁移探针')`,
        [tenantId],
      );
      const spaces = await client.query<{
        space_id: string;
        is_default: boolean;
      }>(`SELECT space_id, is_default FROM space WHERE tenant_id = $1`, [
        tenantId,
      ]);
      expect(spaces.rows).toEqual([{ space_id: "default", is_default: true }]);
      // 不指定空间也能建档：落到默认空间
      const inserted = await client.query(
        `INSERT INTO source_document (tenant_id, doc_id) VALUES ($1, 'doc:mig-probe')
         RETURNING space_id`,
        [tenantId],
      );
      expect(inserted.rows[0].space_id).toBe("default");
    } finally {
      // 先删文档再删租户：source_document.tenant_id 对租户有外键（空间随租户级联删除）
      await client.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = 'doc:mig-probe'`,
        [tenantId],
      );
      await client.query(`DELETE FROM tenant WHERE tenant_id = $1`, [tenantId]);
    }
  });
});
