/**
 * 工具授权中间件（设计 §10.4 顺序：schema → PDP → 参数校验 → 执行）。
 * 这里实现「授权管道」单入口 executeToolCall：
 * 1. illegal_json —— 参数不是合法 JSON（模型幻觉输出时常见）；
 * 2. principal_injection —— 原始参数 JSON 含身份字段（纵深防御，先于 schema）；
 * 3. unknown_tool —— 未注册 / 对该主体不可见（等价不存在，不泄露工具面）；
 * 4. schema_rejected —— Zod 严格校验失败（类型/未知字段/越界）；
 * 5. policy_denied —— ToolPolicy（PDP/工具策略）拒绝；
 * 6. 执行（受 signal/deadline 约束）→ 结构化结果 + 证据回填。
 * 拒绝一律返回 ok:false 的**结构化结果**并回写 transcript（模型可见、可改写），
 * 绝不静默吞掉，也不把拒绝细节（策略/ACL 内部信息）暴露给模型。
 */
import type { z } from "zod";
import type { ProtocolToolCall } from "../model/types.js";
import {
  FORBIDDEN_ARG_KEYS,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "./tool.js";
import type { ToolRegistry } from "./registry.js";

/** 工具策略（PDP 钩子）：确定性决策，输入（主体, 工具, 已校验参数） */
export interface ToolPolicy {
  authorize(
    principal: ToolExecutionContext["principal"],
    tool: ToolDefinition,
    args: Record<string, unknown>,
  ): Promise<{ allow: true } | { allow: false; reason: string }>;
}

/** 全放行策略（仅测试/内部确定性工具用；生产应注入真实 PDP 策略） */
export const allowAllPolicy: ToolPolicy = {
  authorize: async () => ({ allow: true }),
};

export interface ExecuteToolCallDeps {
  registry: ToolRegistry;
  policy: ToolPolicy;
}

export interface DeniedOutcome {
  ok: false;
  error: string;
  message: string;
}

export async function executeToolCall(
  deps: ExecuteToolCallDeps,
  call: ProtocolToolCall,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  // 1. 参数必须是合法 JSON
  let rawArgs: unknown;
  try {
    rawArgs = JSON.parse(call.function.arguments || "{}");
  } catch {
    return deny("illegal_json", "工具参数不是合法 JSON，请修正后重试。");
  }
  if (
    rawArgs === null ||
    typeof rawArgs !== "object" ||
    Array.isArray(rawArgs)
  ) {
    return deny("illegal_json", "工具参数必须是 JSON 对象。");
  }
  const argsObj = rawArgs as Record<string, unknown>;

  // 2. 身份字段注入 → 直接拒绝（模型不能指定 principal，设计 §9.5）
  const forbidden = Object.keys(argsObj).filter((k) =>
    (FORBIDDEN_ARG_KEYS as readonly string[]).includes(k.toLowerCase()),
  );
  if (forbidden.length > 0) {
    return deny(
      "principal_injection",
      "工具参数不允许包含身份/凭证字段；调用主体由运行时决定。",
    );
  }

  // 3. 工具必须存在且对该主体可见
  const tool = await deps.registry.getAllowed(
    call.function.name,
    ctx.principal,
  );
  if (!tool) {
    return deny("unknown_tool", `工具不存在或不可用: ${call.function.name}`);
  }

  // 4. Zod 严格校验（未知字段/类型/边界）
  const parsed = tool.inputSchema.safeParse(argsObj);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return deny(
      "schema_rejected",
      `参数校验失败: ${issue?.code ?? "invalid"} at ${issue?.path.join(".") ?? ""}`,
    );
  }

  // 5. 策略授权（PDP）：确定性决策
  const authz = await deps.policy.authorize(ctx.principal, tool, argsObj);
  if (!authz.allow) {
    return deny("policy_denied", "当前主体无权执行该工具调用（策略拒绝）。");
  }

  // 6. 执行（执行器内部尊重 signal/deadline；异常转结构化失败）
  try {
    const out = await tool.execute(parsed.data as never, ctx);
    if (out.ok === false) return out;
    return { ok: true, result: out.result, evidence: out.evidence };
  } catch (err) {
    return {
      ok: false,
      error: "tool_failed",
      message:
        err instanceof Error ? err.message.slice(0, 160) : "工具执行失败",
    };
  }
}

function deny(error: string, message: string): DeniedOutcome {
  return { ok: false, error, message };
}

/** 类型辅助：严格对象 schema 的窄化（注册工具时用） */
export type StrictSchema = z.ZodObject<z.ZodRawShape, z.core.$strict>;
