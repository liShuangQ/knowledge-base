/**
 * 引用支持度确定性校验（设计 §7.5 发布前检查第 3 条）。
 * 数值、编号、日期在 claim 文本中出现时，必须能在其引用的证据正文中找到
 * （全角/半角与千分位归一后比较）。LLM 可辅助判断，但本模块的比对必须由代码执行。
 * - 校验失败不抛错：返回 violations，由调用方决定删 claim / 降级 / 拒答
 * - 纯函数（无 IO），便于完整测试
 */

/** 归一：全角→半角、去千分位逗号、统一小写 */
function normalizeText(text: string): string {
  return text
    .replace(/[\uff01-\uff5e]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/,/g, "")
    .toLowerCase();
}

/** 提取 claim 中的数值（含小数/百分比/货币前缀归一后的数字串） */
function extractNumbers(text: string): string[] {
  const norm = normalizeText(text);
  const out = new Set<string>();
  for (const m of norm.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(trimZeros(m[0]));
  }
  return [...out];
}

function trimZeros(n: string): string {
  const [int, frac] = n.split(".");
  const t = int!.replace(/^0+(?=\d)/, "");
  return frac ? `${t}.${frac.replace(/0+$/, "")}` : t;
}

/** 提取 claim 中的编号/型号（必须含字母的字母-数字混合；纯数字由数值规则覆盖） */
function extractClaimCodes(text: string): string[] {
  const out = new Set<string>();
  for (const m of normalizeText(text).matchAll(
    /[a-z0-9][a-z0-9-]*\d[a-z0-9-]*/g,
  )) {
    const tok = m[0].replace(/^-+|-+$/g, "");
    // 纯数字不是编号（避免与数值规则重复计 violations）
    if (!/[a-z]/.test(tok)) continue;
    if (tok.length >= 3 && tok.length <= 64) out.add(tok.toUpperCase());
  }
  return [...out];
}

export interface SupportViolation {
  kind: "number" | "code";
  /** claim 中出现但证据未覆盖的 token */
  token: string;
}

/**
 * 校验单条 claim 是否被其引用的证据文本联合支持。
 * 返回 violations（空数组 = 通过）。
 */
export function verifyClaimSupport(
  claimText: string,
  evidenceTexts: string[],
): SupportViolation[] {
  const evidence = normalizeText(evidenceTexts.join("\n"));
  const violations: SupportViolation[] = [];
  for (const n of extractNumbers(claimText)) {
    if (!evidence.includes(n)) violations.push({ kind: "number", token: n });
  }
  for (const code of extractClaimCodes(claimText)) {
    if (!evidence.includes(code.toLowerCase())) {
      violations.push({ kind: "code", token: code });
    }
  }
  return violations;
}
