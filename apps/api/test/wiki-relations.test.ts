/**
 * Wiki 知识关系图推导纯函数单测（无外部依赖）：
 * - mentions：最长匹配优先、名称长度门槛、忽略大小写、多 claim 权重；
 * - 部分可见页（entity_name = null）不参与任何关系（fail closed）；
 * - shared_code：只认标识型编号（含字母+数字），纯数字金额不连边；
 * - 截取子图：度数优先、无悬挂边、上限生效。
 */
import { describe, expect, it } from "vitest";
import {
  buildWikiRelations,
  selectWikiRelationGraph,
  type WikiRelationClaimInput,
  type WikiRelationPageInput,
} from "../src/services/wikiRelations.js";

function page(
  page_id: string,
  entity_name: string | null,
  visible_claims = 1,
): WikiRelationPageInput {
  return { page_id, entity_name, page_type: "concept", visible_claims };
}

function claim(
  claim_id: string,
  page_id: string,
  text: string,
  codes: string[] = [],
): WikiRelationClaimInput {
  return { claim_id, page_id, text, codes };
}

describe("buildWikiRelations", () => {
  it("claim 文本提及其他页面实体名 → mentions 边；多 claim 累计权重", () => {
    const graph = buildWikiRelations(
      [page("p-travel", "差旅报销制度"), page("p-hotel", "住宿标准")],
      [
        claim("c1", "p-travel", "一线城市住宿标准为每晚 800 元。"),
        claim("c2", "p-travel", "住宿标准按城市分级执行。"),
      ],
    );
    expect(graph.edges).toEqual([
      {
        source: "p-travel",
        target: "p-hotel",
        relation: "mentions",
        weight: 2,
      },
    ]);
  });

  it("最长匹配优先：命中长名称后不再命中其短子串", () => {
    const graph = buildWikiRelations(
      [
        page("p-long", "差旅报销制度"),
        page("p-short", "差旅报销"),
        page("p-src", "费用管理"),
      ],
      [claim("c1", "p-src", "本费用管理遵循差旅报销制度的相关要求。")],
    );
    const targets = graph.edges.map((e) => e.target);
    expect(targets).toEqual(["p-long"]);
  });

  it("名称长度门槛（< 3 不匹配）与自引用不出边；忽略大小写/全半角", () => {
    const graph = buildWikiRelations(
      [
        page("p-ot", "加班"),
        page("p-a", "Agent Harness"),
        page("p-b", "安全验收"),
      ],
      [
        claim("c1", "p-a", "加班审批流程见本页。"),
        claim("c2", "p-a", "AGENT HARNESS 不引用自身。"),
        claim("c3", "p-b", "安全验收遵循 agent　harness 规范。"),
      ],
    );
    expect(graph.edges).toEqual([
      {
        source: "p-b",
        target: "p-a",
        relation: "mentions",
        weight: 1,
      },
    ]);
  });

  it("部分可见页（entity_name = null）不产生也不接收关系", () => {
    const graph = buildWikiRelations(
      [
        page("p-visible", "报销时限"),
        page("p-partial", null),
        page("p-target", "审批流程"),
      ],
      [
        claim("c1", "p-visible", "审批流程需在 30 日内完成。"),
        // 部分可见页的 claim 即便提到别人，也不得推导关系
        claim("c2", "p-partial", "本页提到审批流程。"),
        claim("c3", "p-target", "报销时限为 30 日。"),
      ],
    );
    // 只有完全可见页面之间的提及边
    expect(graph.edges).toEqual([
      {
        source: "p-target",
        target: "p-visible",
        relation: "mentions",
        weight: 1,
      },
      {
        source: "p-visible",
        target: "p-target",
        relation: "mentions",
        weight: 1,
      },
    ]);
    const partial = graph.nodes.find((n) => n.page_id === "p-partial");
    expect(partial).toMatchObject({
      title: null,
      entity_name: null,
      visible_claims: 1,
    });
  });

  it("shared_code：只认标识型编号；纯数字金额忽略；多编号累计权重", () => {
    const graph = buildWikiRelations(
      [
        page("p-a", "差旅住宿标准"),
        page("p-b", "财务审批限额"),
        page("p-c", "无关页面"),
      ],
      [
        claim("c1", "p-a", "住宿标准为 800 元。", [
          "KB-2026-ABC",
          "kb-2026-xyz",
          "800",
        ]),
        claim("c2", "p-b", "审批引用 KB-2026-ABC 与 KB-2026-XYZ。", [
          "KB-2026-ABC",
          "KB-2026-XYZ",
        ]),
        claim("c3", "p-c", "金额 800 元。", ["800"]),
      ],
    );
    expect(graph.edges.filter((e) => e.relation === "shared_code")).toEqual([
      {
        source: "p-a",
        target: "p-b",
        relation: "shared_code",
        weight: 2,
      },
    ]);
  });

  it("同页多条 claim 共享编号只算一次", () => {
    const graph = buildWikiRelations(
      [page("p-a", "页面甲"), page("p-b", "页面乙")],
      [
        claim("c1", "p-a", "甲 1", ["SEC-DNY-4477"]),
        claim("c2", "p-a", "甲 2", ["SEC-DNY-4477"]),
        claim("c3", "p-b", "乙 1", ["SEC-DNY-4477"]),
      ],
    );
    expect(graph.edges).toEqual([
      {
        source: "p-a",
        target: "p-b",
        relation: "shared_code",
        weight: 1,
      },
    ]);
  });
});

describe("selectWikiRelationGraph", () => {
  it("度数优先截取节点，输出只保留两端都在图内的边", () => {
    const graph = buildWikiRelations(
      [
        page("p-hub", "差旅制度"),
        page("p-a", "住宿标准"),
        page("p-b", "交通标准"),
        page("p-isolated", "孤立页面"),
      ],
      [
        claim("c1", "p-hub", "住宿标准与交通标准均在差旅制度中规定。"),
        claim("c2", "p-a", "住宿标准见差旅制度。"),
      ],
    );
    const selected = selectWikiRelationGraph(graph, 2);
    expect(selected.nodes.map((n) => n.page_id)).toEqual(["p-a", "p-hub"]);
    const ids = new Set(selected.nodes.map((n) => n.page_id));
    for (const e of selected.edges) {
      expect(ids.has(e.source)).toBe(true);
      expect(ids.has(e.target)).toBe(true);
    }
    expect(selected.edges.length).toBeGreaterThan(0);
  });

  it("节点数不超过上限且节点在 limit 内原样返回", () => {
    const graph = buildWikiRelations(
      [page("p-a", "页面甲"), page("p-b", "页面乙")],
      [claim("c1", "p-a", "页面乙规定如下。")],
    );
    expect(selectWikiRelationGraph(graph, 10)).toBe(graph);
  });
});
