/**
 * ResponsesAdapter（设计 §10.2，可选）：OpenAI Responses API 适配层。
 * runtime 只面对协议中立 ModelCallRequest/Response；本适配器把
 * Chat 风格 transcript 转换为 Responses 的 input items（function_call /
 * function_call_output），并把输出投影回中立结构。
 * 不让 runtime 感知两套响应结构；接口路径相似 ≠ 完全兼容（§10.2），
 * 转换必须显式：assistant.tool_calls → function_call 项、tool 结果 →
 * function_call_output 项（call_id 对齐）。
 */
import OpenAI from "openai";
import type { ClientOptions } from "openai";
import type {
  ModelCallRequest,
  ModelCallResponse,
  ProtocolMessage,
} from "./types.js";
import {
  ModelTransportError,
  withRetries,
  type ModelGateway,
} from "./modelGateway.js";
import type { ProviderProfile } from "./providerProfile.js";
import { validateProfile } from "./providerProfile.js";
import { wrapTransportError } from "./chatCompletionsAdapter.js";

export interface ResponsesAdapterOptions {
  apiKey: string;
  baseURL?: string;
  profile: ProviderProfile;
  fetch?: ClientOptions["fetch"];
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

type ResponsesInputItem = OpenAI.Responses.ResponseInputItem;
type ResponsesOutputItem = OpenAI.Responses.ResponseOutputItem;

/** Chat 风格 transcript → Responses input items（显式逐角色转换） */
export function toResponsesInput(
  transcript: readonly ProtocolMessage[],
): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  for (const m of transcript) {
    switch (m.role) {
      case "system":
      case "user":
        items.push({ role: m.role, content: m.content });
        break;
      case "assistant":
        if (m.tool_calls && m.tool_calls.length > 0) {
          for (const c of m.tool_calls) {
            items.push({
              type: "function_call",
              call_id: c.id,
              name: c.function.name,
              arguments: c.function.arguments,
            });
          }
        } else if (m.content) {
          items.push({ role: "assistant", content: m.content });
        }
        break;
      case "tool":
        items.push({
          type: "function_call_output",
          call_id: m.tool_call_id,
          output: m.content,
        });
        break;
    }
  }
  return items;
}

/** Responses 输出 → 协议中立投影 */
export function fromResponsesOutput(
  output: ResponsesOutputItem[],
  usage: { inputTokens: number; outputTokens: number } | null,
): ModelCallResponse {
  let content: string | null = null;
  const toolCalls: ModelCallResponse["toolCalls"] = [];
  for (const item of output) {
    if (item.type === "message") {
      const text = item.content
        .filter(
          (p): p is Extract<typeof p, { type: "output_text" }> =>
            p.type === "output_text",
        )
        .map((p) => p.text)
        .join("");
      if (text) content = (content ?? "") + text;
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments },
      });
    }
  }
  return {
    content,
    toolCalls,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    usage,
  };
}

export class ResponsesAdapter implements ModelGateway {
  readonly profile: ProviderProfile;
  private readonly client: OpenAI;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: ResponsesAdapterOptions) {
    validateProfile(opts.profile);
    if (opts.profile.api !== "responses") {
      throw new ModelTransportError(
        "ResponsesAdapter 只接受 api=responses 的 profile",
        false,
      );
    }
    if (!opts.apiKey) {
      throw new ModelTransportError("缺少 apiKey（fail closed）", false);
    }
    this.profile = opts.profile;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.client = new OpenAI({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      timeout: opts.profile.limits.timeoutMs,
      maxRetries: 0,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async complete(req: ModelCallRequest): Promise<ModelCallResponse> {
    const tools = req.tools.map((t) => ({
      type: "function" as const,
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
      strict: false,
    }));
    try {
      return await withRetries(
        async () => {
          try {
            const resp = await this.client.responses.create(
              {
                model: this.profile.model,
                input: toResponsesInput(req.transcript),
                ...(tools.length > 0
                  ? { tools, tool_choice: "auto" as const }
                  : {}),
                max_output_tokens: Math.min(
                  req.maxOutputTokens,
                  this.profile.limits.maxOutputTokens,
                ),
              },
              { signal: req.signal },
            );
            return fromResponsesOutput(
              resp.output,
              resp.usage
                ? {
                    inputTokens: resp.usage.input_tokens ?? 0,
                    outputTokens: resp.usage.output_tokens ?? 0,
                  }
                : null,
            );
          } catch (err) {
            throw wrapTransportError(err);
          }
        },
        { maxAttempts: this.maxAttempts },
        this.sleep,
      );
    } catch (err) {
      throw wrapTransportError(err);
    }
  }
}
