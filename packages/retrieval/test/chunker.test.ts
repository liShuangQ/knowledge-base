import { describe, expect, it } from "vitest";
import { chunkDocument, splitLongText, type IrBlock } from "../src/chunker.js";
import { DeterministicContextualizer } from "../src/contextualizer.js";

function block(
  type: string,
  text: string,
  extra: Partial<IrBlock> = {},
): IrBlock {
  return {
    block_id:
      extra.block_id ??
      `blk:test-${type}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    text,
    confidence: 1,
    provenance: "extracted",
    ...extra,
  };
}

const META = {
  versionId: "ver:test-0001",
  docTitle: "差旅报销制度.pdf",
  domain: "finance",
  effectiveFrom: "2026-01-01T00:00:00Z",
  effectiveTo: null,
  language: "zh",
};

const ctxr = new DeterministicContextualizer();

describe("结构感知切块", () => {
  it("标题开启章节；parent 聚合章节、child 为段落", () => {
    const blocks: IrBlock[] = [
      block("heading", "第一章 报销范围", {
        block_id: "blk:h1",
        heading_level: 1,
        section_path: ["第一章 报销范围"],
      }),
      block("paragraph", "员工出差产生的交通费用可以报销。", {
        block_id: "blk:p1",
      }),
      block("paragraph", "住宿费按城市类别设置上限。", { block_id: "blk:p2" }),
      block("heading", "第二章 审批流程", {
        block_id: "blk:h2",
        heading_level: 1,
        section_path: ["第二章 审批流程"],
      }),
      block("paragraph", "报销单需部门经理审批。", { block_id: "blk:p3" }),
    ];
    const chunks = chunkDocument(blocks, META, ctxr);
    const parents = chunks.filter((c) => c.role === "parent");
    const children = chunks.filter((c) => c.role === "child");
    expect(parents.length).toBe(2); // 两个章节各一个 parent
    expect(children.length).toBe(5); // 两个标题 + 三个段落均为 child
    // child 挂到所属章节的 parent
    const p1 = children.find((c) => c.blockIds.includes("blk:p1"))!;
    const p3 = children.find((c) => c.blockIds.includes("blk:p3"))!;
    expect(p1.parentChunkId).not.toBe(p3.parentChunkId);
    // parent 覆盖整章文本
    const parent1 = parents.find((p) => p.blockIds.includes("blk:p1"))!;
    expect(parent1.text).toContain("报销范围");
    expect(parent1.text).toContain("住宿费");
  });

  it("表格按表头+行组组织；行组 child 复述表头并保留 table_ref 行区间", () => {
    const columns = ["费用项目", "上限（元/天）", "备注"];
    const blocks: IrBlock[] = [
      block("table", "费用项目 | 上限（元/天） | 备注", {
        block_id: "blk:tbl1",
        table_ref: { table_id: "tbl:1", row: 0, columns },
      }),
      ...Array.from({ length: 8 }, (_, i) =>
        block("table_row", `机票 | ${800 + i} | 经济舱`, {
          block_id: `blk:tr-${i}`,
          page: 2,
          table_ref: { table_id: "tbl:1", row: i + 1, columns },
        }),
      ),
      block("figure_caption", "表1 各类费用上限", { block_id: "blk:cap1" }),
    ];
    const chunks = chunkDocument(blocks, META, ctxr, { tableRowGroup: 6 });
    const parent = chunks.find(
      (c) => c.kind === "table" && c.role === "parent",
    )!;
    expect(parent.text).toContain("表头");
    expect(parent.text).toContain("表1 各类费用上限");
    const groups = chunks.filter((c) => c.kind === "table_row_group");
    expect(groups.length).toBe(2); // 8 行 / 6 行一组 = 2 组
    expect(groups[0]!.blockIds.length).toBe(6);
    // 行组文本以表头开头（独立可召回）并保留行区间证据
    expect(groups[0]!.text.startsWith("费用项目 | 上限（元/天） | 备注")).toBe(
      true,
    );
    expect(groups[0]!.tableRef).toMatchObject({
      table_id: "tbl:1",
      row_start: 1,
      row_end: 6,
    });
    expect(groups[0]!.page).toBe(2);
    expect(groups[1]!.tableRef).toMatchObject({ row_start: 7, row_end: 8 });
    // 所有行组挂同一 parent
    expect(new Set(groups.map((g) => g.parentChunkId)).size).toBe(1);
  });

  it("跨页延续表按 table_id 归并为一表", () => {
    const columns = ["科目", "金额"];
    const blocks: IrBlock[] = [
      block("table", "科目 | 金额", {
        block_id: "blk:t0",
        table_ref: { table_id: "tbl:9", row: 0, columns },
      }),
      block("table_row", "A | 1", {
        block_id: "blk:r1",
        page: 1,
        table_ref: { table_id: "tbl:9", row: 1, columns },
      }),
      block("table_row", "B | 2", {
        block_id: "blk:r2",
        page: 2,
        table_ref: { table_id: "tbl:9", row: 2, columns },
      }),
    ];
    const chunks = chunkDocument(blocks, META, ctxr);
    const parents = chunks.filter((c) => c.role === "parent");
    expect(parents.length).toBe(1);
  });

  it("header/footer 模板噪音不进入检索 chunk；证据定位保留 page/bbox", () => {
    const blocks: IrBlock[] = [
      block("header", "公司内部文件", { block_id: "blk:hdr" }),
      block("paragraph", "正文段落。", {
        block_id: "blk:p",
        page: 3,
        bbox: [72.0, 120.5, 300.0, 160.0],
      }),
      block("footer", "第 3 页", { block_id: "blk:ftr" }),
    ];
    const chunks = chunkDocument(blocks, META, ctxr);
    expect(chunks.every((c) => !c.blockIds.includes("blk:hdr"))).toBe(true);
    expect(chunks.every((c) => !c.blockIds.includes("blk:ftr"))).toBe(true);
    const child = chunks.find((c) => c.blockIds.includes("blk:p"))!;
    expect(child.page).toBe(3);
    expect(child.bbox).toEqual([72.0, 120.5, 300.0, 160.0]);
  });

  it("超长段落按句读确定性切分；父块超限顺序聚合", () => {
    const long = "这是一段很长的说明。".repeat(80); // ~720 字
    const blocks = [block("paragraph", long, { block_id: "blk:long" })];
    const chunks = chunkDocument(blocks, META, ctxr, {
      childMaxChars: 120,
      parentMaxChars: 300,
    });
    const children = chunks.filter((c) => c.role === "child");
    expect(children.length).toBeGreaterThan(1);
    for (const c of children) {
      expect(c.text.length).toBeLessThanOrEqual(130); // 句读边界容差
      expect(c.blockIds).toEqual(["blk:long"]);
    }
    const parents = chunks.filter((c) => c.role === "parent");
    expect(parents.length).toBeGreaterThan(1);
    expect(parents.every((p) => p.text.length <= 320)).toBe(true);
  });

  it("上下文前缀含标题/章节/业务域/生效窗；index_text = 前缀+原文", () => {
    const blocks = [
      block("heading", "第一章 总则", {
        block_id: "blk:h",
        section_path: ["第一章 总则"],
      }),
      block("paragraph", "本制度适用于全体员工。", { block_id: "blk:p" }),
    ];
    const chunks = chunkDocument(blocks, META, ctxr);
    const child = chunks.find((c) => c.blockIds.includes("blk:p"))!;
    expect(child.contextPrefix).toContain("差旅报销制度.pdf");
    expect(child.contextPrefix).toContain("第一章 总则");
    expect(child.contextPrefix).toContain("业务域:finance");
    expect(child.contextPrefix).toContain("生效:2026-01-01~今");
    expect(child.indexText).toBe(`${child.contextPrefix}\n${child.text}`);
  });

  it("确定性：同一输入两次切块结果完全一致（chunkId 与 hash）", () => {
    const blocks = [
      block("heading", "H", { block_id: "blk:h", section_path: ["H"] }),
      block("paragraph", "段落一。", { block_id: "blk:p1" }),
      block("table", "a | b", {
        block_id: "blk:t",
        table_ref: { table_id: "tbl:1", row: 0, columns: ["a", "b"] },
      }),
      block("table_row", "1 | 2", {
        block_id: "blk:r",
        table_ref: { table_id: "tbl:1", row: 1, columns: ["a", "b"] },
      }),
    ];
    const a = chunkDocument(blocks, META, ctxr);
    const b = chunkDocument(blocks, META, ctxr);
    expect(a.map((c) => [c.chunkId, c.chunkHash, c.text])).toEqual(
      b.map((c) => [c.chunkId, c.chunkHash, c.text]),
    );
  });

  it("chunkId 由版本派生且稳定有序", () => {
    const blocks = [block("paragraph", "x", { block_id: "blk:p" })];
    const chunks = chunkDocument(blocks, META, ctxr);
    expect(chunks[0]!.chunkId.startsWith("chk:test-0001-")).toBe(true);
  });
});

describe("splitLongText", () => {
  it("句读优先、硬截断兜底", () => {
    const text = "短句。".repeat(100);
    const parts = splitLongText(text, 60);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("").replace(/。/g, "")).toBe(text.replace(/。/g, ""));
    const hard = splitLongText("a".repeat(200), 60);
    expect(hard.every((p) => p.length <= 60)).toBe(true);
  });
});
