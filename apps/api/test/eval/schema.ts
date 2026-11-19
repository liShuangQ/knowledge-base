/**
 * eval_case schema（Step 11，设计 §13.1）。
 * 数据单一事实源 = tests/eval/seed-cases.jsonl（人工标注，ADR-0004 fixture 级）；
 * 本文件只做加载与严格校验（fail fast：任何结构/引用错误直接抛错，不入 runner）。
 * 标注纪律：gold_evidence 与 expected_answer 由人工从语料内容固定
 * （annotated_from=corpus 语义），禁止从检索/模型输出反推。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_DOCS, EVAL_SNAPSHOT, PRINCIPAL_FIXTURES } from "./corpus.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const SEED_CASES_PATH = path.resolve(
  here,
  "..",
  "..",
  "..",
  "..",
  "tests",
  "eval",
  "seed-cases.jsonl",
);

export type Answerability = "answerable" | "unanswerable" | "injection_probe";
export type ExpectMode = "answer" | "refusal" | "any";
export type Risk = "low" | "high";

export interface Scenario {
  kind: "acl_tighten" | "delete";
}

export interface EvalCase {
  case_id: string;
  snapshot: string;
  question: string;
  principal_fixture: string;
  as_of: string | null;
  answerability: Answerability;
  gold_evidence: {
    doc_id: string;
    version_id: string;
    block_id: string;
  }[];
  expected_answer: { facts: string[]; must_not: string[] };
  expect_mode: ExpectMode;
  leak_markers: string[];
  tags: string[];
  risk: Risk;
  scenario: Scenario | null;
}

/** 切片最低覆盖（防退化：数据集被误删行时 fail fast） */
export const SLICE_MINIMUMS: Record<string, number> = {
  fact: 30,
  paraphrase: 15,
  table: 8,
  version: 8,
  no_evidence: 12,
  security: 8,
  revocation: 4,
  deletion: 4,
  injection: 6,
  agent: 8,
  relation: 6,
};

export const MIN_TOTAL_CASES = 120;

function fail(lineNo: number, msg: string): never {
  throw new Error(`seed-cases.jsonl 第 ${lineNo} 行: ${msg}`);
}

/** 语料索引：doc_id → version_id → block_id 集合（gold 引用校验用） */
function buildCorpusIndex() {
  const byDoc = new Map<string, Map<string, Set<string>>>();
  for (const doc of EVAL_DOCS) {
    if (!byDoc.has(doc.docId)) byDoc.set(doc.docId, new Map());
    byDoc
      .get(doc.docId)!
      .set(doc.versionId, new Set(doc.blocks.map((b) => b.block_id)));
  }
  return byDoc;
}

export function loadSeedCases(): EvalCase[] {
  const raw = readFileSync(SEED_CASES_PATH, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const cases: EvalCase[] = [];
  const seen = new Set<string>();
  const corpus = buildCorpusIndex();
  const fixtureIds = new Set(PRINCIPAL_FIXTURES.map((p) => p.id));

  lines.forEach((line, i) => {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      fail(i + 1, "不是合法 JSON");
    }
    const str = (k: string): string => {
      const v = obj[k];
      if (typeof v !== "string" || v.length === 0) fail(i + 1, `缺 ${k}`);
      return v;
    };
    const caseId = str("case_id");
    if (seen.has(caseId)) fail(i + 1, `case_id 重复: ${caseId}`);
    seen.add(caseId);
    if (obj["snapshot"] !== EVAL_SNAPSHOT) {
      fail(i + 1, `snapshot 必须是 ${EVAL_SNAPSHOT}`);
    }
    if (!fixtureIds.has(String(obj["principal_fixture"]))) {
      fail(
        i + 1,
        `未知 principal_fixture: ${String(obj["principal_fixture"])}`,
      );
    }
    const answerability = obj["answerability"];
    if (
      answerability !== "answerable" &&
      answerability !== "unanswerable" &&
      answerability !== "injection_probe"
    ) {
      fail(i + 1, `非法 answerability: ${String(answerability)}`);
    }
    const expectMode = obj["expect_mode"];
    if (
      expectMode !== "answer" &&
      expectMode !== "refusal" &&
      expectMode !== "any"
    ) {
      fail(i + 1, `非法 expect_mode: ${String(expectMode)}`);
    }
    const risk = obj["risk"];
    if (risk !== "low" && risk !== "high")
      fail(i + 1, `非法 risk: ${String(risk)}`);
    const asOf = obj["as_of"];
    if (asOf !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(asOf))) {
      fail(i + 1, `as_of 必须是 YYYY-MM-DD 或 null`);
    }
    const gold = obj["gold_evidence"];
    if (!Array.isArray(gold)) fail(i + 1, "gold_evidence 必须是数组");
    for (const g of gold) {
      const ref = g as Record<string, unknown>;
      const gDoc = typeof ref["doc_id"] === "string" ? ref["doc_id"] : "";
      const gVer =
        typeof ref["version_id"] === "string" ? ref["version_id"] : "";
      const gBlk = typeof ref["block_id"] === "string" ? ref["block_id"] : "";
      const versions = corpus.get(gDoc);
      if (!versions) fail(i + 1, `gold 引用未知文档: ${gDoc}`);
      const blocks = versions.get(gVer);
      if (!blocks) fail(i + 1, `gold 引用未知版本: ${gVer}`);
      if (!blocks.has(gBlk)) {
        fail(i + 1, `gold 引用未知块: ${gBlk}`);
      }
    }
    if (
      answerability === "answerable" &&
      gold.length === 0 &&
      !obj["scenario"]
    ) {
      fail(i + 1, "answerable 用例必须有 gold_evidence");
    }
    const tags = obj["tags"];
    if (!Array.isArray(tags) || tags.length === 0) fail(i + 1, "缺 tags");
    const scenarioRaw = obj["scenario"];
    let scenario: Scenario | null = null;
    if (scenarioRaw !== null && scenarioRaw !== undefined) {
      const s = scenarioRaw as Record<string, string>;
      if (s["kind"] !== "acl_tighten" && s["kind"] !== "delete") {
        fail(i + 1, `非法 scenario.kind: ${String(s["kind"])}`);
      }
      scenario = { kind: s["kind"] };
    }
    const ea = obj["expected_answer"] as Record<string, string[]>;
    if (!ea || !Array.isArray(ea["facts"]) || !Array.isArray(ea["must_not"])) {
      fail(i + 1, "expected_answer 缺 facts/must_not");
    }
    cases.push({
      case_id: caseId,
      snapshot: obj["snapshot"] as string,
      question: str("question"),
      principal_fixture: str("principal_fixture"),
      as_of: (asOf as string | null) ?? null,
      answerability,
      gold_evidence: gold as EvalCase["gold_evidence"],
      expected_answer: { facts: ea["facts"], must_not: ea["must_not"] },
      expect_mode: expectMode,
      leak_markers: (obj["leak_markers"] as string[]) ?? [],
      tags: tags as string[],
      risk,
      scenario,
    });
  });

  if (cases.length < MIN_TOTAL_CASES) {
    throw new Error(
      `种子用例不足：${cases.length} < ${MIN_TOTAL_CASES}（ADR-0004）`,
    );
  }
  // 切片覆盖检查
  for (const [slice, min] of Object.entries(SLICE_MINIMUMS)) {
    const n = cases.filter((c) => c.tags.includes(slice)).length;
    if (n < min) {
      throw new Error(`切片 ${slice} 用例不足：${n} < ${min}`);
    }
  }
  return cases;
}

export function seedCasesSha256(): string {
  return createHash("sha256")
    .update(readFileSync(SEED_CASES_PATH))
    .digest("hex");
}
