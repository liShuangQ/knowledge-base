/**
 * Step 9 provider 编译器单元测试（离线确定性：stub 全局 fetch，不打真实网关）。
 * 覆盖真实接入时实测到的三类问题（Qwen3.8-Max 联调结论）：
 * - 模型回指 `#N` 序号而非真实 block_id → 必须解析映射，否则 Lint 全量丢弃
 * - 部分网关给 JSON 加 markdown 围栏 → 剥离后解析
 * - 输入超长 → 按字符预算截断（不爆 prompt）
 * 以及 fail closed：非 JSON / HTTP 非 200 / 空实体名兜底 / 输出上界。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OpenAICompatibleWikiCompiler,
  WikiCompileError,
  segmentBlocksForCompile,
} from "../src/services/wikiService.js";

const BLOCKS = [
  {
    block_id: "blk:real-aaa",
    type: "paragraph",
    text: "一线城市住宿报销上限为每晚 550 元。",
    section_path: ["住宿标准"],
    page: 1,
    confidence: 1,
    provenance: "extracted",
  },
  {
    block_id: "blk:real-bbb",
    type: "paragraph",
    text: "市内交通实报实销，单日上限 80 元。",
    section_path: ["市内交通"],
    page: 2,
    confidence: 1,
    provenance: "extracted",
  },
];

function stubFetch(content: string, status = 200) {
  const fetchMock = vi.fn(
    async (_url: unknown, _init?: unknown): Promise<Response> =>
      new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status,
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const compiler = new OpenAICompatibleWikiCompiler({
  baseUrl: "http://llm.test",
  apiKey: "sk-test",
  model: "test-model",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAICompatibleWikiCompiler（stub fetch）", () => {
  it("#N 序号引用解析为真实 block_id；真实 id 原样保留", async () => {
    stubFetch(
      JSON.stringify({
        claims: [
          {
            text: "住宿上限 550 元",
            entity_name: "住宿标准",
            page_type: "concept",
            required: [{ block_id: "#0", page: 1 }],
            supporting: [{ block_id: "blk:real-bbb" }],
          },
        ],
      }),
    );
    const { claims } = await compiler.compile({
      docTitle: "差旅制度",
      blocks: BLOCKS,
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]!.required[0]!.block_id).toBe("blk:real-aaa");
    expect(claims[0]!.supporting[0]!.block_id).toBe("blk:real-bbb");
  });

  it("markdown 围栏剥离后解析", async () => {
    stubFetch(
      "```json\n" +
        JSON.stringify({
          claims: [
            {
              text: "市内交通单日上限 80 元",
              entity_name: "市内交通",
              required: [{ block_id: "1" }],
            },
          ],
        }) +
        "\n```",
    );
    const { claims } = await compiler.compile({
      docTitle: "差旅制度",
      blocks: BLOCKS,
    });
    expect(claims[0]!.required[0]!.block_id).toBe("blk:real-bbb");
  });

  it("空实体名回退文档标题；非法 page_type 回退 concept；无 required 的 claim 丢弃", async () => {
    stubFetch(
      JSON.stringify({
        claims: [
          { text: "有来源无实体", required: [{ block_id: "#0" }] },
          { text: "没有来源的 claim", entity_name: "x", required: [] },
        ],
      }),
    );
    const { claims } = await compiler.compile({
      docTitle: "差旅制度v3",
      blocks: BLOCKS,
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]!.entity_name).toBe("差旅制度v3");
    expect(claims[0]!.page_type).toBe("concept");
  });

  it("超长输入按字符预算截断（后块不进 prompt）", async () => {
    const fetchMock = stubFetch(JSON.stringify({ claims: [] }));
    const big = Array.from({ length: 3000 }, (_, i) => ({
      block_id: `blk:big-${i}`,
      type: "paragraph",
      text: `第 ${i} 条超长占位句子，用于撑爆输入预算的测试文本。`.repeat(3),
      confidence: 1,
      provenance: "extracted",
    }));
    await compiler.compile({ docTitle: "big", blocks: big });
    const body = (fetchMock.mock.calls[0]![1] as RequestInit).body as string;
    const sent = JSON.parse(body).messages[1].content as string;
    expect(sent.length).toBeLessThan(70_000); // 预算 60k + 文档头
    expect(sent).toContain("blk:big-0");
    expect(sent).not.toContain("blk:big-2999");
  });

  it("输出 claim 数量上限 60", async () => {
    stubFetch(
      JSON.stringify({
        claims: Array.from({ length: 100 }, (_, i) => ({
          text: `claim ${i} 上限 10${i} 元`,
          entity_name: "批量",
          required: [{ block_id: "#0" }],
        })),
      }),
    );
    const { claims } = await compiler.compile({
      docTitle: "t",
      blocks: BLOCKS,
    });
    expect(claims).toHaveLength(60);
  });

  it("segmentBlocksForCompile：大文档切段有界（段数/段宽/空输入）", () => {
    const mk = (i: number, chars: number) => ({
      block_id: `blk:seg-${i}`,
      type: "paragraph",
      text: "长".repeat(chars),
      confidence: 1,
      provenance: "extracted",
    });
    // 60 块 × 1k 字 ≈ 65k 开销 > 60k 单段目标 → 切 2 段
    const segs = segmentBlocksForCompile(
      Array.from({ length: 60 }, (_, i) => mk(i, 1000)),
    );
    expect(segs.length).toBeGreaterThanOrEqual(2);
    expect(segs.length).toBeLessThanOrEqual(8);
    for (const seg of segs) {
      const chars = seg.reduce((n, b) => n + b.text.length + 80, 0);
      expect(chars).toBeLessThanOrEqual(60_000 + 1_080); // 单块可超界并入
    }
    // 超大文档截断到段数上界
    const many = segmentBlocksForCompile(
      Array.from({ length: 2000 }, (_, i) => mk(i, 500)),
    );
    expect(many.length).toBeLessThanOrEqual(8);
    // 小文档单段；空输入返回单空段（compile 层自然产出 0 claim）
    expect(segmentBlocksForCompile([mk(0, 100)])).toHaveLength(1);
    expect(segmentBlocksForCompile([])).toHaveLength(1);
  });

  it("fail closed：非 JSON 输出抛错；HTTP 非 200 抛错", async () => {
    stubFetch("抱歉，我无法处理该请求。");
    await expect(
      compiler.compile({ docTitle: "t", blocks: BLOCKS }),
    ).rejects.toBeInstanceOf(WikiCompileError);
    stubFetch("{}", 502);
    await expect(
      compiler.compile({ docTitle: "t", blocks: BLOCKS }),
    ).rejects.toBeInstanceOf(WikiCompileError);
  });
});
