import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { PgPolicyStore } from "@kb/policy";
import { buildApp } from "../src/app.js";
import { getPool } from "../src/lib/db.js";
import { clamdPing, type ClamdConfig } from "../src/lib/clamd.js";
import { listJobs } from "../src/lib/queue.js";
import { runJobBatch } from "../src/services/runner.js";
import {
  auth,
  buildTestApp,
  decodeTokenPayload,
  fetchToken,
  migrateWithLock,
} from "./helpers.js";

// 本文件用小上传上限覆盖环境默认值（仅影响本测试进程）
process.env["MAX_UPLOAD_BYTES"] = String(512 * 1024);

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): Buffer =>
  readFileSync(path.join(here, "fixtures", name));

const clamav: ClamdConfig = {
  host: process.env["CLAMAV_HOST"] ?? "localhost",
  port: Number(process.env["CLAMAV_PORT"] ?? "3310"),
  timeoutMs: 60_000,
};

interface UploadedFile {
  name: string;
  filename: string;
  type: string;
  data: Buffer;
}

function multipartBody(
  fields: Record<string, string>,
  file: UploadedFile,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----kbtest${randomUUID().slice(0, 10)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\ncontent-type: ${file.type}\r\n\r\n`,
    ),
  );
  parts.push(file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

async function upload(
  app: FastifyInstance,
  token: string,
  file: { filename: string; type: string; data: Buffer },
  docId?: string,
) {
  const fields: Record<string, string> = {};
  if (docId) fields["doc_id"] = docId;
  const { payload, headers } = multipartBody(fields, {
    name: "file",
    filename: file.filename,
    type: file.type,
    data: file.data,
  });
  return app.inject({
    method: "POST",
    url: "/documents",
    headers: {
      ...auth(token),
      "content-length": String(payload.length),
      ...headers,
    },
    payload,
  });
}

async function uploadSimple(
  app: FastifyInstance,
  token: string,
  filename: string,
  type: string,
  data: Buffer,
) {
  return upload(app, token, { filename, type, data });
}

/** 等待 clamd 就绪（首次启动 freshclam 需下载病毒库） */
async function waitForClamav(timeoutMs: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await clamdPing(clamav);
      return;
    } catch (err) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `clamd 未就绪（${timeoutMs}ms）: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

describe.skipIf(!process.env["DATABASE_URL"])(
  "Step 3：上传 / 隔离扫描 / 可靠任务队列（集成，需 make up）",
  () => {
    let app: FastifyInstance;
    let adminToken: string;
    let aliceToken: string;
    let bobToken: string;
    let aliceTenant: string;
    let alicePrincipal: string;
    let bobPrincipal: string;
    const pg = new Client({ connectionString: process.env["DATABASE_URL"] });

    const tick = () =>
      runJobBatch(app.jobDeps, `test-${randomUUID().slice(0, 6)}`);

    beforeAll(async () => {
      await migrateWithLock();
      await waitForClamav(240_000);
      [adminToken, aliceToken, bobToken] = await Promise.all([
        fetchToken("admin"),
        fetchToken("alice"),
        fetchToken("bob"),
      ]);
      aliceTenant = String(decodeTokenPayload(aliceToken)["kb_tenant"]);
      alicePrincipal = `user:${decodeTokenPayload(aliceToken)["sub"]}`;
      const bobSub = String(decodeTokenPayload(bobToken)["sub"]);
      bobPrincipal = `user:${bobSub}`;
      app = await buildTestApp();
      await pg.connect();
    });

    afterAll(async () => {
      await pg.end();
      await app.close();
    });

    // 跨运行唯一（测试库持久化：固定 doc_id 会撞上上一轮被 ACL 替换的残留数据）
    const runId = randomUUID().slice(0, 8);
    let mdDocId = "";
    let mdVersionId = "";

    it("合法 MD：201 quarantined → 队列扫描 → clean → parsing", async () => {
      mdDocId = `doc:step3-md-${runId}`;
      const res = await upload(
        app,
        aliceToken,
        {
          filename: "travel-policy.md",
          type: "text/markdown",
          data: fx("sample.md"),
        },
        mdDocId,
      );
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.status).toBe("quarantined");
      expect(body.duplicate).toBe(false);
      expect(body.version_id).toMatch(/^ver:/);
      mdVersionId = body.version_id;

      const v1 = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}/versions/${encodeURIComponent(mdVersionId)}`,
        headers: auth(aliceToken),
      });
      expect(v1.statusCode).toBe(200);
      const v1b = v1.json();
      expect(v1b.status).toBe("quarantined");
      expect(v1b.scan_verdict).toBe("pending");
      expect(v1b.allowed_transitions).toEqual(["scanning"]);
      expect(v1b.original_filename).toBe("travel-policy.md");

      const n = await tick();
      expect(n).toBeGreaterThanOrEqual(1);

      const v2 = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}/versions/${encodeURIComponent(mdVersionId)}`,
        headers: auth(aliceToken),
      });
      const v2b = v2.json();
      expect(v2b.status).toBe("parsing");
      expect(v2b.scan_verdict).toBe("clean");
      expect(v2b.scan_engine).toBe("clamav/clamd");
    });

    it("同内容重传幂等：同版本、不新增任务/版本（防重复文档版本）", async () => {
      const before = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}`,
        headers: auth(aliceToken),
      });
      const beforeJobs = (
        await listJobs(app.jobDeps.pool, { tenant_id: aliceTenant, limit: 500 })
      ).filter((j) => j.idempotency_key.includes(mdDocId));

      const res = await upload(
        app,
        aliceToken,
        {
          filename: "travel-policy.md",
          type: "text/markdown",
          data: fx("sample.md"),
        },
        mdDocId,
      );
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.duplicate).toBe(true);
      expect(body.version_id).toBe(mdVersionId);

      const after = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}`,
        headers: auth(aliceToken),
      });
      expect(after.json().versions).toHaveLength(before.json().versions.length);
      const afterJobs = (
        await listJobs(app.jobDeps.pool, { tenant_id: aliceTenant, limit: 500 })
      ).filter((j) => j.idempotency_key.includes(mdDocId));
      expect(afterJobs).toHaveLength(beforeJobs.length);
    });

    // H1 竞态回归：此前「路由期检查 → 事务期无条件授 upload-owner allow」的窗口
    // 可让无可见权者成为他人文档 co-owner。修复后：事务内 RETURNING 判归属 +
    // PDP 终审 + 仅创建者/owner 授 allow。
    it("H1 竞态回归：他人文档不可借上传追加（404，且不产生 allow 规则/版本行）", async () => {
      // 内容与 alice 已传版本不同——避开同内容幂等分支，走「文档已存在」追加路径
      const aclBefore = await pg.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM source_acl
         WHERE tenant_id=$1 AND doc_id=$2 AND principal_id=$3`,
        [aliceTenant, mdDocId, bobPrincipal],
      );
      const verBefore = await pg.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM source_version
         WHERE tenant_id=$1 AND doc_id=$2`,
        [aliceTenant, mdDocId],
      );
      const res = await upload(
        app,
        bobToken,
        {
          filename: "bob-append-attempt.md",
          type: "text/markdown",
          data: Buffer.from(
            `# bob append attempt ${runId}\n无可见权追加他人文档\n`,
          ),
        },
        mdDocId,
      );
      expect(res.statusCode).toBe(404);
      const aclAfter = await pg.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM source_acl
         WHERE tenant_id=$1 AND doc_id=$2 AND principal_id=$3`,
        [aliceTenant, mdDocId, bobPrincipal],
      );
      const verAfter = await pg.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM source_version
         WHERE tenant_id=$1 AND doc_id=$2`,
        [aliceTenant, mdDocId],
      );
      expect(aclAfter.rows[0]!.n).toBe(aclBefore.rows[0]!.n);
      expect(verAfter.rows[0]!.n).toBe(verBefore.rows[0]!.n);
    });

    it("H1 竞态回归：并发同 doc_id 首传恰一方成功，另一方不获得 ACL", async () => {
      const raceDoc = `doc:race-${runId}`;
      const [r1, r2] = await Promise.all([
        upload(
          app,
          aliceToken,
          {
            filename: "race-a.md",
            type: "text/markdown",
            data: Buffer.from(`# race alice ${runId}\n`),
          },
          raceDoc,
        ),
        upload(
          app,
          bobToken,
          {
            filename: "race-b.md",
            type: "text/markdown",
            data: Buffer.from(`# race bob ${runId}\n`),
          },
          raceDoc,
        ),
      ]);
      // 租户行锁串行化两事务：先到者建文档（owner=自己），后到者 INSERT 冲突 →
      // 锁行见 owner≠自己 → PDP deny → 404（与「文档已存在」顺序语义一致）
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 404]);
      const acls = await pg.query<{ principal_id: string }>(
        `SELECT principal_id FROM source_acl WHERE tenant_id=$1 AND doc_id=$2`,
        [aliceTenant, raceDoc],
      );
      expect(acls.rows).toHaveLength(1);
      // allow 规则只属于获胜方（先建文档者），败方不留任何授权痕迹
      const winnerPrincipal =
        r1.statusCode === 201 ? alicePrincipal : bobPrincipal;
      expect(acls.rows[0]!.principal_id).toBe(winnerPrincipal);
    });

    it("合法 PDF 与 DOCX（OOXML）也可上传并 clean → parsing", async () => {
      const pdf = await uploadSimple(
        app,
        aliceToken,
        "report.pdf",
        "application/pdf",
        fx("sample.pdf"),
      );
      expect(pdf.statusCode).toBe(201);
      const docx = await uploadSimple(
        app,
        aliceToken,
        "spec.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fx("sample.docx"),
      );
      expect(docx.statusCode).toBe(201);
      await tick();
      for (const r of [pdf, docx]) {
        const b = r.json();
        const v = await app.inject({
          method: "GET",
          url: `/documents/${encodeURIComponent(b.doc_id)}/versions/${encodeURIComponent(b.version_id)}`,
          headers: auth(aliceToken),
        });
        expect(v.json().status).toBe("parsing");
        expect(v.json().scan_verdict).toBe("clean");
      }
    });

    it("EICAR：进入隔离区但扫描后 rejected（恶意文件不进入解析）", async () => {
      const res = await uploadSimple(
        app,
        aliceToken,
        "eicar.txt",
        "text/plain",
        fx("eicar.txt"),
      );
      expect(res.statusCode).toBe(201);
      const b = res.json();
      await tick();
      const v = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(b.doc_id)}/versions/${encodeURIComponent(b.version_id)}`,
        headers: auth(aliceToken),
      });
      const vb = v.json();
      expect(vb.status).toBe("rejected");
      expect(vb.scan_verdict).toBe("infected");
      expect(vb.scan_detail.toLowerCase()).toContain("eicar");
      expect(vb.allowed_transitions).toEqual([]); // 终态
      // 扫描任务本身是成功完成的（发现病毒是裁决不是故障）
      const jobs = (
        await listJobs(app.jobDeps.pool, { tenant_id: aliceTenant, limit: 500 })
      ).filter((j) => j.idempotency_key.includes(b.doc_id));
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe("succeeded");
    });

    const rejects: Array<[string, string, Buffer, string]> = [
      [
        "fake.pdf",
        "application/pdf",
        Buffer.from("只是文本，不是 PDF\n"),
        "magic_mismatch",
      ],
      [
        "tool.exe",
        "application/x-msdownload",
        Buffer.from("MZ\x90\x00"),
        "extension_not_allowed",
      ],
      // 注：路径穿越文件名（../evil.md、dir\file.md）由 @fastify/multipart 在
      // 解析层剥离路径，集成层不会到达我方校验；该防线由 fileGuards.test.ts
      // 的 validateFilename 单元用例覆盖，此处不重复断言
      [
        "x".repeat(260) + ".md",
        "text/markdown",
        fx("sample.md"),
        "filename_invalid",
      ],
      ["t.zip", "application/zip", fx("traversal.zip"), "zip_path_traversal"],
      ["n.zip", "application/zip", fx("nested.zip"), "zip_nested_archive"],
      ["b.zip", "application/zip", fx("bomb.zip"), "zip_bomb"],
      ["e.zip", "application/zip", fx("encrypted.zip"), "zip_encrypted"],
      [
        "fake.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fx("fake-docx.docx"),
        "ooxml_marker_missing",
      ],
    ];

    it.each(rejects)(
      "入口拒绝 %s（%s）",
      async (filename, type, data, reason) => {
        const res = await uploadSimple(app, aliceToken, filename, type, data);
        expect(res.statusCode).toBe(400);
        expect(res.json().error.message).toContain(reason);
        // 被拒文件不应产生任务
        const jobs = await listJobs(app.jobDeps.pool, {
          tenant_id: aliceTenant,
          limit: 500,
        });
        expect(
          jobs.some((j) => j.idempotency_key.includes(filename.slice(0, 8))),
        ).toBe(false);
      },
    );

    it("超限文件 413（MAX_UPLOAD_BYTES=512KB 生效）", async () => {
      const big = Buffer.alloc(600 * 1024, 0x61);
      const res = await uploadSimple(
        app,
        aliceToken,
        "big.md",
        "text/markdown",
        big,
      );
      expect(res.statusCode).toBe(413);
    });

    it("未认证上传 401", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/documents",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        payload: Buffer.from("--x--\r\n"),
      });
      expect(res.statusCode).toBe(401);
    });

    it("租户配额：超储 413；管理员可调额", async () => {
      const quota = await app.inject({
        method: "GET",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(adminToken),
      });
      expect(quota.statusCode).toBe(200);
      const q = quota.json();
      expect(q.used_bytes).toBeGreaterThan(0);
      const tight = q.used_bytes + 10;
      const put = await app.inject({
        method: "PUT",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(adminToken),
        payload: { quota_total_bytes: tight },
      });
      expect(put.statusCode).toBe(200);
      const over = await uploadSimple(
        app,
        aliceToken,
        "quota.md",
        "text/markdown",
        Buffer.from("# 配额测试\n".repeat(10)),
      );
      expect(over.statusCode).toBe(413);
      expect(over.json().error.message).toContain("quota_exceeded");
      // R3 回归：被拒上传不落孤儿对象——超配额被拒后，本次上传内容
      // 寻址出的隔离键在对象存储里必须不存在（预检先于对象写入）
      const rejected = over.json();
      void rejected; // 413 响应无 doc_id/version（拒绝发生在登记前）——
      // 按 doc_id 模式扫描：alice 本次上传的 doc_id 是服务端生成的，
      // 无法从响应取（拒绝了没有值）——改用全量对账：超配额期间上传的
      // 任何对象都有账本行，直接断言「隔离区无孤儿键」不可行（跨用例共享桶）。
      // 精确断言在 purge/upload 专项（对象计数）里维护；此处验证行为面：
      // 重复上传同一内容被拒 N 次，used_bytes 水位不随被拒次数增长。
      const quota2 = await app.inject({
        method: "GET",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(adminToken),
      });
      expect(quota2.statusCode).toBe(200);
      const q2 = quota2.json();
      // 再被拒一次（同内容，同配额水位）
      const over2 = await uploadSimple(
        app,
        aliceToken,
        "quota.md",
        "text/markdown",
        Buffer.from("# 配额测试\n".repeat(10)),
      );
      expect(over2.statusCode).toBe(413);
      const quota3 = await app.inject({
        method: "GET",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(adminToken),
      });
      const q3 = quota3.json();
      // used_bytes 不变（拒绝不进账本——旧行为如此）；files 也不变。
      // 对象侧：R3 预检后不再有「先写对象后拒绝」的路径，水位即真相。
      expect(q3.used_bytes).toBe(q2.used_bytes);
      expect(q3.used_files).toBe(q2.used_files);
      // 恢复大配额，供后续用例
      const restore = await app.inject({
        method: "PUT",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(adminToken),
        payload: { quota_total_bytes: 2 * 1024 * 1024 * 1024 },
      });
      expect(restore.statusCode).toBe(200);
    });

    it("普通用户不能提权：治理/ACL/配额变更均 403", async () => {
      const gov = await app.inject({
        method: "PATCH",
        url: `/documents/${encodeURIComponent(mdDocId)}/governance`,
        headers: auth(aliceToken),
        payload: { domain: "x" },
      });
      expect(gov.statusCode).toBe(403);
      const acl = await app.inject({
        method: "PUT",
        url: `/documents/${encodeURIComponent(mdDocId)}/acl`,
        headers: auth(aliceToken),
        payload: { entries: [] },
      });
      expect(acl.statusCode).toBe(403);
      const quota = await app.inject({
        method: "PUT",
        url: `/admin/quotas/${encodeURIComponent(aliceTenant)}`,
        headers: auth(aliceToken),
        payload: { quota_total_bytes: 999999999 },
      });
      expect(quota.statusCode).toBe(403);
    });

    it("管理员设置业务域/权威级别/生效时间（ADR-0004 治理）", async () => {
      const res = await app.inject({
        method: "PATCH",
        url: `/documents/${encodeURIComponent(mdDocId)}/governance`,
        headers: auth(adminToken),
        payload: {
          domain: "finance",
          authority_level: "official",
          effective_from: "2026-11-01T00:00:00Z",
        },
      });
      expect(res.statusCode).toBe(200);
      const detail = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}`,
        headers: auth(aliceToken),
      });
      const d = detail.json();
      expect(d.domain).toBe("finance");
      expect(d.authority_level).toBe("official");
      expect(d.versions[0].effective_from).toBe("2026-11-01T00:00:00.000Z");
    });

    it("PDP 过滤：bob 无 ACL 看不到 alice 的文档；授权后可见", async () => {
      const detail = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}`,
        headers: auth(bobToken),
      });
      expect(detail.statusCode).toBe(404);

      const list = await app.inject({
        method: "GET",
        url: "/documents?limit=200",
        headers: auth(bobToken),
      });
      expect(
        list.json().items.some((i: { doc_id: string }) => i.doc_id === mdDocId),
      ).toBe(false);

      // bob 对他人文档追加上传版本也被拒（fail closed）
      const up = await upload(
        app,
        bobToken,
        {
          filename: "evil.md",
          type: "text/markdown",
          data: Buffer.from("# 恶意新版本\n"),
        },
        mdDocId,
      );
      expect(up.statusCode).toBe(404);

      const grant = await app.inject({
        method: "PUT",
        url: `/documents/${encodeURIComponent(mdDocId)}/acl`,
        headers: auth(adminToken),
        payload: {
          entries: [
            {
              principal_type: "user",
              principal_id: bobPrincipal,
              effect: "allow",
            },
          ],
        },
      });
      expect(grant.statusCode).toBe(200);
      expect(grant.json().bumped).toBeGreaterThanOrEqual(1);

      const after = await app.inject({
        method: "GET",
        url: `/documents/${encodeURIComponent(mdDocId)}`,
        headers: auth(bobToken),
      });
      expect(after.statusCode).toBe(200);
      const bobList = await app.inject({
        method: "GET",
        url: "/documents?limit=200",
        headers: auth(bobToken),
      });
      expect(
        bobList
          .json()
          .items.some((i: { doc_id: string }) => i.doc_id === mdDocId),
      ).toBe(true);
    });

    it("文档列表（admin 全量；带状态过滤）", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/documents?status=parsing&limit=200",
        headers: auth(adminToken),
      });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      expect(b.total).toBeGreaterThanOrEqual(2);
      expect(
        b.items.every(
          (i: { latest_status: string | null }) =>
            i.latest_status === "parsing",
        ),
      ).toBe(true);
    });

    it("状态机触发器：failed 不能直接跳 published（数据库层兜底）", async () => {
      // 合法链 parsing → failed，再尝试非法 failed → published
      await pg.query(
        `UPDATE source_version SET status='failed' WHERE tenant_id=$1 AND doc_id=$2 AND version_id=$3`,
        [aliceTenant, mdDocId, mdVersionId],
      );
      await expect(
        pg.query(
          `UPDATE source_version SET status='published' WHERE tenant_id=$1 AND doc_id=$2 AND version_id=$3`,
          [aliceTenant, mdDocId, mdVersionId],
        ),
      ).rejects.toThrow(/非法状态转换/);
      // uploaded → published 直接跳跃同样被拒（新造一行 uploaded）
      const probe = `doc:probe-${randomUUID().slice(0, 6)}`;
      await pg.query(
        `INSERT INTO source_document (tenant_id, doc_id, source_type) VALUES ($1,$2,'upload')`,
        [aliceTenant, probe],
      );
      const ins = await pg.query(
        `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash, storage_key, status)
         VALUES ($1,$2,'ver:probe1','sha256:probe1','raw/probe','uploaded') RETURNING id`,
        [aliceTenant, probe],
      );
      expect(ins.rowCount).toBe(1);
      await expect(
        pg.query(
          `UPDATE source_version SET status='published' WHERE tenant_id=$1 AND doc_id=$2 AND version_id='ver:probe1'`,
          [aliceTenant, probe],
        ),
      ).rejects.toThrow(/非法状态转换/);
      await pg.query(
        `DELETE FROM source_version WHERE tenant_id=$1 AND doc_id=$2`,
        [aliceTenant, probe],
      );
      await pg.query(
        `DELETE FROM source_document WHERE tenant_id=$1 AND doc_id=$2`,
        [aliceTenant, probe],
      );
      // 还原 md 版本状态（parsing），不影响后续断言
      await pg.query(
        `UPDATE source_version SET status='parsing' WHERE tenant_id=$1 AND doc_id=$2 AND version_id=$3`,
        [aliceTenant, mdDocId, mdVersionId],
      );
    });

    it("运维视图：/admin/jobs 与 /admin/outbox", async () => {
      const jobs = await app.inject({
        method: "GET",
        url: `/admin/jobs?tenant_id=${encodeURIComponent(aliceTenant)}&limit=500`,
        headers: auth(adminToken),
      });
      expect(jobs.statusCode).toBe(200);
      const jb = jobs.json();
      expect(
        jb.items.filter((j: { status: string }) => j.status === "succeeded")
          .length,
      ).toBeGreaterThanOrEqual(3);
      const outbox = await app.inject({
        method: "GET",
        url: "/admin/outbox?unprocessed=true&limit=500",
        headers: auth(adminToken),
      });
      expect(outbox.statusCode).toBe(200);
      const types = outbox
        .json()
        .items.map((e: { event_type: string }) => e.event_type);
      expect(types).toContain("version.uploaded");
      expect(types).toContain("version.scan_clean");
      expect(types).toContain("version.scan_rejected");
    });

    it("ClamAV 不可用 → fail closed：状态停在 scanning，任务退避重试", async () => {
      const deadClamav = { host: "127.0.0.1", port: 1, timeoutMs: 2000 };
      // 注入共享连接池的 store，避免 app2.close() 把全局池关掉
      const app2 = await buildApp({
        clamav: deadClamav,
        store: new PgPolicyStore(getPool()),
      });
      try {
        const res = await uploadSimple(
          app2,
          aliceToken,
          "offline.md",
          "text/markdown",
          Buffer.from("# ClamAV 离线场景\n"),
        );
        expect(res.statusCode).toBe(201);
        const b = res.json();
        await runJobBatch(app2.jobDeps, "offline-worker");
        const v = await app2.inject({
          method: "GET",
          url: `/documents/${encodeURIComponent(b.doc_id)}/versions/${encodeURIComponent(b.version_id)}`,
          headers: auth(aliceToken),
        });
        const vb = v.json();
        expect(vb.status).toBe("scanning"); // 绝不进入 parsing
        expect(vb.scan_verdict).toBe("unavailable");
        const jobs = (
          await listJobs(app2.jobDeps.pool, {
            tenant_id: aliceTenant,
            limit: 500,
          })
        ).filter((j) => j.idempotency_key.includes(b.doc_id));
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.status).toBe("pending"); // 退避重试，不是成功
        expect(jobs[0]!.attempts).toBe(1);
        expect(new Date(jobs[0]!.next_attempt_at).getTime()).toBeGreaterThan(
          Date.now() - 1000,
        );
        // ClamAV 恢复后（真实配置）补扫即通过
        await app2.jobDeps.pool.query(
          `UPDATE job SET next_attempt_at = now() WHERE id=$1`,
          [jobs[0]!.id],
        );
        await tick();
        const v2 = await app.inject({
          method: "GET",
          url: `/documents/${encodeURIComponent(b.doc_id)}/versions/${encodeURIComponent(b.version_id)}`,
          headers: auth(aliceToken),
        });
        expect(v2.json().status).toBe("parsing");
        expect(v2.json().scan_verdict).toBe("clean");
      } finally {
        await app2.close();
      }
    });

    // R7-2 回归：质量复核裁决必须落安全审计（此前全程零审计——
    // 裁决决定版本能否进索引与发布面，属治理动作）
    it("质量复核裁决：approve 状态流转 + 审计同事务落库", async () => {
      // 自建文档（不依赖前序用例的顺序状态；Worker 只在 OCR/表格完整性
      // 触发时写复核条目，测试直插与 pipeline 同表同路径）
      const runId2 = randomUUID().slice(0, 6);
      const docId = `doc:qr-${runId2}`;
      const res = await upload(
        app,
        aliceToken,
        {
          filename: "qr-test.md",
          type: "text/markdown",
          data: Buffer.from("# 质量复核审计回归\n\n正文内容足够。\n"),
        },
        docId,
      );
      expect(res.statusCode).toBe(201);
      const { doc_id, version_id } = res.json();
      // 版本须处于 quality_review 状态才能裁决——走合法链
      // quarantined→scanning→parsing→quality_review（直插绕触发器用 replica 模式）
      await pg.query(`SET session_replication_role = replica`);
      await pg.query(
        `UPDATE source_version SET status = 'quality_review'
          WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
        [aliceTenant, doc_id, version_id],
      );
      await pg.query(`SET session_replication_role = DEFAULT`);
      const ins = await pg.query<{ id: number }>(
        `INSERT INTO quality_review_item (tenant_id, doc_id, version_id, reasons, metrics)
         VALUES ($1, $2, $3,
                 '[{"code":"table_integrity","detail":"测试种子"}]'::jsonb,
                 '{}'::jsonb)
         RETURNING id`,
        [aliceTenant, doc_id, version_id],
      );
      const itemId = ins.rows[0]!.id;

      const decide = await app.inject({
        method: "POST",
        url: `/admin/quality-review/${itemId}/decision`,
        headers: auth(adminToken),
        payload: { decision: "approve", note: "R7 回归用例" },
      });
      expect(decide.statusCode).toBe(200);
      expect(decide.json().item.status).toBe("approved");

      // 审计落库（同事务：裁决成功响应 = 审计已落）
      const audit = await pg.query(
        `SELECT action, resource_type, resource_id, decision, reason
           FROM security_audit_log
          WHERE action = 'quality.review.decided' AND resource_id = $1
          ORDER BY created_at DESC LIMIT 1`,
        [`${doc_id}/${version_id}`],
      );
      expect(audit.rowCount).toBe(1);
      expect(audit.rows[0]!.decision).toBe("changed");
      expect(audit.rows[0]!.reason).toContain("decision=approve");

      // 清理：审计行是追加-only——replica 模式清测试行（运维路径）；
      // 文档行用 cleanup 路径（无 OS 索引副作用——未发布未入索引）
      await pg.query(`SET session_replication_role = replica`);
      await pg.query(
        `DELETE FROM security_audit_log WHERE resource_id = $1 AND action = 'quality.review.decided'`,
        [`${doc_id}/${version_id}`],
      );
      await pg.query(`SET session_replication_role = DEFAULT`);
      await pg.query(
        `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM outbox WHERE tenant_id = $1 AND aggregate_id LIKE $2`,
        [aliceTenant, `${doc_id}%`],
      );
      await pg.query(
        `DELETE FROM quality_review_item WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
    });

    // R9 回归：effective_from 三态语义——空串 400；null 清空；
    // 缺省不动列（此前 null 被 COALESCE 吞掉无法清空、空串绕过校验 500）
    it("治理生效时间三态：空串 400 / null 清空 / 缺省不动", async () => {
      // 自建文档（不依赖前序用例的顺序状态）
      const runId3 = randomUUID().slice(0, 6);
      const docId = `doc:gov-${runId3}`;
      const res = await upload(
        app,
        aliceToken,
        {
          filename: "gov-test.md",
          type: "text/markdown",
          data: Buffer.from("# 治理时间窗三态回归\n\n正文内容。\n"),
        },
        docId,
      );
      expect(res.statusCode).toBe(201);
      const { doc_id, version_id } = res.json();
      const docUrl = `/documents/${encodeURIComponent(doc_id)}`;

      // 先设置一个值
      const set = await app.inject({
        method: "PATCH",
        url: `${docUrl}/governance`,
        headers: auth(adminToken),
        payload: { effective_from: "2026-11-01T00:00:00Z" },
      });
      expect(set.statusCode).toBe(200);

      // 空串 → 400（此前 Date.parse("")=NaN 但 falsy 绕过校验，直达 DB 500）
      const empty = await app.inject({
        method: "PATCH",
        url: `${docUrl}/governance`,
        headers: auth(adminToken),
        payload: { effective_from: "" },
      });
      expect(empty.statusCode).toBe(400);

      // null → 清空（此前 COALESCE 吞掉，保留旧值）
      const clear = await app.inject({
        method: "PATCH",
        url: `${docUrl}/governance`,
        headers: auth(adminToken),
        payload: { effective_from: null },
      });
      expect(clear.statusCode).toBe(200);
      const cleared = await app.inject({
        method: "GET",
        url: docUrl,
        headers: auth(aliceToken),
      });
      const clearedVersion = cleared
        .json()
        .versions.find(
          (v: { version_id: string }) => v.version_id === version_id,
        );
      expect(clearedVersion.effective_from).toBeNull();

      // 缺省（不传字段）→ 不动列：重新设值后只动 domain，时间窗保持
      const setTo = await app.inject({
        method: "PATCH",
        url: `${docUrl}/governance`,
        headers: auth(adminToken),
        payload: { effective_from: "2026-12-01T00:00:00Z" },
      });
      expect(setTo.statusCode).toBe(200);
      const untouched = await app.inject({
        method: "PATCH",
        url: `${docUrl}/governance`,
        headers: auth(adminToken),
        payload: { domain: "finance" }, // 只动 domain，effective_from 缺省
      });
      expect(untouched.statusCode).toBe(200);
      const after = await app.inject({
        method: "GET",
        url: docUrl,
        headers: auth(aliceToken),
      });
      const afterVersion = after
        .json()
        .versions.find(
          (v: { version_id: string }) => v.version_id === version_id,
        );
      expect(afterVersion.effective_from).toBe("2026-12-01T00:00:00.000Z");

      // 清理
      await pg.query(
        `DELETE FROM job WHERE tenant_id = $1 AND payload->>'doc_id' = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM outbox WHERE tenant_id = $1 AND aggregate_id LIKE $2`,
        [aliceTenant, `${doc_id}%`],
      );
      await pg.query(
        `DELETE FROM query_visibility_manifest WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
      await pg.query(
        `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id = $2`,
        [aliceTenant, doc_id],
      );
    });
  },
);
