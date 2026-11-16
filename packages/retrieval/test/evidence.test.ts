/**
 * Step 6 单元测试：EvidencePack 构建（去重/多样性/预算/父块扩展/冲突标记）。
 * OS 客户端以最小 stub 注入（mget 返回预置父块），不依赖真实 OpenSearch。
 */
import { describe, expect, it } from "vitest";
import { buildEvidencePack } from "../src/evidence.js";
import type { OpenSearchClient } from "../src/opensearch.js";
import type { RecallCandidate } from "../src/search.js";

function candidate(over: {
  chunkId: string;
  parentChunkId?: string | null;
  docId?: string;
  versionId?: string;
  body?: string;
  chunkHash?: string;
}): RecallCandidate {
  return {
    docId: over.docId ?? "doc:1",
    versionId: over.versionId ?? "ver:1",
    chunkId: over.chunkId,
    parentChunkId: over.parentChunkId ?? null,
    bm25Score: 1,
    vectorScore: 1,
    rrfScore: 0.03,
    source: {
      doc_id: over.docId ?? "doc:1",
      version_id: over.versionId ?? "ver:1",
      chunk_id: over.chunkId,
      parent_chunk_id: over.parentChunkId ?? null,
      doc_title: "测试文档",
      section_path: "章节",
      context_prefix: "前缀",
      body: over.body ?? `正文-${over.chunkId}`,
      codes: [],
      chunk_hash: over.chunkHash ?? `hash-${over.chunkId}`,
      block_ids: [`${over.chunkId}-b1`],
      page: 1,
      bbox: null,
      table_ref: null,
      authority_level: "normal",
      effective_from: null,
      effective_to: null,
      security_domain: null,
    },
  };
}

function stubOs(parentBodies: Record<string, string>): OpenSearchClient {
  return {
    mget: async (_index: string, ids: string[]) =>
      ids.map((id) => {
        const chunkId = id.split("|").pop()!;
        const body = parentBodies[chunkId];
        return body
          ? {
              tenant_id: "t1",
              doc_id: "doc:1",
              version_id: "ver:1",
              chunk_id: chunkId,
              body,
              block_ids: [`${chunkId}-pb1`, `${chunkId}-pb2`],
              page: 2,
            }
          : null;
      }),
  } as unknown as OpenSearchClient;
}

const RANKED_SCORES = (n: number) => Array.from({ length: n }, () => 1);

describe("buildEvidencePack", () => {
  it("同父块的多个子块合并为一条证据（small-to-big 去重）", async () => {
    const c1 = candidate({
      chunkId: "c1",
      parentChunkId: "p1",
      body: "子块一",
    });
    const c2 = candidate({
      chunkId: "c2",
      parentChunkId: "p1",
      body: "子块二",
    });
    const c3 = candidate({ chunkId: "c3", body: "独立子块" });
    const pack = await buildEvidencePack(
      stubOs({ p1: "父块完整语义正文" }),
      "idx",
      "t1",
      [c1, c2, c3],
      RANKED_SCORES(3),
    );
    expect(pack.items).toHaveLength(2);
    const parent = pack.items.find((e) => e.parent_chunk_id === "p1")!;
    expect(parent.text).toBe("父块完整语义正文");
    expect(parent.chunk_id).toBe("p1");
    expect(parent.block_ids).toContain("p1-pb1");
    expect(pack.pruned).toBe(1); // c2 去重裁剪
  });

  it("多样性：单文档证据数受 maxPerDoc 限制", async () => {
    const cs = ["a", "b", "c", "d"].map((x) =>
      candidate({ chunkId: `c-${x}`, body: `正文${x}` }),
    );
    const pack = await buildEvidencePack(
      stubOs({}),
      "idx",
      "t1",
      cs,
      RANKED_SCORES(4),
      { maxPerDoc: 2 },
    );
    expect(pack.items).toHaveLength(2);
    expect(pack.pruned).toBe(2);
  });

  it("token 预算：超预算候选被裁、较小候选仍可入选", async () => {
    const big = candidate({ chunkId: "c-big", body: "x".repeat(500) });
    const small = candidate({ chunkId: "c-small", body: "y".repeat(50) });
    const pack = await buildEvidencePack(
      stubOs({}),
      "idx",
      "t1",
      [big, small],
      RANKED_SCORES(2),
      { charBudget: 200 },
    );
    // big（500 正文 + 前缀）超 200 预算被裁；small（50+前缀）入选
    expect(pack.items.map((e) => e.chunk_id)).toEqual(["c-small"]);
    expect(pack.pruned).toBe(1);
  });

  it("冲突标记：同文档多版本证据并存（过渡期）时 conflict=true", async () => {
    const v1 = candidate({
      chunkId: "c-v1",
      versionId: "ver:1",
      body: "旧版本内容",
    });
    const v2 = candidate({
      chunkId: "c-v2",
      versionId: "ver:2",
      body: "新版本内容",
    });
    const pack = await buildEvidencePack(
      stubOs({}),
      "idx",
      "t1",
      [v1, v2],
      RANKED_SCORES(2),
    );
    expect(pack.items).toHaveLength(2);
    expect(pack.items.every((e) => e.conflict)).toBe(true);
  });

  it("evidence_id 形如 ev:<uuid> 且 content_hash 确定性", async () => {
    const c = candidate({ chunkId: "c1", body: "正文" });
    const pack = await buildEvidencePack(stubOs({}), "idx", "t1", [c], [1]);
    expect(pack.items[0]!.evidence_id).toMatch(/^ev:[0-9a-f-]{36}$/);
    expect(pack.items[0]!.content_hash).toMatch(/^fnv1a:[0-9a-f]+$/);
    const again = await buildEvidencePack(stubOs({}), "idx", "t1", [c], [1]);
    expect(again.items[0]!.content_hash).toBe(pack.items[0]!.content_hash);
  });

  it("双路召回来源被记录（bm25+vector）", async () => {
    const c = candidate({ chunkId: "c1", body: "正文" });
    const pack = await buildEvidencePack(stubOs({}), "idx", "t1", [c], [0.9]);
    expect(pack.items[0]!.sources).toEqual(["bm25", "vector"]);
    expect(pack.items[0]!.rerank_score).toBe(0.9);
  });
});
