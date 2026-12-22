/**
 * ToolDefinition 与 Zod → JSON Schema 转换（设计 §10.1/§10.5）。
 * - 工具参数一律 Zod **严格对象**校验：未知字段（含模型注入的 principal_id /
 *   tenant_id / user_id 等身份字段）直接拒绝——「模型不能指定 principal」
 *   由 schema 结构保证，不靠 prompt 约束；
 * - readOnly: true 是类型层硬约束：本 harness 无法注册非只读工具
 *   （禁止默认提供 shell/任意 HTTP/任意 SQL/任意代码执行，设计 §9.5）；
 * - zodToJsonSchema 使用 Zod 4 内置 z.toJSONSchema（draft-07），归一化后
 *   输出 additionalProperties:false + required，符合 OpenAI function calling 规范。
 */
import { z } from "zod";

export interface ToolExecutionContext {
  /** 运行时注入的调用主体（模型无法指定/篡改） */
  principal: {
    tenant_id: string;
    principal_id: string;
    group_ids: string[];
    roles: string[];
  };
  signal?: AbortSignal;
  /** 本 run 的截止时刻（工具内部必须尊重） */
  deadline: Date;
}

/** 工具结果：ok=false 时为结构化拒绝/失败（模型可见，不抛出协议层异常） */
export interface ToolExecutionResult {
  ok: boolean;
  /** 业务负载（ok=true 时） */
  result?: unknown;
  /** 机器可读错误码（ok=false 时）：schema_rejected/policy_denied/… */
  error?: string;
  /** 简短说明（不含敏感内容；会进 transcript 给模型看） */
  message?: string;
  /** 本次执行引入账本的证据（执行器回填；EvidenceLedger 去重） */
  evidence?: {
    evidence_id: string;
    source: string;
    doc_id?: string;
    version_id?: string;
  }[];
}

/**
 * 工具授权语义声明（H2 加固：注册时强制）。
 * 此前循环级 ToolPolicy 为 allow-all、授权正确性完全依赖各工具"自觉"在
 * execute 内部逐资源过 PDP——新增工具忘记写即静默裸奔。现改为：
 * - "internal-pdp"：工具内部对每次资源访问逐条 PDP/manifest 裁决
 *   （search_raw / fetch_evidence / search_wiki 等）；
 * - "loop-policy"：授权由装配方注入的循环级 ToolPolicy 统一裁决
 *   （装配方必须提供真实策略，不得 allow-all）。
 * 声明是显式契约：循环级策略据此放行/拒绝，守卫测试据此锚定。
 */
export type ToolAuthzDeclaration = "internal-pdp" | "loop-policy";

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  /** Zod 严格 schema（.strict()）：未知字段拒绝 */
  inputSchema: S;
  /** 只读工具（类型层强制；写操作无法注册） */
  readOnly: true;
  /** 授权语义声明（注册时缺失即抛 ToolRegistrationError） */
  authz: ToolAuthzDeclaration;
  execute(
    args: z.infer<S>,
    ctx: ToolExecutionContext,
  ): Promise<
    Omit<ToolExecutionResult, "evidence"> & {
      evidence?: ToolExecutionResult["evidence"];
    }
  >;
}

/** 身份字段黑名单：出现在原始参数 JSON 中即拒绝（先于 schema 的纵深防御） */
export const FORBIDDEN_ARG_KEYS = [
  "principal",
  "principal_id",
  "tenant_id",
  "tenant",
  "user_id",
  "userid",
  "on_behalf_of",
  "act_as",
  "as_user",
  "roles",
  "groups",
  "authorization",
  "token",
  "api_key",
  "apikey",
] as const;

// ---------------------------------------------------------------------------
// Zod → JSON Schema（Zod 4 内置 toJSONSchema，draft-07）
// - 去掉 $schema/propertyNames/default，保持 OpenAI function calling 兼容；
// - const 归一为 enum（单值枚举），与旧契约输出一致；
// - unrepresentable=throw：无法表达的 schema fail closed。
// ---------------------------------------------------------------------------

type JsonSchema = Record<string, unknown>;

export function zodToJsonSchema(schema: z.ZodType): JsonSchema {
  try {
    const raw = z.toJSONSchema(schema, {
      target: "draft-7",
      unrepresentable: "throw",
    });
    return normalizeJsonSchema(raw) as JsonSchema;
  } catch (err) {
    throw new Error(
      `zodToJsonSchema: 无法转换 schema（fail closed）: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
]);
const SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const SCHEMA_SINGLE_KEYS = new Set([
  "items",
  "additionalProperties",
  "not",
  "contains",
  "if",
  "then",
  "else",
]);

function normalizeJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeJsonSchema);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "$schema" || key === "propertyNames" || key === "default") {
      continue;
    }
    if (key === "const") {
      out["enum"] = [child];
      continue;
    }
    if (
      SCHEMA_MAP_KEYS.has(key) &&
      child &&
      typeof child === "object" &&
      !Array.isArray(child)
    ) {
      const map: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(
        child as Record<string, unknown>,
      )) {
        map[name] = normalizeJsonSchema(schema);
      }
      out[key] = map;
      continue;
    }
    if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      out[key] = child.map(normalizeJsonSchema);
      continue;
    }
    if (SCHEMA_SINGLE_KEYS.has(key) && child && typeof child === "object") {
      out[key] = Array.isArray(child)
        ? child.map(normalizeJsonSchema)
        : normalizeJsonSchema(child);
      continue;
    }
    out[key] = child;
  }
  return out;
}

/** 构造严格对象 schema 的便捷函数（所有工具统一 additionalProperties:false） */
export function strictObject<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape);
}
