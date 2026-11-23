/**
 * ToolDefinition 与 Zod → JSON Schema 转换（设计 §10.1/§10.5）。
 * - 工具参数一律 Zod **严格对象**校验：未知字段（含模型注入的 principal_id /
 *   tenant_id / user_id 等身份字段）直接拒绝——「模型不能指定 principal」
 *   由 schema 结构保证，不靠 prompt 约束；
 * - readOnly: true 是类型层硬约束：本 harness 无法注册非只读工具
 *   （禁止默认提供 shell/任意 HTTP/任意 SQL/任意代码执行，设计 §9.5）；
 * - zodToJsonSchema 覆盖本仓库工具用到的 schema 子集，输出带
 *   additionalProperties:false + required，符合 OpenAI function calling 规范。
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

export interface ToolDefinition<S extends z.ZodTypeAny = z.ZodTypeAny> {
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
// Zod → JSON Schema（本仓库子集：object/string/number/boolean/array/enum/
// literal/optional/nullable/default/union；unknown 其余类型 fail closed）
// ---------------------------------------------------------------------------

type JsonSchema = Record<string, unknown>;

export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  return stripUndefined(convert(schema));
}

function stripUndefined(s: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  for (const [k, v] of Object.entries(s)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = stripUndefined(v as JsonSchema);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function convert(schema: z.ZodTypeAny): JsonSchema {
  if (schema instanceof z.ZodString) {
    const checks = schema._def.checks as { kind: string; value?: unknown }[];
    const out: JsonSchema = { type: "string" };
    for (const c of checks) {
      if (c.kind === "min") out["minLength"] = c.value;
      if (c.kind === "max") out["maxLength"] = c.value;
      if (c.kind === "regex") {
        const regex = (c as unknown as { regex: RegExp }).regex;
        out["pattern"] = regex.source;
      }
    }
    return out;
  }
  if (schema instanceof z.ZodNumber) {
    const out: JsonSchema = { type: "number" };
    for (const c of schema._def.checks as { kind: string; value?: unknown }[]) {
      if (c.kind === "min") out["minimum"] = c.value;
      if (c.kind === "max") out["maximum"] = c.value;
      if (c.kind === "int") out["type"] = "integer";
    }
    return out;
  }
  if (schema instanceof z.ZodBoolean) return { type: "boolean" };
  if (schema instanceof z.ZodEnum) {
    return { type: "string", enum: schema._def.values };
  }
  if (schema instanceof z.ZodLiteral) {
    return typeof schema._def.value === "number"
      ? { type: "number", enum: [schema._def.value] }
      : { type: "string", enum: [schema._def.value] };
  }
  if (schema instanceof z.ZodArray) {
    return { type: "array", items: convert(schema._def.type) };
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema._def.shape() as Record<string, z.ZodTypeAny>;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [key, sub] of Object.entries(shape)) {
      const { base, isOptional } = unwrapOptional(sub);
      properties[key] = convert(base);
      if (!isOptional) required.push(key);
    }
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      // 严格对象：模型注入的任何未知字段都会被服务端拒绝
      additionalProperties: false,
    };
  }
  if (schema instanceof z.ZodUnion) {
    return {
      anyOf: (schema._def.options as z.ZodTypeAny[]).map(convert),
    };
  }
  if (schema instanceof z.ZodRecord) {
    // H2 修复（存量潜伏 bug）：query_business_api 的 params 是 z.record——
    // 此前未支持，一旦配置 AGENT_BUSINESS_API 注册该工具即在此抛错（Agent 500）；
    // 映射为 JSON Schema 的字符串键→值模式 map
    return {
      type: "object",
      additionalProperties: convert(schema._def.valueType),
    };
  }
  if (schema instanceof z.ZodDefault) {
    return convert(schema._def.innerType);
  }
  throw new Error(
    `zodToJsonSchema: 不支持的 schema 类型 ${schema.constructor.name}（fail closed）`,
  );
}

function unwrapOptional(schema: z.ZodTypeAny): {
  base: z.ZodTypeAny;
  isOptional: boolean;
} {
  if (schema instanceof z.ZodOptional) {
    return { base: schema._def.innerType, isOptional: true };
  }
  if (schema instanceof z.ZodNullable) {
    // nullable 的基类型仍可选；JSON Schema 用 anyOf null 表达
    return { base: schema._def.innerType, isOptional: true };
  }
  if (schema.isOptional()) {
    return { base: schema, isOptional: true };
  }
  return { base: schema, isOptional: false };
}

/** 构造严格对象 schema 的便捷函数（所有工具统一 additionalProperties:false） */
export function strictObject<T extends z.ZodRawShape>(
  shape: T,
): z.ZodObject<T, "strict"> {
  return z.object(shape).strict();
}
