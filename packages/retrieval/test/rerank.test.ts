/**
 * Step 6 单元测试：确定性重排 / cross-encoder 适配器 / 降级回退 / 引用支持度校验。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CrossEncoderReranker,
  RerankError,
  rerankCandidates,
} from "../src/rerank.js";
import type { RecallCandidate } from "../src/search.js";
import { verifyClaimSupport } from "../src/verify.js";

interface CandidateOverrides {
  chunkId?: string;
  codes?: string[];
  body?: string;
}

function candidate(over: CandidateOverrides = {}): RecallCandidate {
  return {
    docId: "doc:1",
    versionId: "ver:1",
    chunkId: over.chunkId ?? "chk:1",
    parentChunkId: null,
    bm25Score: 1,
    vectorScore: 1,
    rrfScore: 0.03,
    source: {
      doc_id: "doc:1",
      chunk_id: over.chunkId ?? "chk:1",
      doc_title: "差旅制度",
      section_path: "差旅 › 住宿",
      context_prefix: "差旅报销制度 第一章",
      body: over.body ?? "住宿上限 600 元",
      codes: over.codes ?? [],
    },
  };
}

describe("DeterministicReranker", () => {
  it("编号精确命中的候选排最前（exact 语义）", async () => {
    const withCode = candidate({
      chunkId: "chk:code",
      codes: ["KB-2026-R7"],
      body: "报销单编号 KB-2026-R7 提交期限 15 个工作日",
    });
    const noCode = candidate({
      chunkId: "chk:plain",
      body: "报销流程概述文字",
    });
    const res = await rerankCandidates({
      question: "KB-2026-R7 报销单提交期限",
      terms: ["报销"],
      codes: ["KB-2026-R7"],
      candidates: [noCode, withCode],
    });
    expect(res.ranked[0]!.candidate.chunkId).toBe("chk:code");
    expect(res.degraded).toBe(false);
    expect(res.provider).toContain("deterministic");
  });

  it("同输入必得同输出（排序稳定）", async () => {
    const input = {
      question: "住宿标准",
      terms: ["住宿"],
      codes: [],
      candidates: [
        candidate({ chunkId: "chk:a", body: "住宿说明一" }),
        candidate({ chunkId: "chk:b", body: "住宿标准 450 元" }),
      ],
    };
    const a = await rerankCandidates(input);
    const b = await rerankCandidates(input);
    expect(a.ranked.map((r) => r.candidate.chunkId)).toEqual(
      b.ranked.map((r) => r.candidate.chunkId),
    );
  });
});

describe("CrossEncoderReranker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("按 /rerank 返回的 relevance_score 重排", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.9 },
              { index: 0, relevance_score: 0.2 },
            ],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new CrossEncoderReranker({
      url: "https://rerank.test",
      apiKey: "k",
      model: "bge-test",
    });
    const res = await rerankCandidates(
      {
        question: "住宿上限",
        terms: ["住宿"],
        codes: [],
        candidates: [
          candidate({ chunkId: "chk:a" }),
          candidate({ chunkId: "chk:b" }),
        ],
      },
      { provider },
    );
    expect(res.ranked[0]!.candidate.chunkId).toBe("chk:b");
    expect(res.degraded).toBe(false);
    const call = fetchMock.mock.calls[0] as unknown[];
    expect(String(call[0])).toContain("/rerank");
  });

  it("端点失败回退确定性重排并标记 degraded（顺序降级、候选集不变）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    const provider = new CrossEncoderReranker({
      url: "https://rerank.test",
      apiKey: "k",
      model: "bge-test",
    });
    const res = await rerankCandidates(
      {
        question: "住宿上限",
        terms: ["住宿"],
        codes: [],
        candidates: [candidate({ chunkId: "chk:a" })],
      },
      { provider },
    );
    expect(res.degraded).toBe(true);
    expect(res.provider).toContain("→");
    expect(res.ranked).toHaveLength(1);
  });

  it("返回数量不符 fail closed 抛错（由降级路径接管）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ results: [{ index: 0, relevance_score: 1 }] }),
            {
              status: 200,
            },
          ),
      ),
    );
    const provider = new CrossEncoderReranker({
      url: "https://rerank.test",
      apiKey: "k",
      model: "bge-test",
    });
    await expect(
      provider.rerank({
        question: "q",
        terms: [],
        codes: [],
        candidates: [
          candidate({ chunkId: "chk:a" }),
          candidate({ chunkId: "chk:b" }),
        ],
      }),
    ).rejects.toBeInstanceOf(RerankError);
  });
});

describe("verifyClaimSupport", () => {
  it("证据覆盖的数值/编号通过", () => {
    const v = verifyClaimSupport("住宿上限为每晚 600 元，编号 KB-2026-R7", [
      "一线城市住宿上限为每晚 600 元；单据编号 KB-2026-R7。",
    ]);
    expect(v).toHaveLength(0);
  });

  it("证据未覆盖的数值被拦截", () => {
    const v = verifyClaimSupport("住宿上限为每晚 900 元", ["上限为 600 元"]);
    expect(v).toEqual([{ kind: "number", token: "900" }]);
  });

  it("全角数字与千分位归一后等价", () => {
    const v = verifyClaimSupport("金额为 1,500 元", ["核定金额为１５００元"]);
    expect(v).toHaveLength(0);
  });

  it("编号不一致被拦截（kind=code）", () => {
    const v = verifyClaimSupport("错误码 E-2001 表示超时", [
      "错误码 E-2002 表示校准漂移",
    ]);
    expect(v.some((x) => x.kind === "code" && x.token === "E-2001")).toBe(true);
  });

  it("纯定性 claim（无数值编号）不误伤", () => {
    expect(
      verifyClaimSupport("住宿费用有上限", ["住宿费用有上限规定"]),
    ).toHaveLength(0);
  });
});
