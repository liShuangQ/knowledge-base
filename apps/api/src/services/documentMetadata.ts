/**
 * 文档标签与自定义元数据（产品化 P0-3 的「最小集」）。
 *
 * 标签：一篇文档最多 MAX_TAGS 个，每个 TAG_MAX 个字符，去重后保存；用于列表筛选与人工归类。
 * 自定义元数据：一篇文档最多 MAX_META 对「键 → 字符串值」；键是稳定的英文标识（如 cost_center），
 * 值一律按字符串保存，不做类型推断。两者都只是描述性信息，不参与授权裁决。
 *
 * 上限与键名规则是实施时取定的口径，路线图只写了「最小集」，没有定义到这个粒度。
 */
export class MetadataValidationError extends Error {}

export const MAX_TAGS = 20;
export const TAG_MAX = 32;
export const MAX_META = 20;
export const META_KEY_MAX = 64;
export const META_VALUE_MAX = 256;
const META_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// 控制字符：标签与值里不允许（它们会进日志、审计与界面）
function hasControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 校验并规范化标签集合：去首尾空白、去重、保序 */
export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new MetadataValidationError("tags 必须是字符串数组");
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new MetadataValidationError("标签必须是字符串");
    }
    const tag = item.trim();
    if (tag.length === 0 || tag.length > TAG_MAX) {
      throw new MetadataValidationError(`标签长度须为 1–${TAG_MAX} 个字符`);
    }
    if (hasControl(tag)) {
      throw new MetadataValidationError("标签不能包含控制字符");
    }
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > MAX_TAGS) {
    throw new MetadataValidationError(`一篇文档最多 ${MAX_TAGS} 个标签`);
  }
  return out;
}

/** 校验元数据补丁：键 → 字符串值；值为 null 表示删除这个键 */
export function normalizeMetaPatch(
  raw: unknown,
): Record<string, string | null> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MetadataValidationError("meta 必须是对象");
  }
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!META_KEY.test(key) || key.length > META_KEY_MAX) {
      // 不回显键名：它可能是不该被接受的内容
      throw new MetadataValidationError(
        "元数据的键只能是字母、数字、下划线、点和连字符，且以字母或数字开头",
      );
    }
    if (value === null) {
      out[key] = null;
      continue;
    }
    if (typeof value !== "string") {
      throw new MetadataValidationError(
        "元数据的值必须是字符串（或 null 表示删除）",
      );
    }
    if (value.length > META_VALUE_MAX) {
      throw new MetadataValidationError(
        `元数据的值最多 ${META_VALUE_MAX} 个字符`,
      );
    }
    if (hasControl(value)) {
      throw new MetadataValidationError("元数据的值不能包含控制字符");
    }
    out[key] = value;
  }
  if (Object.keys(out).length > MAX_META) {
    throw new MetadataValidationError(`一次最多设置 ${MAX_META} 对元数据`);
  }
  return out;
}

/** 把补丁并进现有元数据（纯函数）；合并后超出上限由调用处按数据库里的结果判断 */
export function applyMetaPatch(
  current: Record<string, string>,
  patch: Record<string, string | null>,
): Record<string, string> {
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  if (Object.keys(next).length > MAX_META) {
    throw new MetadataValidationError(`一篇文档最多 ${MAX_META} 对元数据`);
  }
  return next;
}
