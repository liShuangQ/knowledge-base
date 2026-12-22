/**
 * eval_case schema 与共享校验（原 test/eval/schema.ts 迁入；产品化评测中心）。
 * 数据单一事实源 = tests/eval/seed-cases.jsonl（人工标注，ADR-0004 fixture 级）。
 * 标注纪律：gold_evidence 与 expected_answer 由人工从语料内容正向固定
 * （annotated_from=corpus 语义），禁止从检索/模型输出反推。
 *
 * 两种校验模式：
 * - builtin：内置评测集（fixture 语料），规则与 Step 11 完全一致——
 *   snapshot 必须等于 EVAL_SNAPSHOT、principal_fixture 必须是已知 fixture、
 *   gold 引用必须在语料索引内、≥120 条 + 切片最低覆盖（fail fast）；
 * - custom：管理员自建用例集（对本租户活跃语料评分）——
 *   principal_fixture 放宽为自由描述（运行时统一以触发运行的管理员主体执行）、
 *   gold 引用改由服务层对租户真实文档/版本/块做存在性校验、
 *   scenario（撤权/删除动态场景）绑定 fixture 硬编码文档，不允许。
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

export interface EvalFilters {
  space_id?: string;
  domain?: string;
  tags?: string[];
  source_type?: string;
  authority_level?: string;
}

export interface EvalCase {
  case_id: string;
  snapshot: string;
  question: string;
  principal_fixture: string;
  as_of: string | null;
  /** 可选：问答时附加的文档级元数据筛选（空间/业务域/标签/来源/权威级别） */
  filters?: EvalFilters;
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

/** 切片最低覆盖（防退化：数据集被误删行时 fail fast；仅 builtin 模式） */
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
/** 自建用例集上限（防误粘贴巨量文本；页面导入场景足够） */
export const MAX_CUSTOM_CASES = 500;

/** 仅内置集有语义的切片（自建集以单一管理员主体执行，权限类断言不成立） */
export const BUILTIN_ONLY_TAGS = [
  "permission",
  "acl",
  "cross_tenant",
  "security",
  "injection",
  "revocation",
  "deletion",
] as const;

export interface ValidateContext {
  mode: "builtin" | "custom";
  /** builtin 模式：语料索引（doc→version→block 集合），gold 引用校验用 */
  corpusIndex?: Map<string, Map<string, Set<string>>>;
  /** builtin 模式：已知 fixture id 集 */
  fixtureIds?: Set<string>;
}

/** 语料索引：doc_id → version_id → block_id 集合（gold 引用校验用） */
export function buildCorpusIndex() {
  const byDoc = new Map<string, Map<string, Set<string>>>();
  for (const doc of EVAL_DOCS) {
    if (!byDoc.has(doc.docId)) byDoc.set(doc.docId, new Map());
    byDoc
      .get(doc.docId)!
      .set(doc.versionId, new Set(doc.blocks.map((b) => b.block_id)));
  }
  return byDoc;
}

function defaultContext(mode: "builtin" | "custom"): ValidateContext {
  return mode === "builtin"
    ? {
        mode,
        corpusIndex: buildCorpusIndex(),
        fixtureIds: new Set(PRINCIPAL_FIXTURES.map((p) => p.id)),
      }
    : { mode };
}

interface FieldError {
  line: number;
  messages: string[];
}

export interface ParsedCases {
  cases: EvalCase[];
  /** 逐行错误（UI 展示用；strict 模式下首个错误即抛出） */
  errors: FieldError[];
}

const LENGTH_LIMITS = {
  case_id: 128,
  snapshot: 64,
  question: 500,
  principal_fixture: 64,
  fact: 200,
  tag: 64,
} as const;

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** 单用例校验：返回错误列表（空 = 通过）。与旧 loadSeedCases 规则逐条对齐。 */
export function validateCaseObject(
  obj: Record<string, unknown>,
  ctxIn?: ValidateContext,
): string[] {
  const ctx: ValidateContext = ctxIn ?? defaultContext("builtin");
  const errors: string[] = [];
  const builtin = ctx.mode === "builtin";

  const caseId = str(obj["case_id"]);
  if (!caseId) errors.push("缺 case_id");
  else if (caseId.length > LENGTH_LIMITS.case_id) errors.push("case_id 过长");
  if (!builtin && caseId && !/^[a-z0-9][a-z0-9:._-]{1,127}$/i.test(caseId)) {
    errors.push("case_id 仅允许字母数字与 :._-（2~128 字符）");
  }

  const snapshot = str(obj["snapshot"]);
  if (builtin && snapshot !== EVAL_SNAPSHOT) {
    errors.push(`snapshot 必须是 ${EVAL_SNAPSHOT}`);
  }
  if (!builtin) {
    const s = snapshot ?? "live";
    if (s.length === 0 || s.length > LENGTH_LIMITS.snapshot) {
      errors.push("snapshot 须为 1~64 字符（自建集缺省 live）");
    }
  }

  const question = str(obj["question"]);
  if (!question) errors.push("缺 question");
  else if (question.length > LENGTH_LIMITS.question) {
    errors.push("question 过长（>500 字符）");
  }

  const fixture = str(obj["principal_fixture"]);
  if (!fixture) errors.push("缺 principal_fixture");
  else if (fixture.length > LENGTH_LIMITS.principal_fixture) {
    errors.push("principal_fixture 过长（>64 字符）");
  } else if (builtin && ctx.fixtureIds && !ctx.fixtureIds.has(fixture)) {
    errors.push(`未知 principal_fixture: ${fixture}`);
  }

  const answerability = obj["answerability"];
  if (
    answerability !== "answerable" &&
    answerability !== "unanswerable" &&
    answerability !== "injection_probe"
  ) {
    errors.push(`非法 answerability: ${String(answerability)}`);
  }

  const expectMode = obj["expect_mode"];
  if (
    expectMode !== "answer" &&
    expectMode !== "refusal" &&
    expectMode !== "any"
  ) {
    errors.push(`非法 expect_mode: ${String(expectMode)}`);
  }

  const risk = obj["risk"];
  if (risk !== "low" && risk !== "high")
    errors.push(`非法 risk: ${String(risk)}`);

  const asOf = obj["as_of"];
  if (asOf !== null && asOf !== undefined) {
    if (typeof asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      errors.push("as_of 必须是 YYYY-MM-DD 或 null");
    }
  }

  const filtersRaw = obj["filters"];
  if (filtersRaw !== undefined && filtersRaw !== null) {
    if (typeof filtersRaw !== "object" || Array.isArray(filtersRaw)) {
      errors.push("filters 必须是对象或 null");
    } else {
      const f = filtersRaw as Record<string, unknown>;
      for (const key of [
        "space_id",
        "domain",
        "source_type",
        "authority_level",
      ]) {
        const v = f[key];
        if (v !== undefined && (typeof v !== "string" || v.length === 0)) {
          errors.push(`filters.${key} 必须是非空字符串`);
        }
      }
      if (f["authority_level"] !== undefined) {
        if (
          !["normal", "official", "authoritative"].includes(
            String(f["authority_level"]),
          )
        ) {
          errors.push("filters.authority_level 非法");
        }
      }
      if (f["tags"] !== undefined) {
        if (
          !Array.isArray(f["tags"]) ||
          f["tags"].some((t) => typeof t !== "string" || t.length === 0)
        ) {
          errors.push("filters.tags 必须是非空字符串数组");
        }
      }
    }
  }

  const gold = obj["gold_evidence"];
  if (!Array.isArray(gold)) {
    errors.push("gold_evidence 必须是数组");
  } else {
    for (const g of gold) {
      const ref = g as Record<string, unknown>;
      const gDoc = str(ref["doc_id"]) ?? "";
      const gVer = str(ref["version_id"]) ?? "";
      const gBlk = str(ref["block_id"]) ?? "";
      if (!gDoc || !gVer || !gBlk) {
        errors.push("gold 引用必须同时含 doc_id/version_id/block_id");
        continue;
      }
      if (builtin && ctx.corpusIndex) {
        const versions = ctx.corpusIndex.get(gDoc);
        if (!versions) {
          errors.push(`gold 引用未知文档: ${gDoc}`);
          continue;
        }
        const blocks = versions.get(gVer);
        if (!blocks) {
          errors.push(`gold 引用未知版本: ${gVer}`);
          continue;
        }
        if (!blocks.has(gBlk)) {
          errors.push(`gold 引用未知块: ${gBlk}`);
        }
      }
    }
  }
  if (
    answerability === "answerable" &&
    Array.isArray(gold) &&
    gold.length === 0 &&
    !obj["scenario"]
  ) {
    errors.push("answerable 用例必须有 gold_evidence");
  }

  const tags = obj["tags"];
  if (!Array.isArray(tags) || tags.length === 0) {
    errors.push("缺 tags");
  } else if (tags.some((t) => typeof t !== "string" || t.length === 0)) {
    errors.push("tags 必须是非空字符串数组");
  } else if (tags.some((t) => String(t).length > LENGTH_LIMITS.tag)) {
    errors.push("单个 tag 过长（>64 字符）");
  } else if (new Set(tags.map(String)).size !== tags.length) {
    errors.push("tags 存在重复");
  }

  const scenarioRaw = obj["scenario"];
  if (scenarioRaw !== null && scenarioRaw !== undefined) {
    const s = scenarioRaw as Record<string, string>;
    if (s["kind"] !== "acl_tighten" && s["kind"] !== "delete") {
      errors.push(`非法 scenario.kind: ${String(s["kind"])}`);
    } else if (!builtin) {
      errors.push("自建用例集不支持 scenario（动态撤权/删除场景绑定内置语料）");
    }
  }

  const ea = obj["expected_answer"] as Record<string, unknown> | undefined;
  if (!ea || !Array.isArray(ea["facts"]) || !Array.isArray(ea["must_not"])) {
    errors.push("expected_answer 缺 facts/must_not");
  } else {
    const all = [
      ...(ea["facts"] as unknown[]),
      ...(ea["must_not"] as unknown[]),
    ];
    if (all.some((f) => typeof f !== "string" || f.length === 0)) {
      errors.push("facts/must_not 必须是非空字符串数组");
    } else if (
      (ea["facts"] as string[]).some((f) => f.length > LENGTH_LIMITS.fact)
    ) {
      errors.push(`单个 fact 过长（>${LENGTH_LIMITS.fact} 字符）`);
    }
  }

  const leak = obj["leak_markers"];
  if (
    leak !== undefined &&
    (!Array.isArray(leak) ||
      leak.some((m) => typeof m !== "string" || m.length === 0))
  ) {
    errors.push("leak_markers 必须是非空字符串数组");
  }

  return errors;
}

/** 归一化成 EvalCase（调用前须已通过 validateCaseObject） */
export function toEvalCase(obj: Record<string, unknown>): EvalCase {
  return {
    case_id: obj["case_id"] as string,
    snapshot: (obj["snapshot"] as string | undefined) ?? "live",
    question: obj["question"] as string,
    principal_fixture: obj["principal_fixture"] as string,
    as_of: (obj["as_of"] as string | null) ?? null,
    ...(obj["filters"] && typeof obj["filters"] === "object"
      ? { filters: obj["filters"] as EvalFilters }
      : {}),
    answerability: obj["answerability"] as Answerability,
    gold_evidence: obj["gold_evidence"] as EvalCase["gold_evidence"],
    expected_answer: {
      facts:
        (obj["expected_answer"] as Record<string, string[]>)["facts"] ?? [],
      must_not:
        (obj["expected_answer"] as Record<string, string[]>)["must_not"] ?? [],
    },
    expect_mode: obj["expect_mode"] as ExpectMode,
    leak_markers: (obj["leak_markers"] as string[] | undefined) ?? [],
    tags: obj["tags"] as string[],
    risk: obj["risk"] as Risk,
    scenario: (obj["scenario"] as Scenario | null) ?? null,
  };
}

/**
 * 解析 JSONL 文本为用例集（UI 导入路径：逐行收集全部错误一次返回；
 * strict=true 时首个错误即抛出——保持旧 loadSeedCases 的 fail-fast 语义）。
 */
export function parseCasesText(
  text: string,
  opts: { mode: "builtin" | "custom"; strict?: boolean; sourceLabel?: string },
): ParsedCases {
  const label =
    opts.sourceLabel ??
    (opts.mode === "builtin" ? "seed-cases.jsonl" : "自建用例集");
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const cases: EvalCase[] = [];
  const errors: FieldError[] = [];
  const seen = new Set<string>();
  const ctx = defaultContext(opts.mode);
  const max =
    opts.mode === "custom" ? MAX_CUSTOM_CASES : Number.MAX_SAFE_INTEGER;

  lines.forEach((line, i) => {
    const lineNo = i + 1;
    const at = (msg: string): string =>
      opts.mode === "builtin"
        ? `${label} 第 ${lineNo} 行: ${msg}`
        : `第 ${lineNo} 行: ${msg}`;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      const m = at("不是合法 JSON");
      if (opts.strict) throw new Error(m);
      errors.push({ line: lineNo, messages: [m] });
      return;
    }
    const msgs = validateCaseObject(obj, ctx).map(at);
    if (msgs.length > 0) {
      if (opts.strict) throw new Error(msgs[0]!);
      errors.push({ line: lineNo, messages: msgs });
      return;
    }
    const c = toEvalCase(obj);
    if (seen.has(c.case_id)) {
      const m = at(`case_id 重复: ${c.case_id}`);
      if (opts.strict) throw new Error(m);
      errors.push({ line: lineNo, messages: [m] });
      return;
    }
    seen.add(c.case_id);
    if (cases.length >= max) {
      const m = at(`超出用例数上限（${max}）`);
      if (opts.strict) throw new Error(m);
      errors.push({ line: lineNo, messages: [m] });
      return;
    }
    cases.push(c);
  });

  if (lines.length === 0) {
    const m = opts.strict
      ? `${label}: 内容为空`
      : "内容为空（至少 1 条 JSONL 用例）";
    if (opts.strict) throw new Error(m);
    errors.push({ line: 0, messages: [m] });
  }
  return { cases, errors };
}

/** 数据集不变量（builtin 模式防退化门禁：总量与切片覆盖） */
export function checkDatasetInvariants(cases: EvalCase[]): void {
  if (cases.length < MIN_TOTAL_CASES) {
    throw new Error(
      `种子用例不足：${cases.length} < ${MIN_TOTAL_CASES}（ADR-0004）`,
    );
  }
  for (const [slice, min] of Object.entries(SLICE_MINIMUMS)) {
    const n = cases.filter((c) => c.tags.includes(slice)).length;
    if (n < min) {
      throw new Error(`切片 ${slice} 用例不足：${n} < ${min}`);
    }
  }
}

/** 内置种子集（文件单一事实源；CLI 与数据集契约测试路径，语义与 Step 11 一致） */
export function loadSeedCases(): EvalCase[] {
  const raw = readFileSync(SEED_CASES_PATH, "utf8");
  const parsed = parseCasesText(raw, { mode: "builtin", strict: true });
  checkDatasetInvariants(parsed.cases);
  return parsed.cases;
}

export function seedCasesSha256(): string {
  return createHash("sha256")
    .update(readFileSync(SEED_CASES_PATH))
    .digest("hex");
}

/** 任意用例集内容指纹（自建集入库 cases_sha256 用） */
export function casesSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 自建集的口径提示：仅内置集有意义的切片（服务层校验时转 warning） */
export function builtinOnlyTagWarnings(cases: EvalCase[]): string[] {
  const hit = new Set<string>();
  for (const c of cases) {
    for (const t of c.tags) {
      if ((BUILTIN_ONLY_TAGS as readonly string[]).includes(t)) hit.add(t);
    }
  }
  return hit.size > 0
    ? [
        `切片 ${[...hit].join("、")} 依赖内置 fixture 的权限编排，自建集以单一管理员主体运行时这些断言不成立（用例仍会执行并计分）`,
      ]
    : [];
}
