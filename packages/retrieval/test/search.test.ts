/**
 * Step 6 单元测试：查询规范化/路由/RRF 融合（make test 的一部分，无需外部依赖）。
 */
import { describe, expect, it } from "vitest";
import type { SearchHit } from "../src/opensearch.js";
import {
  buildPrefilter,
  fuseRRF,
  normalizeQuery,
  prefilterClauses,
  routeQuery,
  RRF_K,
} from "../src/search.js";

function hit(id: string, chunkId: string, score: number | null): SearchHit {
  return { _id: id, _score: score, _source: { chunk_id: chunkId } };
}

describe("normalizeQuery", () => {
  it("保留编号并抽取 code；路由 exact", () => {
    const nq = normalizeQuery("  报销单  KB-2026-R7  什么时候提交  ");
    expect(nq.normalized).toBe("报销单 KB-2026-R7 什么时候提交");
    expect(nq.codes).toContain("KB-2026-R7");
    expect(routeQuery(nq)).toBe("exact");
  });

  it("纯语义问题路由 semantic；terms 去停用词", () => {
    const nq = normalizeQuery("出差住宿的上限是什么");
    expect(nq.codes).toHaveLength(0);
    expect(routeQuery(nq)).toBe("semantic");
    expect(nq.terms.some((t) => t === "的" || t === "什么")).toBe(false);
    expect(nq.terms.some((t) => t.includes("住宿"))).toBe(true);
  });

  it("金额/比例中的纯数字不触发 exact 路由", () => {
    const nq = normalizeQuery("采购金额超过100万元需要谁审批");
    expect(nq.codes).toHaveLength(0);
    expect(routeQuery(nq)).toBe("semantic");
  });

  it("否定词保留（不得被当停用词清洗）", () => {
    const nq = normalizeQuery("不可报销的项目有哪些");
    expect(nq.normalized).toContain("不可报销");
  });
});

describe("fuseRRF", () => {
  it("双路命中的块得分高于单路；名次按 RRF 降序", () => {
    const bm25 = [hit("a", "chk:a", 3.2), hit("b", "chk:b", 2.1)];
    const vector = [hit("b", "chk:b", 0.9), hit("c", "chk:c", 0.8)];
    const fused = fuseRRF(bm25, vector);
    const byId = new Map(fused.map((c) => [c.chunkId, c]));
    // b 双路：1/(60+2)+1/(60+1) > a 单路 1/61
    expect(byId.get("chk:b")!.rrfScore).toBeGreaterThan(
      byId.get("chk:a")!.rrfScore,
    );
    expect(fused[0]!.chunkId).toBe("chk:b");
    expect(byId.get("chk:b")!.bm25Score).toBe(2.1);
    expect(byId.get("chk:b")!.vectorScore).toBe(0.9);
    expect(byId.get("chk:c")!.bm25Score).toBeNull();
  });

  it("同 RRF 分按 chunkId 字典序稳定排序（确定性）", () => {
    // 两块各在一路召回中排第 1 → RRF 分相同（1/(k+1)），触发同分裁决
    const fusedA = fuseRRF([hit("x", "chk:z", 1)], [hit("y", "chk:a", 1)]);
    const fusedB = fuseRRF([hit("x", "chk:z", 1)], [hit("y", "chk:a", 1)]);
    expect(fusedA.map((c) => c.chunkId)).toEqual(["chk:a", "chk:z"]);
    expect(fusedA.map((c) => c.rrfScore)).toEqual(
      fusedB.map((c) => c.rrfScore),
    );
  });

  it("RRF 常数敏感性：rank1 贡献 1/(k+1)", () => {
    const fused = fuseRRF([hit("a", "chk:a", 1)], []);
    expect(fused[0]!.rrfScore).toBeCloseTo(1 / (RRF_K + 1), 10);
  });
});

describe("buildPrefilter", () => {
  it("包含 tenant/ACL tokens/state=active/时效/表格父块排除五类子句", () => {
    const asOf = new Date("2026-06-01T00:00:00Z");
    const pre = buildPrefilter({
      tenantId: "t1",
      aclTokens: ["user:alice", "group:finance"],
      asOf,
    });
    const clauses = prefilterClauses(pre) as Record<string, unknown>[];
    expect(clauses).toHaveLength(5);
    expect(clauses[0]).toEqual({ term: { tenant_id: "t1" } });
    expect(clauses[1]).toEqual({
      terms: { acl_tokens: ["user:alice", "group:finance"] },
    });
    expect(clauses[2]).toEqual({ term: { state: "active" } });
    expect(JSON.stringify(clauses[3])).toContain("effective_from");
    expect(JSON.stringify(clauses[4])).toContain('"kind":"table"');
  });

  it("元数据筛选解析出的 docIds 作为第 6 个子句下推（打分前排除）", () => {
    const pre = buildPrefilter({
      tenantId: "t1",
      aclTokens: ["user:alice"],
      asOf: new Date("2026-06-01T00:00:00Z"),
      docIds: ["doc:a", "doc:b"],
    });
    const clauses = prefilterClauses(pre) as Record<string, unknown>[];
    expect(clauses).toHaveLength(6);
    expect(clauses[5]).toEqual({ terms: { doc_id: ["doc:a", "doc:b"] } });
  });
});
