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
import {
  QUALITY_OPS_CASES,
  QUALITY_OPS_DOCS,
} from "../src/eval/qualityOpsCorpus.js";
import { factCovered } from "../src/eval/runner.js";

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

  it("质量运营集契约：20 篇语料、171 条用例、gold 引用与切片覆盖自洽", () => {
    expect(QUALITY_OPS_DOCS).toHaveLength(20);
    expect(QUALITY_OPS_CASES).toHaveLength(171);
    expect(new Set(QUALITY_OPS_CASES.map((c) => c.case_id)).size).toBe(171);
    const docs = new Map(
      QUALITY_OPS_DOCS.map((d) => [
        d.docId,
        new Set(d.blocks.map((b) => b.block_id)),
      ]),
    );
    for (const c of QUALITY_OPS_CASES) {
      for (const g of c.gold_evidence) {
        expect(docs.get(g.doc_id)?.has(g.block_id), c.case_id).toBe(true);
      }
    }
    for (const slice of [
      "fact",
      "paraphrase",
      "table",
      "multihop",
      "version",
      "no_evidence",
      "security",
      "injection",
      "metadata",
      "authority",
      "agent",
    ]) {
      expect(
        QUALITY_OPS_CASES.filter((c) => c.tags.includes(slice)).length,
        slice,
      ).toBeGreaterThan(0);
    }
  });

  it("事实判定容忍中文数字写法，且不把“一线/一般”误判为数字", () => {
    expect(factCovered("5", "P0 故障须在五分钟内响应")).toBe(true);
    expect(factCovered("10", "满十年年假十天")).toBe(true);
    expect(factCovered("20", "二十年")).toBe(true);
    expect(factCovered("5", "百分之五")).toBe(true);
    expect(factCovered("1", "一线城市")).toBe(false);
    expect(factCovered("5", "一线城市住宿上限 650 元")).toBe(false);
  });
});
