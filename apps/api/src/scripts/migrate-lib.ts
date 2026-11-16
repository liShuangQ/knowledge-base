import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { repoRootOrCwd } from "../lib/env.js";

export interface MigrationResult {
  applied: string[];
  skipped: number;
}

const MIGRATIONS_TABLE = "schema_migrations";

/** 顺序应用 infra/migrations/*.sql；每个文件一个事务；记录 sha256 校验和。
 *  幂等：已应用则跳过；已应用但内容被修改则拒绝执行（fail closed）。 */
export async function runMigrations(
  connectionString: string,
): Promise<MigrationResult> {
  const migrationsDir = path.join(repoRootOrCwd(), "infra", "migrations");
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (files.length === 0) {
    throw new Error(`迁移目录为空: ${migrationsDir}`);
  }

  const checksumOf = (file: string): string =>
    createHash("sha256")
      .update(readFileSync(path.join(migrationsDir, file), "utf8"))
      .digest("hex");

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
        filename   TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<{ filename: string; checksum: string }>(
      `SELECT filename, checksum FROM ${MIGRATIONS_TABLE}`,
    );
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

    const pending: string[] = [];
    for (const file of files) {
      const prev = applied.get(file);
      if (prev === undefined) {
        pending.push(file);
      } else if (prev !== checksumOf(file)) {
        throw new Error(`迁移文件已被修改，拒绝执行（需人工裁定）: ${file}`);
      }
    }

    for (const file of pending) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO ${MIGRATIONS_TABLE} (filename, checksum) VALUES ($1, $2)`,
          [file, checksumOf(file)],
        );
        await client.query("COMMIT");
        console.log(`applied: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
    return { applied: pending, skipped: files.length - pending.length };
  } finally {
    await client.end();
  }
}
