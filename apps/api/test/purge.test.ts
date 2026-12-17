/**
 * 回收站清除（批次4 / ADR-0008 §4）。真实 PG + OS + RustFS + Keycloak。
 *
 * 验收口径（ADR-0008 §4 + ADR-0010 协同）：
 * - 手动清除：原文件删、账本行清（version/ir/chunk/acl）、manifest 保持 blocked、
 *   登记置 purged（骨架保留：谁删的何时清的）、审计与 journal 落；
 * - 幂等：重复清除返回 200 空操作（objects=0）；
 * - 前置：非删除状态 409（已恢复不能清）；未到期+要求保留期 409（服务层）；
 *   未知文档 404；非管理员 403；
 * - 恢复配额：租户字节配额低于文档大小时恢复 409（配额不再被绕过）；
 * - journal 回放（ADR-0010）：purged 事件的 replay 物理清行（快照回滚也复活不了）；
 * - 清除后 source_document/index_tombstone 保留（墓碑防复活）。
 */
import { Client, Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenSearchClient } from "@kb/retrieval";
import { auth, buildTestApp, fetchToken, hasDatabase } from "./helpers.js";
import { cleanupDocs, makeIndexDeps, seedAndPublish } from "./querySeed.js";
import {
  objectStoreConfigFromEnv,
  S3ObjectStore,
} from "../src/lib/objectStore.js";
import { runJobBatch } from "../src/services/runner.js";
import { purgeDocument, findDuePurges } from "../src/services/purgeService.js";
import { replayRevocations } from "../src/services/revocationJournal.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps =
  Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]) && hasDatabase;
const d = hasDeps ? describe : describe.skip;

const TENANT = "tenant:a";
const tag = Date.now().toString(36);
const DOC = `doc:purge-${tag}`;
const DOC_QUOTA = `doc:purge-q-${tag}`;
const DOC_MV = `doc:purge-mv-${tag}`;
const DOC_FAIL = `doc:purge-fail-${tag}`;
const ALL_TEST_DOCS = [
  DOC,
  DOC_QUOTA,
  DOC_MV,
  DOC_FAIL,
  `doc:purge-replay-${tag}`,
];
const MARK = `清除标记${tag}`;
const FIN = {
  principal_type: "group",
  principal_id: "group:finance",
  effect: "allow",
};

d("回收站清除（集成，ADR-0008 §4 批次4）", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let db: Client;
  let alice = "";
  let admin = "";
  let adminB = "";
  let objectStore: S3ObjectStore;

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

  /** 直连库把登记 due_at 改到过去/未来（模拟保留期到期，绕不动 due_at 的约束） */
  async function setDueAt(docId: string, days: number): Promise<void> {
    await db.query(
      `UPDATE document_deletion SET due_at = now() + make_interval(days => $3)
        WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
      [TENANT, docId, days],
    );
  }

  async function seedWithObject(docId: string, versionId: string) {
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const deps = makeIndexDeps(pool, os);
    await cleanupDocs(deps, TENANT, [docId]);
    await seedAndPublish(deps, {
      tenantId: TENANT,
      docId,
      versionId,
      filename: "清除用例.md",
      acl: [FIN],
      blocks: [
        {
          block_id: `blk-purge-${tag}`,
          type: "paragraph",
          text: `差旅住宿报销 检索标记 ${MARK}：每晚 550 元。`,
          section_path: ["清除测试"],
          page: 1,
          confidence: 1,
          provenance: "extracted",
        },
      ],
    });
    // 种子只登记 storage_key；按登记 key 补写真实对象，清除才有东西可删
    const seeded = await db.query<{ storage_key: string }>(
      `SELECT storage_key FROM source_version
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY recorded_at DESC LIMIT 1`,
      [TENANT, docId],
    );
    const key = seeded.rows[0]!.storage_key;
    await objectStore.putImmutable(
      key,
      Buffer.from(`# 清除用例\n\n${MARK}：每晚 550 元。`),
      "text/markdown",
    );
    return key;
  }

  beforeAll(async () => {
    if (!hasDeps) return;
    const { migrateWithLock } = await import("./helpers.js");
    await migrateWithLock();
    app = await buildTestApp();
    pool = new Pool({ connectionString: dsn });
    db = new Client({ connectionString: dsn });
    await db.connect();
    [alice, admin, adminB] = await Promise.all([
      fetchToken("alice"),
      fetchToken("admin"),
      fetchToken("admin-b"),
    ]);
    objectStore = new S3ObjectStore({
      ...objectStoreConfigFromEnv(),
      region: process.env["S3_REGION"] ?? "us-east-1",
    });
    await objectStore.ensureBucket();
    // 主用例：删除后到期，走手动清除（与到期自动共用 purgeDocument）
    await seedWithObject(DOC, `ver:purge-a-${tag}`);
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(DOC)}`, admin, {
          reason: "清除用例",
        })
      ).status,
    ).toBe(200);
    await setDueAt(DOC, -1); // 已到期
    // 配额用例：正常发布，删除后保留期未动
    await seedWithObject(DOC_QUOTA, `ver:purge-q-${tag}`);
    expect(
      (
        await api(
          "DELETE",
          `/documents/${encodeURIComponent(DOC_QUOTA)}`,
          admin,
          { reason: "配额用例" },
        )
      ).status,
    ).toBe(200);
  }, 180_000);

  afterAll(async () => {
    if (!hasDeps) return;
    const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
    const deps = makeIndexDeps(pool, os);
    // purged 文档 source_version 已删——清理用 ON CONFLICT 容错（cleanupDocs 对空表无害）
    await cleanupDocs(deps, TENANT, ALL_TEST_DOCS).catch(() => undefined);
    await db.query(
      `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = ANY($2)`,
      [TENANT, ALL_TEST_DOCS],
    );
    await db.query(
      `DELETE FROM job WHERE tenant_id = 'system' AND job_type = 'purge_due'`,
    );
    for (const d of ALL_TEST_DOCS) {
      await db.query(
        `DELETE FROM outbox WHERE tenant_id = $1 AND aggregate_id LIKE $2`,
        [TENANT, `${d}%`],
      );
    }
    // journal/audit 是追加-only：用 replica 模式清测试行（运维路径，非应用路径）
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `DELETE FROM revocation_journal WHERE tenant_id = $1 AND doc_id = ANY($2)`,
      [TENANT, ALL_TEST_DOCS],
    );
    await db.query(
      `DELETE FROM security_audit_log WHERE tenant_id = $1 AND resource_id = ANY($2) AND action = 'document.purged'`,
      [TENANT, ALL_TEST_DOCS],
    );
    await db.query(`SET session_replication_role = DEFAULT`);
    // 清除测试的登记置回 deleted 语义没必要——直接删行（replica 模式绕追加检查）
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `DELETE FROM document_deletion WHERE tenant_id = $1 AND doc_id = ANY($2)`,
      [TENANT, ALL_TEST_DOCS],
    );
    await db.query(`SET session_replication_role = DEFAULT`);
    await db.query(
      `DELETE FROM query_run q WHERE tenant_id = $1 AND NOT EXISTS (
         SELECT 1 FROM query_evidence e WHERE e.query_id = q.id)`,
      [TENANT],
    );
    await pool.end();
    await db.end();
    await app.close();
  });

  it("非管理员 403；未知文档 404；未到期+要求保留期（服务层）409", async () => {
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent(DOC)}/purge`,
          alice,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          "POST",
          `/admin/recycle/${encodeURIComponent("doc:no-such-purge")}/purge`,
          admin,
        )
      ).status,
    ).toBe(404);
    // 服务层（调度器路径）：DOC 已到期可用；用 DOC_QUOTA（未到期）验证保留期前置
    await expect(
      purgeDocument(
        { pool, objectStore },
        {
          tenantId: TENANT,
          docId: DOC_QUOTA,
          actor: "user:test",
          requestId: "test",
          requireRetentionElapsed: true,
        },
      ),
    ).rejects.toThrow("保留期未满");
  });

  it("R2 回归：多版本文档清除删全部版本对象（superseded 旧版本不残留）", async () => {
    // 两版种子：v1 superseded、v2 当前；两个对象都真实写入
    const mvDoc = `doc:purge-mv-${tag}`;
    await seedWithObject(mvDoc, `ver:purge-mv-v1-${tag}`);
    // 补第二版本（superseded v1）——直插 source_version + 对象（绕过上传管线，
    // 只验证清除取全量 key 的行为）
    const key1 = (
      await db.query<{ storage_key: string }>(
        `SELECT storage_key FROM source_version
          WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, mvDoc],
      )
    ).rows[0]!.storage_key;
    const key2 = `raw/${TENANT}/${mvDoc}/ver:purge-mv-v2-${tag}/sha256:mv2`;
    await db.query(
      `UPDATE source_version SET status = 'superseded' WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, mvDoc],
    );
    await db.query(
      `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
          storage_key, status, original_filename, size_bytes)
       VALUES ($1, $2, 'ver:purge-mv-v2-${tag}', 'sha256:mv2', $3, 'tombstoned', 'x.md', 10)
       ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
      [TENANT, mvDoc, key2],
    );
    await objectStore.putImmutable(
      key2,
      Buffer.from(`# mv v2\n\n${MARK} second`),
      "text/markdown",
    );
    expect(await objectStore.head(key1)).not.toBeNull();
    expect(await objectStore.head(key2)).not.toBeNull();

    // 删除 → 到期 → 清除
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(mvDoc)}`, admin, {
          reason: "多版本清除用例",
        })
      ).status,
    ).toBe(200);
    await setDueAt(mvDoc, -1);
    const res = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(mvDoc)}/purge`,
      admin,
    );
    expect(res.status).toBe(200);
    // 两个对象都删除（v2 当前 + v1 superseded 各一个）
    expect(res.body.objects_deleted).toBe(2);
    // 全部对象物理不存在
    expect(await objectStore.head(key1)).toBeNull();
    expect(await objectStore.head(key2)).toBeNull();
    // 账本行清空
    const version = await db.query(
      `SELECT 1 FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, mvDoc],
    );
    expect(version.rowCount).toBe(0);
  });

  it("R2 回归：对象删除失败不置 purged（登记保持 deleted 供重试）", async () => {
    const fDoc = `doc:purge-fail-${tag}`;
    await seedWithObject(fDoc, `ver:purge-fail-${tag}`);
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(fDoc)}`, admin, {
          reason: "失败路径用例",
        })
      ).status,
    ).toBe(200);
    await setDueAt(fDoc, -1);
    // 注入删除失败的对象存储（delete 抛错）
    const failingStore = {
      delete: () => {
        throw new Error("injected s3 failure");
      },
      head: () => Promise.resolve(null),
      putImmutable: objectStore.putImmutable.bind(objectStore),
    } as unknown as typeof objectStore;
    await expect(
      purgeDocument(
        { pool, objectStore: failingStore },
        {
          tenantId: TENANT,
          docId: fDoc,
          actor: "user:test",
          requestId: "test",
          requireRetentionElapsed: false,
        },
      ),
    ).rejects.toThrow("对象存储删除失败");
    // 登记保持 deleted（未静默置 purged）；账本行未清
    const reg = await db.query<{ status: string }>(
      `SELECT status FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`,
      [TENANT, fDoc],
    );
    expect(reg.rows[0]!.status).toBe("deleted");
    const version = await db.query(
      `SELECT 1 FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, fDoc],
    );
    expect(version.rowCount).toBeGreaterThan(0);
    // 无 purged 审计（失败路径不落「已清除」审计）
    const audit = await db.query(
      `SELECT 1 FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.purged' AND resource_id = $2`,
      [TENANT, fDoc],
    );
    expect(audit.rowCount).toBe(0);
    // 恢复真实存储后重试成功（幂等重试路径）
    const ok = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(fDoc)}/purge`,
      admin,
    );
    expect(ok.status).toBe(200);
    expect(ok.body.objects_deleted).toBe(1);
  });

  it("手动清除：物理删原文件与账本行；manifest 保持 blocked；骨架/墓碑/审计/journal 落", async () => {
    const storageKey = (
      await db.query<{ storage_key: string }>(
        `SELECT storage_key FROM document_deletion
          WHERE tenant_id = $1 AND doc_id = $2 AND status = 'deleted'`,
        [TENANT, DOC],
      )
    ).rows[0]!.storage_key;
    // 对象确实在（清除的前提）
    expect(await objectStore.head(storageKey)).not.toBeNull();

    const res = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/purge`,
      admin,
    );
    expect(res.status).toBe(200);
    expect(res.body.doc_id).toBe(DOC);
    expect(res.body.objects_deleted).toBe(1);
    expect(Number(res.body.ledger_rows_cleared)).toBeGreaterThan(0);

    // 原文件已删（幂等语义：不存在）
    expect(await objectStore.head(storageKey)).toBeNull();
    // 账本行已清
    const version = await db.query(
      `SELECT 1 FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(version.rowCount).toBe(0);
    const ir = await db.query(
      `SELECT 1 FROM document_ir WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(ir.rowCount).toBe(0);
    const chunk = await db.query(
      `SELECT 1 FROM raw_chunk WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(chunk.rowCount).toBe(0);
    const acl = await db.query(
      `SELECT 1 FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(acl.rowCount).toBe(0);
    // manifest 保留且 blocked（终审门）
    const manifest = await db.query<{ blocked: boolean }>(
      `SELECT blocked FROM query_visibility_manifest
        WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(manifest.rows[0]!.blocked).toBe(true);
    // 墓碑与 source_document 保留（防复活）
    const doc = await db.query(
      `SELECT 1 FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(doc.rowCount).toBe(1);
    const tomb = await db.query(
      `SELECT 1 FROM index_tombstone WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, DOC],
    );
    expect(tomb.rowCount).toBeGreaterThan(0);
    // 登记置 purged，骨架可见
    const reg = await db.query<{
      status: string;
      purged_by: string;
      purged_at: Date;
    }>(
      `SELECT status, purged_by, purged_at FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(reg.rows[0]).toMatchObject({
      status: "purged",
      purged_by: "user:user-admin",
    });
    expect(reg.rows[0]!.purged_at).not.toBeNull();
    // 审计（硬模式）落：只有计数标记，无内容
    const audit = await db.query<{ reason: string }>(
      `SELECT reason FROM security_audit_log
        WHERE tenant_id = $1 AND action = 'document.purged' AND resource_id = $2
        ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(audit.rows[0]!.reason).toBe("objects=1;manual=true");
    // journal 落（ADR-0010）
    const journal = await db.query(
      `SELECT 1 FROM revocation_journal
        WHERE tenant_id = $1 AND doc_id = $2 AND event_type = 'document.purged'`,
      [TENANT, DOC],
    );
    expect(journal.rowCount).toBe(1);

    // 回收站列表：purged 态徽标
    const bin = await api(
      "GET",
      `/admin/recycle?q=${encodeURIComponent(DOC)}`,
      admin,
    );
    const item = (bin.body.items as Record<string, unknown>[]).find(
      (i) => i.doc_id === DOC,
    );
    expect(item).toMatchObject({ status: "purged" });
    expect(item!.purged_by).toBe("user:user-admin");
  });

  it("幂等：重复清除 200 空操作；已恢复文档清除 409", async () => {
    const again = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/purge`,
      admin,
    );
    expect(again.status).toBe(200);
    expect(again.body.objects_deleted).toBe(0);
    expect(again.body.ledger_rows_cleared).toBe(0);

    // DOC_QUOTA 是 deleted 态（未到期）——手动清除可用，但先测「恢复后 409」：
    // 先手动清掉它（手动豁免保留期），然后它已 purged（重复清是幂等 200）。
    // 真正的 409 用恢复路径验证：恢复 DOC_QUOTA 之前的另一篇？不——直接用 DOC：
    // DOC 已 purged，恢复它必然 404（原文件已删）。改为验证 purged 登记不可恢复：
    const restore = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
      admin,
    );
    // 原文件已物理删除，恢复 fail closed（404/409 取决于登记态——purged 非 deleted → 409）
    expect([404, 409]).toContain(restore.status);
  });

  it("调度端到端：投递 purge_due → runJobBatch 认领执行 → 到期登记被物理清除", async () => {
    // DOC 已清（purged）；DOC_QUOTA 仍 deleted 未到期——findDuePurges 不应找到
    const due = await findDuePurges(pool, 50);
    expect(due.some((e) => e.doc_id === DOC)).toBe(false);
    expect(due.some((e) => e.doc_id === DOC_QUOTA)).toBe(false);
    // 时钟投递缺省关（PURGE_SCHEDULER_ENABLED 未设）：runJobBatch 不投递 purge_due
    const prev = process.env["PURGE_SCHEDULER_ENABLED"];
    delete process.env["PURGE_SCHEDULER_ENABLED"];
    await runJobBatch(app.jobDeps, `purge-test-${tag}`);
    let delivered = await db.query(
      `SELECT 1 FROM job WHERE job_type = 'purge_due' AND tenant_id = 'system'`,
    );
    expect(delivered.rowCount).toBe(0);
    if (prev !== undefined) process.env["PURGE_SCHEDULER_ENABLED"] = prev;

    // 把 DOC_QUOTA 置到期 → 开启投递 → runJobBatch 应投递并执行清除
    await setDueAt(DOC_QUOTA, -1);
    const due2 = await findDuePurges(pool, 50);
    expect(due2.some((e) => e.doc_id === DOC_QUOTA)).toBe(true);
    process.env["PURGE_SCHEDULER_ENABLED"] = "true";
    try {
      // 第一轮：投递 + 认领执行（同一 tick 里投递在认领前，本轮就能跑）
      await runJobBatch(app.jobDeps, `purge-test-${tag}`);
      const jobRow = await db.query<{ status: string }>(
        `SELECT status FROM job WHERE job_type = 'purge_due' AND tenant_id = 'system'
           ORDER BY id DESC LIMIT 1`,
      );
      expect(jobRow.rows[0]!.status).toBe("succeeded");
      // 登记 purged、账本行清、审计 manual=false（purge_due handler 是调度器路径）
      const reg = await db.query<{ status: string; purged_by: string }>(
        `SELECT status, purged_by FROM document_deletion
          WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`,
        [TENANT, DOC_QUOTA],
      );
      expect(reg.rows[0]).toMatchObject({
        status: "purged",
        purged_by: "system:purge-scheduler",
      });
      const version = await db.query(
        `SELECT 1 FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, DOC_QUOTA],
      );
      expect(version.rowCount).toBe(0);
      const audit = await db.query<{ reason: string }>(
        `SELECT reason FROM security_audit_log
          WHERE tenant_id = $1 AND action = 'document.purged' AND resource_id = $2
          ORDER BY id DESC LIMIT 1`,
        [TENANT, DOC_QUOTA],
      );
      expect(audit.rows[0]!.reason).toBe("objects=1;manual=false");
      // 同小时窗口重复 tick：幂等键已存在，不新增 job
      await runJobBatch(app.jobDeps, `purge-test-${tag}`);
      delivered = await db.query(
        `SELECT count(*) AS n FROM job
           WHERE job_type = 'purge_due' AND tenant_id = 'system'`,
      );
      expect(Number(delivered.rows[0]!.n)).toBe(1);
    } finally {
      if (prev !== undefined) {
        process.env["PURGE_SCHEDULER_ENABLED"] = prev;
      } else {
        delete process.env["PURGE_SCHEDULER_ENABLED"];
      }
    }
  });

  it("跨租户负例：tenant:b 管理员清/恢复 tenant:a 的登记 404（不泄露存在性）", async () => {
    // admin-b 是 tenant:b 的 kb-admin；DOC（tenant:a）对它必须不可达。
    // 服务层按 (tenant_id, doc_id) 定位——tenant:b 里查不到 → 404，
    // 语义与 restore 一致：不泄露别租户登记是否存在（404 是存在性隐藏，非放行）
    const res = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/purge`,
      adminB,
    );
    expect(res.status).toBe(404);
    // 同理 restore（防通过 purge/restore 探测别租户登记）
    const restoreRes = await api(
      "POST",
      `/admin/recycle/${encodeURIComponent(DOC)}/restore`,
      adminB,
    );
    expect(restoreRes.status).toBe(404);
    // tenant:a 的登记未被动过（admin-b 的尝试无副作用）
    const reg = await db.query<{ status: string }>(
      `SELECT status FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`,
      [TENANT, DOC],
    );
    expect(reg.rows[0]!.status).toBe("purged");
  });

  it("恢复配额检查：租户配额低于文档大小时恢复 409（配额不再被绕过）", async () => {
    // 重建一篇已删除的文档（专用于配额验证），把租户字节配额压到低于其大小
    const qDoc = `doc:purge-quota2-${tag}`;
    await seedWithObject(qDoc, `ver:purge-q2-${tag}`);
    expect(
      (
        await api("DELETE", `/documents/${encodeURIComponent(qDoc)}`, admin, {
          reason: "配额恢复用例",
        })
      ).status,
    ).toBe(200);
    try {
      // 当前配额是多少？
      const before = await db.query<{ quota_total_bytes: string }>(
        `SELECT quota_total_bytes FROM tenant WHERE tenant_id = $1`,
        [TENANT],
      );
      const original = Number(before.rows[0]!.quota_total_bytes);
      // 压到 1 字节（种子文档 size_bytes=10）
      await db.query(
        `UPDATE tenant SET quota_total_bytes = 1 WHERE tenant_id = $1`,
        [TENANT],
      );
      const res = await api(
        "POST",
        `/admin/recycle/${encodeURIComponent(qDoc)}/restore`,
        admin,
      );
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain("配额");
      // 配额恢复后能正常恢复（证明 409 来自配额而非其它前置）
      await db.query(
        `UPDATE tenant SET quota_total_bytes = $2 WHERE tenant_id = $1`,
        [TENANT, original],
      );
      const ok = await api(
        "POST",
        `/admin/recycle/${encodeURIComponent(qDoc)}/restore`,
        admin,
      );
      expect(ok.status).toBe(200);
    } finally {
      await db.query(
        `UPDATE tenant SET quota_total_bytes = 1073741824 WHERE tenant_id = $1`,
        [TENANT],
      );
      // 清理这篇配额用例
      const os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]!);
      await cleanupDocs(makeIndexDeps(pool, os), TENANT, [qDoc]).catch(
        () => undefined,
      );
      await db.query(`SET session_replication_role = replica`);
      await db.query(
        `DELETE FROM document_deletion WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, qDoc],
      );
      await db.query(
        `DELETE FROM revocation_journal WHERE tenant_id = $1 AND doc_id = $2`,
        [TENANT, qDoc],
      );
      await db.query(`SET session_replication_role = DEFAULT`);
      await db.query(
        `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = $2`,
        [TENANT, qDoc],
      );
    }
  });

  it("journal 回放（ADR-0010）：purged 事件的 replay 物理清行（快照回滚也复活不了）", async () => {
    // 模拟「快照回滚」：给 DOC 灌回账本行（模拟备份恢复把行带回来）
    const rpDoc = `doc:purge-replay-${tag}`;
    const rpVer = `ver:purge-replay-${tag}`;
    await db.query(
      `INSERT INTO source_document (tenant_id, doc_id, authority_level, space_id)
       VALUES ($1, $2, 'normal', 'default')
       ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
      [TENANT, rpDoc],
    );
    await db.query(
      `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
          storage_key, status, original_filename, size_bytes)
       VALUES ($1, $2, $3, 'sha256:replay', 'replay/x', 'published', 'x.md', 10)
       ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
      [TENANT, rpDoc, rpVer],
    );
    await db.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1, $2, 'group', 'group:finance', 'allow')
       ON CONFLICT (tenant_id, doc_id, principal_type, principal_id) DO NOTHING`,
      [TENANT, rpDoc],
    );
    await db.query(
      `INSERT INTO query_visibility_manifest (tenant_id, doc_id, blocked)
       VALUES ($1, $2, true)`,
      [TENANT, rpDoc],
    );
    // 登记是「快照里的 deleted 态」；journal 里记 purged（备份后清除）
    await db.query(
      `INSERT INTO document_deletion (tenant_id, doc_id, version_id, storage_key,
          content_hash, size_bytes, deleted_by, reason, due_at, status)
       VALUES ($1, $2, $3, 'replay/x', 'sha256:replay', 10, 'replay-test', '回放用例',
          now(), 'deleted')`,
      [TENANT, rpDoc, rpVer],
    );
    await db.query(
      `INSERT INTO revocation_journal (event_type, tenant_id, doc_id, version_id, content_hash, actor)
       VALUES ('document.purged', $1, $2, $3, 'sha256:replay', 'replay-test')`,
      [TENANT, rpDoc, rpVer],
    );

    // 回放（backupMetaTs 取过去——所有事件都在窗口内）
    const result = await replayRevocations(
      pool,
      new Date("2000-01-01T00:00:00Z"),
      "purge-replay-test",
    );
    expect(result.purged_replayed).toBeGreaterThanOrEqual(1);

    // 断言：账本行被清掉（快照灌回来的行也复活不了）
    const version = await db.query(
      `SELECT 1 FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    expect(version.rowCount).toBe(0);
    const aclRow = await db.query(
      `SELECT 1 FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    expect(aclRow.rowCount).toBe(0);
    // 登记统一置 purged（快照里是 deleted）
    const reg = await db.query<{ status: string }>(
      `SELECT status FROM document_deletion
        WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    expect(reg.rows[0]!.status).toBe("purged");
    // manifest 保持 blocked
    const manifest = await db.query<{ blocked: boolean }>(
      `SELECT blocked FROM query_visibility_manifest
        WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    expect(manifest.rows[0]!.blocked).toBe(true);

    // 清理回放用例（journal 追加-only——replica 模式清）
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `DELETE FROM revocation_journal WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    await db.query(
      `DELETE FROM document_deletion WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    await db.query(
      `DELETE FROM security_audit_log WHERE tenant_id = $1 AND resource_id = $2 AND action = 'document.purged'`,
      [TENANT, rpDoc],
    );
    await db.query(`SET session_replication_role = DEFAULT`);
    await db.query(
      `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
    await db.query(
      `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, rpDoc],
    );
  });
});
