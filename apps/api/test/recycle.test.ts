/**
 * 回收站（产品化 P0-3 / ADR-0008）。真实 PG + OS + RustFS + Keycloak（make test-recycle）。
 *
 * 验收口径（ADR-0008）：
 * - 删除后立即不可见（沿用删除闭环），同时有删除登记：谁删的、保留期到何时；
 * - 恢复 = 原文件落一个新版本重新走管线：恢复后授权状态一致（原来有权的可见、无权的不可见），
 *   旧引用不复活（恢复前打开过、恢复后已失效的证据引用仍然是 404）；
 * - 只有 kb-admin 能恢复；重复恢复 409；审计留痕；保留期可按租户配置。
 */
import { Client, Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { indexVersion, OpenSearchClient } from "@kb/retrieval";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";
import { cleanupDocs, makeIndexDeps, seedAndPublish } from "./querySeed.js";
import {
  objectStoreConfigFromEnv,
  S3ObjectStore,
} from "../src/lib/objectStore.js";
import { runJobBatch } from "../src/services/runner.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps =
  Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && hasDatabase;
const d = hasDeps ? describe : describe.skip;

const TENANT = "tenant:a";
const tag = Date.now().toString(36);
const DOC = `doc:recycle-${tag}`;
const MARK = `回收站标记${tag}`;
const FIN = {
  principal_type: "group",
  principal_id: "group:finance",
  effect: "allow",
};

d("回收站（集成，ADR-0008）", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let db: Client;
  let alice = "";
  let bob = "";
  let admin = "";
  let evidenceId = "";

  async function api(
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    token?: string,
    payload?: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.inject({
      method,
      url,
      headers: token ? auth(token) : {},
      ...(payload !== undefined ? { payload } : {}),
    });
    return {
      status: res.statusCode,
      body: res.json() as Record<string, unknown>,
    };
  }

  /** 跑若干轮任务直到文档的当前版本到达目标状态（或轮数用尽） */
  async function runUntilVersion(
    docId: string,
    versionId: string,
    status: string,
  ): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const r = await db.query<{ done: boolean }>(
        `SELECT (v.status = $4) AS done FROM source_version v
          WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3`,
        [TENANT, docId, versionId, status],
      );
      if (r.rows[0]?.done === true) return;
      await runJobBatch(app.jobDeps, `recycle-test-${tag}`);
    }
    const state = await db.query(
      `SELECT status FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [TENANT, docId, versionId],
    );
    throw new Error(`等待状态 ${status} 超时：${JSON.stringify(state.rows)}`);
  }

  beforeAll(async () => {
    if (!hasDeps) return;
    const { migrateWithLock } = await import("./helpers.js");
    await migrateWithLock();
    app = await buildTestApp();
    pool = new Pool({ connectionString: dsn });
    db = new Client({ connectionString: dsn });
    await db.connect();
    [alice, bob, admin] = await Promise.all([
      fetchToken("alice"),
      fetchToken("bob"),
      fetchToken("admin"),
    ]);
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const deps = makeIndexDeps(pool, os);
    await cleanupDocs(deps, TENANT, [DOC]);
    await seedAndPublish(deps, {
      tenantId: TENANT,
      docId: DOC,
      versionId: `ver:recycle-a-${tag}`,
      filename: "回收站用例.md",
      acl: [FIN],
      blocks: [
        {
          block_id: `blk-recycle-${tag}`,
          type: "paragraph",
          text: `差旅住宿报销上限 检索标记 ${MARK}：每晚 550 元。`,
          section_path: ["差旅"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    // 种子只登记了 storage_key，没有真的写对象；生产上传的删除闭环以「原文件在对象存储里」为前提。
    // 按登记的 key 补写真实字节，恢复才有东西可取
    const objectStore = new S3ObjectStore({
      ...objectStoreConfigFromEnv(),
      region: process.env["S3_REGION"] ?? "us-east-1",
    });
    await objectStore.ensureBucket();
    const seeded = await db.query<{ storage_key: string }>(
      `SELECT storage_key FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY recorded_at DESC LIMIT 1`,
      [TENANT, DOC],
    );
    await objectStore.putImmutable(
      seeded.rows[0]!.storage_key,
      Buffer.from(`# 回收站用例\n\n${MARK}：每晚 550 元。`),
      "text/markdown",
    );

    // 发布后发起一次问答，留一条证据引用：恢复之后它必须保持失效（不复活）
    const q = await api("POST", "/query", alice, {
      question: `回收站标记 ${MARK} 的住宿报销上限是多少`,
    });
    expect(q.status).toBe(200);
    evidenceId = (
      q.body.evidence as { evidence_id: string; doc_id: string }[]
    ).find((e) => e.doc_id === DOC)!.evidence_id;
    expect(
      (
        await api(
          "GET",
          `/query/evidence/${encodeURIComponent(evidenceId)}`,
          alice,
        )
      ).status,
    ).toBe(200);
  }, 180_000);

  afterAll(async () => {
    if (!hasDeps) return;
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const deps = makeIndexDeps(pool, os);
    await cleanupDocs(deps, TENANT, [DOC]).catch(() => undefined);
    // 登记 / 任务 / 事件随文档级联或按 doc_id 清理（测试期间容器是停的，任务没人消费）
    await db.query(
      `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = $2`,
      [TENANT, DOC],
    );
    await db.query(
      `DELETE FROM outbox WHERE tenant_id = $1 AND aggregate_id LIKE $2`,
      [TENANT, `${DOC}%`],
    );
    await db.query(
      `DELETE FROM query_run q WHERE tenant_id = $1 AND NOT EXISTS (
         SELECT 1 FROM query_evidence e WHERE e.query_id = q.id)`,
      [TENANT],
    );
    await pool.end();
    await db.end();
    await app.close();
  });

  it("删除：内容立即不可见，登记含删除人与保留期到期时间", async () => {
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(DOC)}`, admin, {
          reason: "回收站用例",
        })
      ).status,
    ).toBe(200);
    // 普通用户立即不可见
    const list = await api(
      "GET",
      `/documents?q=${encodeURIComponent(DOC)}`,
      alice,
    );
    expect(
      (list.body.items as { doc_id: string }[]).map((i) => i.doc_id),
    ).toEqual([]);
    // 证据引用立即失效
    expect(
      (
        await api(
          "GET",
          `/query/evidence/${encodeURIComponent(evidenceId)}`,
          alice,
        )
      ).status,
    ).toBe(404);

    const reg = await db.query<{
      deleted_by: string;
      due_at: Date;
      reason: string;
    }>(
      `SELECT deleted_by, reason, deleted_at, due_at FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
      [TENANT, DOC],
    );
    expect(reg.rows).toHaveLength(1);
    expect(reg.rows[0]!.deleted_by).toBe("user:user-admin");
    expect(reg.rows[0]!.reason).toBe("回收站用例");
    const days =
      (reg.rows[0]!.due_at.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);

    const bin = await api(
      "GET",
      `/admin/recycle?q=${encodeURIComponent(DOC)}`,
      admin,
    );
    expect(bin.status).toBe(200);
    const item = (bin.body.items as Record<string, unknown>[]).find(
      (i) => i.doc_id === DOC,
    );
    expect(item).toMatchObject({ status: "deleted", overdue: false });
  });

  it("恢复：原文件落新版本重新发布；授权一致；旧引用不复活；审计留痕", async () => {
    const res = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
      admin,
    );
    expect(res.status).toBe(200);
    const newVersion = res.body.version_id as string;
    expect(newVersion).toMatch(/-r\d+$/);
    expect(newVersion).not.toBe(`ver:recycle-a-${tag}`);

    // 扫描段走真实任务（api 执行器）；解析段由 Python Worker 完成，make test-recycle 期间
    // Worker 是停的——按其他索引类测试的做法直插解析产物（DocumentIR），再用真实的
    // indexVersion 发布路径走完（与管线发布是同一段代码）
    await runUntilVersion(DOC, newVersion, "parsing");
    const irRow = await db.query<{
      ir: unknown;
    }>(
      `SELECT ir FROM document_ir
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(irRow.rows.length).toBeGreaterThan(0);
    await db.query(
      `INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version, parser_name,
          parser_version, engines, content_hash, ir_hash, ir, quality_status)
       VALUES ($1, $2, $3, 1, 'test', '1.0.0', '{}', $4, $5, $6, 'passed')
       ON CONFLICT DO NOTHING`,
      [
        TENANT,
        DOC,
        newVersion,
        `sha256:${newVersion}`,
        `sha256:${newVersion}`,
        JSON.stringify(irRow.rows[0]!.ir),
      ],
    );
    await db.query(
      `UPDATE source_version SET status = 'quality_checked', updated_at = now()
        WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
      [TENANT, DOC, newVersion],
    );
    await indexVersion(
      makeIndexDeps(
        pool,
        new OpenSearchClient(process.env["OPENSEARCH_NODE"]!),
      ),
      { tenantId: TENANT, docId: DOC, versionId: newVersion },
    );
    const manifest = await db.query<{
      blocked: boolean;
      current: string | null;
    }>(
      `SELECT blocked, current_version_id AS current FROM query_visibility_manifest
        WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(manifest.rows[0]).toMatchObject({
      blocked: false,
      current: newVersion,
    });

    // 授权一致：finance 组的 alice 可见；hr 组的 bob 不可见
    const list = await api(
      "GET",
      `/documents?q=${encodeURIComponent(DOC)}`,
      alice,
    );
    expect(
      (list.body.items as { doc_id: string }[]).map((i) => i.doc_id),
    ).toEqual([DOC]);
    const forBob = await api(
      "GET",
      `/documents?q=${encodeURIComponent(DOC)}`,
      bob,
    );
    expect(forBob.body.items).toEqual([]);
    expect(
      (await api("GET", `/documents/${encodeURIComponent(DOC)}`, alice)).status,
    ).toBe(200);

    // 旧引用不复活：恢复前失效的证据引用仍然打不开
    expect(
      (
        await api(
          "GET",
          `/query/evidence/${encodeURIComponent(evidenceId)}`,
          alice,
        )
      ).status,
    ).toBe(404);

    const reg = await db.query<{ status: string; restored_by: string }>(
      `SELECT status, restored_by FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(reg.rows[0]).toMatchObject({
      status: "restored",
      restored_by: "user:user-admin",
    });
    const audit = await db.query<{ reason: string }>(
      `SELECT reason FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.restored' AND resource_id = $2
        ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(audit.rows[0]!.reason).toBe(`version=${newVersion}`);
    const bin = await api(
      "GET",
      `/admin/recycle?q=${encodeURIComponent(DOC)}`,
      admin,
    );
    expect(
      (bin.body.items as Record<string, unknown>[]).find(
        (i) => i.doc_id === DOC,
      ),
    ).toMatchObject({ status: "restored" });

    // 重复恢复 409
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
          admin,
        )
      ).status,
    ).toBe(409);
  });

  it("删除后再次删除登记新条目并可再次恢复；非管理员 403；未知文档 404", async () => {
    // 再删一次：产生新的「回收站中」登记（历史 restored 行保留）
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(DOC)}`, admin, {
          reason: "再次删除",
        })
      ).status,
    ).toBe(200);
    const rows = await db.query<{ status: string }>(
      `SELECT status FROM document_deletion WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id`,
      [TENANT, DOC],
    );
    expect(rows.rows.map((r) => r.status)).toEqual(["restored", "deleted"]);
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
          alice,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent("doc:no-such-doc")}/restore`,
          admin,
        )
      ).status,
    ).toBe(404);
    // 清理：把最后一轮恢复掉，避免残留「回收站中」登记（文档行由 afterAll 的 cleanupDocs 级联清掉）
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
          admin,
        )
      ).status,
    ).toBe(200);
  });

  it("保留期按租户配置：改 7 天后新删除的登记按 7 天到期", async () => {
    expect(
      (
        await api("PUT", "/admin/quotas/tenant:a", admin, {
          recycle_retention_days: 7,
        })
      ).status,
    ).toBe(200);
    try {
      expect(
        (
          await api("DELETE", `/documents/${encodeURIComponent(DOC)}`, admin, {
            reason: "保留期用例",
          })
        ).status,
      ).toBe(200);
      const reg = await db.query<{ due_at: Date }>(
        `SELECT due_at FROM document_deletion
          WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
        [TENANT, DOC],
      );
      const days =
        (reg.rows[0]!.due_at.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
      expect(days).toBeGreaterThan(6);
      expect(days).toBeLessThan(8);
      const bin = await api(
        "GET",
        `/admin/recycle?q=${encodeURIComponent(DOC)}`,
        admin,
      );
      expect(
        (bin.body.items as { overdue: boolean; status: string }[]).find(
          (i) => i.status === "deleted",
        )!.overdue,
      ).toBe(false);
    } finally {
      expect(
        (
          await api("PUT", "/admin/quotas/tenant:a", admin, {
            recycle_retention_days: 30,
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await api("PUT", "/admin/quotas/tenant:a", admin, {
          recycle_retention_days: 0,
        })
      ).status,
    ).toBe(400);
  });
});
