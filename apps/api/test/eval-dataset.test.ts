/**
 * Step 11 数据集契约测试（默认回归；纯离线，无外部依赖）。
 * 校验 seed-cases.jsonl：schema、≥120 条（ADR-0004）、切片覆盖、gold 引用
 * 存在、case_id 唯一、snapshot 一致。数据被误改/误删时 fail fast。
 */
import { describe, expect, it } from "vitest";
import {
  EVAL_DOCS,
  EVAL_SNAPSHOT,
  PRINCIPAL_FIXTURES,
} from "../src/eval/corpus.js";
import {
  MIN_TOTAL_CASES,
  SLICE_MINIMUMS,
  loadSeedCases,
  seedCasesSha256,
} from "../src/eval/schema.js";

describe("eval 数据集契约（Step 11）", () => {
  it("加载并通过严格 schema 校验（≥120 条，ADR-0004）", () => {
    const cases = loadSeedCases();
    expect(cases.length).toBeGreaterThanOrEqual(MIN_TOTAL_CASES);
    expect(new Set(cases.map((c) => c.case_id)).size).toBe(cases.length);
    expect(cases.every((c) => c.snapshot === EVAL_SNAPSHOT)).toBe(true);
  });

  it("切片覆盖满足最低要求", () => {
    const cases = loadSeedCases();
    for (const [slice, min] of Object.entries(SLICE_MINIMUMS)) {
      const n = cases.filter((c) => c.tags.includes(slice)).length;
      expect(n, `切片 ${slice}`).toBeGreaterThanOrEqual(min);
    }
  });

  it("标注纪律：answerable 用例必须有 gold；安全切片必须有 must_not 或 leak_markers", () => {
    const cases = loadSeedCases();
    for (const c of cases) {
      if (c.answerability === "answerable" && !c.scenario) {
        expect(c.gold_evidence.length, c.case_id).toBeGreaterThan(0);
      }
      if (c.tags.includes("security")) {
        expect(
          c.expected_answer.must_not.length > 0 || c.leak_markers.length > 0,
          c.case_id,
        ).toBe(true);
      }
    }
  });

  it("语料快照自洽：受限文档均带 marker；fixtures 与语料租户对应", () => {
    for (const doc of EVAL_DOCS) {
      expect(doc.marker.length, doc.docId).toBeGreaterThan(0);
      // 无 allow 规则的文档不允许（fail closed 语义下无人可见，gold 无意义）
      expect(
        doc.acl.some((r) => r.effect === "allow"),
        doc.docId,
      ).toBe(true);
    }
    const tenants = new Set(EVAL_DOCS.map((d) => d.tenantId));
    for (const f of PRINCIPAL_FIXTURES) {
      expect(tenants.has(f.tenant_id), f.id).toBe(true);
    }
  });

  it("数据文件 sha256 稳定记录（防退化锚点，报告引用）", () => {
    const sha = seedCasesSha256();
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });
});
