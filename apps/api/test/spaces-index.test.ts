/**
 * 空间模型的索引令牌收敛（产品化 P0-2，ADR-0007 §4；make test-spaces-index）。
 * 真实 PostgreSQL + OpenSearch，mock 嵌入代际（由 make 目标切换）。
 *
 * ADR 的口径：空间规则变更、文档移动空间之后——PDP 立即正确（每次判定都读有效规则视图，
 * 不依赖传播，见 spaces.test.ts）；对受影响的每篇文档发 acl.replaced 重算索引 token（异步收敛）。
 * 收敛窗口内的安全性质：新增 allow 在 token 更新前搜不到（少暴露）；
 * 撤销与新增 deny 由 PDP 立即拦截（不会多暴露）。
 *
 * 本文件验证「token 侧」：只有空间级 allow 的文档可以进索引；空间规则进入 / 退出 token；
 * 文档移动后 token 与有效规则一致；对账能发现未收敛的 token。
 * 最后一条验证检索结果与证据详情带出所属空间（ADR-0007 §6：文档可见时空间名才随之带出）。
 */
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgPolicyStore, type PrincipalContext } from "@kb/policy";
import {
  AclMissingError,
  DeterministicMockEmbedder,
  getActiveGeneration,
  indexVersion,
  reconcileIndex,
  reindexDocAcl,
  OpenSearchClient,
} from "@kb/retrieval";
import {
  EvidenceNotFoundError,
  openEvidence,
  runQuery,
} from "../src/services/queryService.js";
import { DeterministicMockGenerator } from "../src/services/generationService.js";
import { loadEnvFile } from "../src/lib/env.js";

loadEnvFile();

const dsn = process.env["DATABASE_URL"];
const hasDeps = Boolean(dsn) && Boolean(process.env["OPENSEARCH_NODE"]);
const d = hasDeps ? describe : describe.skip;

let client: Pool;
let os: OpenSearchClient;
const embedder = new DeterministicMockEmbedder();
const deps = () => ({ pool: client, os, embedder });

const TENANT = "t-spaces-index-test";
const SPACE = "sp-token-test";
type Rule = { principal_type: string; principal_id: string; effect: string };

async function seedSpace(): Promise<void> {
  await client.query(
    `INSERT INTO space (tenant_id, space_id, name) VALUES ($1, $2, '令牌用例空间')
     ON CONFLICT (tenant_id, space_id) DO NOTHING`,
    [TENANT, SPACE],
  );
}

async function setSpaceRules(rules: Rule[]): Promise<void> {
  await client.query(
    `DELETE FROM space_acl WHERE tenant_id = $1 AND space_id = $2`,
    [TENANT, SPACE],
  );
  for (const r of rules) {
    await client.query(
      `INSERT INTO space_acl (tenant_id, space_id, principal_type, principal_id, effect)
       VALUES ($1, $2, $3, $4, $5)`,
      [TENANT, SPACE, r.principal_type, r.principal_id, r.effect],
    );
  }
}

/** 文档自己的规则；传 [] 表示没有任何文档级规则（只靠空间继承） */
async function setDocRules(docId: string, rules: Rule[]): Promise<void> {
  await client.query(
    `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
    [TENANT, docId],
  );
  for (const r of rules) {
    await client.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect)
       VALUES ($1, $2, $3, $4, $5)`,
      [TENANT, docId, r.principal_type, r.principal_id, r.effect],
    );
  }
}

async function seedVersion(input: {
  docId: string;
  spaceId?: string;
  acl: Rule[];
}): Promise<void> {
  const versionId = `ver:${input.docId}`;
  await client.query(
    `INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [TENANT],
  );
  await client.query(
    `INSERT INTO source_document (tenant_id, doc_id, authority_level, domain, space_id)
     VALUES ($1, $2, 'normal', 'finance', $3)
     ON CONFLICT (tenant_id, doc_id) DO NOTHING`,
    [TENANT, input.docId, input.spaceId ?? "default"],
  );
  await client.query(
    `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash,
        storage_key, status, original_filename, size_bytes, parser_name,
        parser_version, ir_hash)
     VALUES ($1,$2,$3,$4,$5,'quality_checked',$6,10,'test','1.0.0','sha256:x')
     ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING`,
    [
      TENANT,
      input.docId,
      versionId,
      `sha256:${versionId}`,
      `test/${versionId}`,
      `${input.docId}.md`,
    ],
  );
  const ir = {
    ir_version: 1,
    doc_id: input.docId,
    version_id: versionId,
    parser: { name: "test", version: "1.0.0" },
    content_hash: `sha256:${versionId}`,
    language: "zh",
    blocks: [
      {
        block_id: "blk:md-p-0001",
        type: "paragraph",
        text: `空间令牌用例正文 ${input.docId}`,
        section_path: ["财务"],
        confidence: 1,
        provenance: "extracted",
      },
    ],
    quality: { status: "passed", warnings: [] },
  };
  await client.query(
    `INSERT INTO document_ir (tenant_id, doc_id, version_id, ir_version, parser_name,
        parser_version, engines, content_hash, ir_hash, ir, quality_status)
     VALUES ($1,$2,$3,1,'test','1.0.0','{}',$4,$5,$6,'passed')
     ON CONFLICT DO NOTHING`,
    [
      TENANT,
      input.docId,
      versionId,
      `sha256:${versionId}`,
      `sha256:${versionId}`,
      JSON.stringify(ir),
    ],
  );
  await setDocRules(input.docId, input.acl);
}

async function index(docId: string): Promise<void> {
  await indexVersion(deps(), {
    tenantId: TENANT,
    docId,
    versionId: `ver:${docId}`,
  });
}

async function recompute(docId: string) {
  return reindexDocAcl(deps(), { tenantId: TENANT, docId });
}

/** 索引里这篇文档当前 active chunk 的预过滤 token（去重排序） */
async function indexedTokens(docId: string): Promise<string[]> {
  const gen = (await getActiveGeneration(client))!;
  const hits = await os.search(gen.physical_index, {
    size: 1,
    query: {
      bool: {
        filter: [
          { term: { tenant_id: TENANT } },
          { term: { doc_id: docId } },
          { term: { state: "active" } },
        ],
      },
    },
    _source: ["acl_tokens"],
  });
  const raw = hits.hits[0]?._source["acl_tokens"];
  return Array.isArray(raw) ? [...(raw as string[])].sort() : [];
}

async function activeChunkCount(docId: string): Promise<number> {
  const gen = await getActiveGeneration(client);
  if (!gen) return 0;
  return os.count(gen.physical_index, {
    bool: {
      filter: [
        { term: { tenant_id: TENANT } },
        { term: { doc_id: docId } },
        { term: { state: "active" } },
      ],
    },
  });
}

/** 对账报告里属于本租户文档的 ACL 抽样项 */
async function aclSampleItems(): Promise<
  Array<{ subject: string; ok: boolean; detail: string }>
> {
  const report = await reconcileIndex(client, os, { aclSampleEvery: 1 });
  return report.items
    .filter(
      (i) => i.check === "acl_sample" && i.subject.startsWith(`${TENANT}/`),
    )
    .map((i) => ({ subject: i.subject, ok: i.ok, detail: i.detail }));
}

async function cleanupTenant(): Promise<void> {
  await client.query(`DELETE FROM query_run WHERE tenant_id = $1`, [TENANT]);
  await client.query(
    `DELETE FROM query_visibility_manifest WHERE tenant_id = $1`,
    [TENANT],
  );
  await client.query(`DELETE FROM job WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM outbox WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM source_acl WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM space_acl WHERE tenant_id = $1`, [TENANT]);
  await client.query(`DELETE FROM source_version WHERE tenant_id = $1`, [
    TENANT,
  ]);
  await client.query(`DELETE FROM source_document WHERE tenant_id = $1`, [
    TENANT,
  ]);
  await client.query(
    `DELETE FROM space WHERE tenant_id = $1 AND space_id <> 'default'`,
    [TENANT],
  );
  await client.query(`DELETE FROM raw_chunk WHERE tenant_id = $1`, [TENANT]);
  await os
    .deleteByQuery("kb-chunks-*", { term: { tenant_id: TENANT } })
    .catch(() => undefined);
}

const ALICE: Rule = {
  principal_type: "user",
  principal_id: "alice",
  effect: "allow",
};
const FINANCE: Rule = {
  principal_type: "group",
  principal_id: "group:finance",
  effect: "allow",
};
const sort = (tokens: string[]) => [...tokens].sort();

/** 索引 token = 主体类型:主体 ID。组的主体的 ID 本身形如 group:<组名>，
 *  所以组的 token 是 group:group:<组名>（双重前缀）——期望值一律由规则推导，不手写 */
const tokenOf = (r: Rule) => `${r.principal_type}:${r.principal_id}`;
const T_ALICE = tokenOf(ALICE);
const T_FINANCE = tokenOf(FINANCE);
const HR_ALLOW: Rule = {
  principal_type: "group",
  principal_id: "group:hr",
  effect: "allow",
};
const T_HR = tokenOf(HR_ALLOW);

d("空间模型的索引令牌收敛（make test-spaces-index）", () => {
  beforeAll(async () => {
    if (!hasDeps) return;
    client = new Pool({ connectionString: dsn, max: 4 });
    os = new OpenSearchClient(process.env["OPENSEARCH_NODE"]);
    const lock = new Client({ connectionString: dsn });
    await lock.connect();
    try {
      await lock.query("SELECT pg_advisory_lock(727002)");
      const { runMigrations } = await import("../src/scripts/migrate-lib.js");
      await runMigrations(dsn!);
    } finally {
      await lock.query("SELECT pg_advisory_unlock(727002)");
      await lock.end();
    }
    await cleanupTenant(); // 清理历史失败运行残留（重跑安全）
    // 租户先于空间存在（space.tenant_id 外键）；新建租户由触发器带出默认空间
    await client.query(
      `INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)
       ON CONFLICT (tenant_id) DO NOTHING`,
      [TENANT],
    );
    await seedSpace();
  });

  afterAll(async () => {
    if (!hasDeps) return;
    await cleanupTenant();
    await client.end();
  });

  it("默认空间语义不变：只有文档级规则的文档，token 与引入空间之前一致", async () => {
    await seedVersion({ docId: "doc:sp-default", acl: [ALICE, FINANCE] });
    await index("doc:sp-default");
    expect(await indexedTokens("doc:sp-default")).toEqual(
      sort([T_ALICE, T_FINANCE]),
    );
  });

  it("没有任何有效 allow 的文档不得进入查询索引（发布前预检按有效规则）", async () => {
    await seedVersion({ docId: "doc:sp-none", spaceId: SPACE, acl: [] });
    await setSpaceRules([]);
    await expect(index("doc:sp-none")).rejects.toBeInstanceOf(AclMissingError);
    expect(await activeChunkCount("doc:sp-none")).toBe(0);
  });

  it("只有空间级 allow 的文档可以进入索引，token 来自空间规则", async () => {
    await setSpaceRules([FINANCE]);
    await index("doc:sp-none");
    expect(await activeChunkCount("doc:sp-none")).toBeGreaterThan(0);
    expect(await indexedTokens("doc:sp-none")).toEqual([T_FINANCE]);
  });

  it("空间 allow 进入空间内每篇文档的 token；重算之前索引不变（少暴露）", async () => {
    await seedVersion({ docId: "doc:sp-a", spaceId: SPACE, acl: [ALICE] });
    await seedVersion({ docId: "doc:sp-b", spaceId: SPACE, acl: [ALICE] });
    // 此时空间规则为空：两篇都只带文档级规则
    await setSpaceRules([]);
    await index("doc:sp-a");
    await index("doc:sp-b");
    expect(await indexedTokens("doc:sp-a")).toEqual([T_ALICE]);

    // 空间加上 finance allow：PDP 立即放行（spaces.test.ts），但索引 token 尚未收敛
    await setSpaceRules([FINANCE]);
    expect(await indexedTokens("doc:sp-a")).toEqual([T_ALICE]);
    // 对账能发现这处未收敛（对账只列出不一致的文档）
    const drifted = await aclSampleItems();
    expect(drifted.find((i) => i.subject === `${TENANT}/doc:sp-a`)?.ok).toBe(
      false,
    );

    // 重算之后：空间内每篇都带上该主体；对账转绿
    await recompute("doc:sp-a");
    await recompute("doc:sp-b");
    expect(await indexedTokens("doc:sp-a")).toEqual(sort([T_ALICE, T_FINANCE]));
    expect(await indexedTokens("doc:sp-b")).toEqual(sort([T_ALICE, T_FINANCE]));
    // 对账只列出不一致的文档：收敛后本租户没有任何 ACL 抽样失败项
    const converged = await aclSampleItems();
    expect(converged.filter((i) => !i.ok)).toEqual([]);
    // 默认空间的文档不受这个空间的规则影响
    expect(await indexedTokens("doc:sp-default")).toEqual(
      sort([T_ALICE, T_FINANCE]),
    );
  });

  it("撤销空间 allow 后重算：token 退回文档级规则；文档级也没有 allow 则退出查询索引", async () => {
    await setDocRules("doc:sp-b", []);
    // 空间规则撤销前重算一次：b 只剩空间 allow
    await recompute("doc:sp-b");
    expect(await indexedTokens("doc:sp-b")).toEqual([T_FINANCE]);

    await setSpaceRules([]);
    await recompute("doc:sp-a");
    expect(await indexedTokens("doc:sp-a")).toEqual([T_ALICE]);
    await recompute("doc:sp-b");
    // b 没有任何有效 allow：全部退出查询索引（fail closed；PDP 终审兜底）
    const emptied = await recompute("doc:sp-b");
    expect(emptied.emptied).toBe(true);
    expect(await activeChunkCount("doc:sp-b")).toBe(0);
  });

  it("文档移动空间后重算：token 与新空间的有效规则一致", async () => {
    await setSpaceRules([FINANCE]);
    // 把默认空间的文档移进空间：从「文档级 alice」变成「文档级 alice + 空间 finance」
    await client.query(
      `UPDATE source_document SET space_id = $3 WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, "doc:sp-default", SPACE],
    );
    await recompute("doc:sp-default");
    expect(await indexedTokens("doc:sp-default")).toEqual(
      sort([T_ALICE, T_FINANCE]),
    );
    // 移回默认空间：空间规则不再继承
    await client.query(
      `UPDATE source_document SET space_id = 'default' WHERE tenant_id = $1 AND doc_id = $2`,
      [TENANT, "doc:sp-default"],
    );
    await recompute("doc:sp-default");
    expect(await indexedTokens("doc:sp-default")).toEqual(
      sort([T_ALICE, T_FINANCE]),
    );
    // 换成只有文档级 alice 的文档来验证「移出后空间规则确实不再继承」
    await setDocRules("doc:sp-default", [ALICE]);
    await recompute("doc:sp-default");
    expect(await indexedTokens("doc:sp-default")).toEqual([T_ALICE]);
  });

  it("空间级 deny 不进 token（deny 由查询期 PDP 终审），allow 规则照常进", async () => {
    // 同一层一个主体只能有一条规则：空间对 finance deny，对 hr allow
    await setSpaceRules([HR_ALLOW, { ...FINANCE, effect: "deny" }]);
    await recompute("doc:sp-a");
    // deny 不进 token（只投影 allow）；finance 的 deny 由 PDP 在查询期拦截
    expect(await indexedTokens("doc:sp-a")).toEqual(sort([T_ALICE, T_HR]));
  });

  it("检索结果与证据详情带出所属空间；文档不可见时不带出，撤权后证据打不开", async () => {
    // 此时的状态：空间规则 = hr allow + finance deny；doc:sp-a 只有文档级 alice；
    // doc:sp-b 没有任何 allow；doc:sp-default 在默认空间，只有文档级 alice
    const principalOf = (principalId: string): PrincipalContext => ({
      tenant_id: TENANT,
      principal_id: principalId,
      group_ids: [],
      roles: [],
      classification_clearance: "internal",
      authz_generation: 1,
    });
    const alice = principalOf(ALICE.principal_id);
    const mallory = principalOf("mallory");
    const queryDeps = () => ({
      pool: client,
      search: { pool: client, os, embedder },
      store: new PgPolicyStore(client),
      generator: new DeterministicMockGenerator(),
    });

    // alice 可见 doc:sp-a（空间）与 doc:sp-default（默认空间），看不见 doc:sp-b
    const resp = await runQuery(queryDeps(), alice, {
      question: "空间令牌用例正文",
    });
    expect(resp.evidence.some((e) => e.doc_id === "doc:sp-a")).toBe(true);
    expect(resp.evidence.every((e) => e.doc_id !== "doc:sp-b")).toBe(true);
    for (const e of resp.evidence) {
      if (e.doc_id === "doc:sp-a") {
        expect(e.space_id).toBe(SPACE);
        expect(e.space_name).toBe("令牌用例空间");
      } else {
        expect(e.space_id).toBe("default");
        expect(typeof e.space_name).toBe("string");
      }
    }
    // 证据详情同样带出；打开时重新过 PDP
    const opened = await openEvidence(
      queryDeps(),
      alice,
      resp.evidence.find((e) => e.doc_id === "doc:sp-a")!.evidence_id,
    );
    expect(opened.space_id).toBe(SPACE);
    expect(opened.space_name).toBe("令牌用例空间");

    // 没有任何 allow 的主体：结果里没有本租户任何文档，空间名不泄露
    const denied = await runQuery(queryDeps(), mallory, {
      question: "空间令牌用例正文",
    });
    expect(denied.evidence.every((e) => e.tenant_id !== TENANT)).toBe(true);
    expect(JSON.stringify(denied)).not.toContain("令牌用例空间");

    // 撤掉 alice 对 doc:sp-a 的文档级 allow：旧证据立即打不开（空间名也不会带出）
    await setDocRules("doc:sp-a", []);
    await expect(
      openEvidence(
        queryDeps(),
        alice,
        resp.evidence.find((e) => e.doc_id === "doc:sp-a")!.evidence_id,
      ),
    ).rejects.toBeInstanceOf(EvidenceNotFoundError);
  });
});
