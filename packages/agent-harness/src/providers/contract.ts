/**
 * Provider 能力契约（设计 §10.3）：能力「可声明 + 启动/CI 契约测试确认」。
 * - assertProfileContract：profile 结构与能力声明完整性校验（启动即跑）；
 * - chatCompletionsWireContract / responsesWireContract：用注入的假 transport
 *   验证适配层的线上协议映射（tool_call_id 线程、finish_reason、usage、
 *   非法响应 fail closed）。这两条也直接服务 harness 单元测试。
 */
import type { ProviderProfile } from "../model/providerProfile.js";
import { validateProfile } from "../model/providerProfile.js";
import type { ModelGateway } from "../model/modelGateway.js";
import type { ModelCallRequest, ProtocolMessage } from "../model/types.js";
import {
  fromChatCompletion,
  toChatMessages,
} from "../model/chatCompletionsAdapter.js";
import { toResponsesInput } from "../model/responsesAdapter.js";

export interface ContractCheck {
  capability: string;
  ok: boolean;
  detail?: string;
}

/** profile 声明契约：六个能力必须显式声明（true/false 均合法，缺省非法） */
export function assertProfileContract(
  profile: ProviderProfile,
): ContractCheck[] {
  validateProfile(profile);
  const caps = profile.capabilities;
  const checks: ContractCheck[] = [];
  for (const key of [
    "streaming",
    "toolCalling",
    "parallelToolCalls",
    "jsonSchema",
    "vision",
    "usage",
  ] as const) {
    checks.push({
      capability: `declared:${key}`,
      ok: typeof caps[key] === "boolean",
      detail: `capabilities.${key}=${String(caps[key])}`,
    });
  }
  checks.push({
    capability: "declared:limits",
    ok: profile.limits.timeoutMs > 0 && profile.limits.maxOutputTokens > 0,
  });
  if (checks.some((c) => !c.ok)) {
    throw new Error(
      `ProviderProfile 契约失败: ${checks
        .filter((c) => !c.ok)
        .map((c) => c.capability)
        .join(", ")}`,
    );
  }
  return checks;
}

/** 构造一段含 tool_calls 往返的 transcript（协议映射断言的输入） */
export function sampleToolTranscript(): ProtocolMessage[] {
  return [
    { role: "system", content: "sys" },
    { role: "user", content: "问" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "search_raw", arguments: '{"query":"x"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
  ];
}

/** Chat Completions 线上契约：transcript → 请求消息 → 响应 → 中立投影 */
export function chatCompletionsWireContract(completion: {
  choices: {
    message: {
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    };
    finish_reason: string;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
}): {
  requestMessages: ReturnType<typeof toChatMessages>;
  checks: ContractCheck[];
} {
  const requestMessages = toChatMessages(sampleToolTranscript());
  const checks: ContractCheck[] = [];
  checks.push({
    capability: "chat_completions:tool_call_threading",
    ok:
      requestMessages[2]!.role === "assistant" &&
      Array.isArray(
        (requestMessages[2] as { tool_calls?: unknown }).tool_calls,
      ) &&
      requestMessages[3]!.role === "tool" &&
      (requestMessages[3] as { tool_call_id?: string }).tool_call_id ===
        "call_1",
  });
  const projected = fromChatCompletion(completion as never);
  const expectedCalls = completion.choices[0]?.message.tool_calls;
  checks.push({
    capability: "chat_completions:function_calling",
    ok:
      projected.toolCalls.length === expectedCalls?.length &&
      projected.toolCalls[0]?.function.name ===
        expectedCalls?.[0]?.function.name,
  });
  checks.push({
    capability: "chat_completions:finish_reason",
    ok:
      projected.finishReason === "tool_calls" ||
      projected.finishReason === "stop",
  });
  checks.push({
    capability: "chat_completions:usage",
    ok: projected.usage !== null,
  });
  return { requestMessages, checks };
}

/** Responses 线上契约：transcript → input items 的 call_id 对齐 */
export function responsesWireContract(): ContractCheck[] {
  const items = toResponsesInput(sampleToolTranscript()) as unknown as Record<
    string,
    unknown
  >[];
  const callItem = items.find((i) => i["type"] === "function_call");
  const outItem = items.find((i) => i["type"] === "function_call_output");
  return [
    {
      capability: "responses:adapter_mapping",
      ok:
        Boolean(callItem) &&
        Boolean(outItem) &&
        callItem!["call_id"] === outItem!["call_id"],
    },
  ];
}

/** 网关冒烟契约（真实 transport）：一次 complete 不抛协议错误 */
export async function gatewaySmokeContract(
  gateway: ModelGateway,
  req: ModelCallRequest,
): Promise<ContractCheck> {
  try {
    const resp = await gateway.complete(req);
    return {
      capability: "gateway:roundtrip",
      ok: true,
      detail: `finish=${resp.finishReason}`,
    };
  } catch (err) {
    return {
      capability: "gateway:roundtrip",
      ok: false,
      detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
    };
  }
}
