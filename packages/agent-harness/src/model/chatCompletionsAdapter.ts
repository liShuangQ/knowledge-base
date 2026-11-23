/**
 * ChatCompletionsAdapter（设计 §10.2）：通用基线协议适配。
 * - 使用官方 `openai` npm 包（new OpenAI({ apiKey, baseURL })），
 *   官方客户端 maxRetries=0——重试策略由 harness 统一管理（§10.5）；
 * - 测试通过注入自定义 fetch 伪造 transport（契约测试覆盖：
 *   tool_call_id 映射、finish_reason、usage、非法响应 fail closed）；
 * - 流式为可选能力：Agent 终局验证前不转发模型正文（§10.5），
 *   本适配器基线为非流式（capabilities.streaming 仅作声明）。
 */
import OpenAI, { APIError } from "openai";
import type { ClientOptions } from "openai";
import type {
  ModelCallRequest,
  ModelCallResponse,
  ProtocolMessage,
  ProtocolToolCall,
} from "./types.js";
import {
  ModelTransportError,
  withRetries,
  type ModelGateway,
} from "./modelGateway.js";
import type { ProviderProfile } from "./providerProfile.js";
import { validateProfile } from "./providerProfile.js";

export interface ChatCompletionsAdapterOptions {
  apiKey: string;
  baseURL?: string;
  profile: ProviderProfile;
  /** 传输层注入（契约测试用）；缺省用全局 fetch */
  fetch?: ClientOptions["fetch"];
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

type ChatMessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatTool = OpenAI.Chat.Completions.ChatCompletionTool;

/** 内部协议消息 → Chat Completions 请求消息（一对一映射，无信息丢失） */
export function toChatMessages(
  transcript: readonly ProtocolMessage[],
): ChatMessageParam[] {
  return transcript.map((m): ChatMessageParam => {
    switch (m.role) {
      case "system":
        return { role: "system", content: m.content };
      case "user":
        return { role: "user", content: m.content };
      case "assistant":
        return {
          role: "assistant",
          content: m.content,
          ...(m.tool_calls && m.tool_calls.length > 0
            ? {
                tool_calls: m.tool_calls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: {
                    name: c.function.name,
                    arguments: c.function.arguments,
                  },
                })),
              }
            : {}),
        };
      case "tool":
        return {
          role: "tool",
          tool_call_id: m.tool_call_id,
          content: m.content,
        };
    }
  });
}

/** Chat Completions 响应 → 协议中立投影（非法结构 fail closed） */
export function fromChatCompletion(
  completion: OpenAI.Chat.Completions.ChatCompletion,
): ModelCallResponse {
  const choice = completion.choices?.[0];
  if (!choice) {
    throw new ModelTransportError(
      "chat.completions 响应缺少 choices[0]",
      false,
    );
  }
  const msg = choice.message as
    | {
        content?: string | null;
        tool_calls?: {
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        }[];
      }
    | undefined;
  const rawCalls = msg?.tool_calls ?? [];
  const toolCalls: ProtocolToolCall[] = [];
  for (const c of rawCalls) {
    const id = typeof c.id === "string" ? c.id : "";
    const name =
      c.function && typeof c.function.name === "string" ? c.function.name : "";
    const args =
      c.function && typeof c.function.arguments === "string"
        ? c.function.arguments
        : "";
    if (id && name)
      toolCalls.push({
        id,
        type: "function",
        function: { name, arguments: args },
      });
  }
  const finish = choice.finish_reason;
  return {
    content: msg?.content ?? null,
    toolCalls,
    finishReason:
      finish === "stop" ||
      finish === "tool_calls" ||
      finish === "length" ||
      finish === "content_filter"
        ? finish
        : "other",
    usage: completion.usage
      ? {
          inputTokens: completion.usage.prompt_tokens ?? 0,
          outputTokens: completion.usage.completion_tokens ?? 0,
        }
      : null,
  };
}

export class ChatCompletionsAdapter implements ModelGateway {
  readonly profile: ProviderProfile;
  private readonly client: OpenAI;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: ChatCompletionsAdapterOptions) {
    validateProfile(opts.profile);
    if (opts.profile.api !== "chat_completions") {
      throw new ModelTransportError(
        "ChatCompletionsAdapter 只接受 api=chat_completions 的 profile",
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
      maxRetries: 0, // 重试由 harness 管理（统一退避/抖动/可重试判定）
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  async complete(req: ModelCallRequest): Promise<ModelCallResponse> {
    const tools: ChatTool[] = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      },
    }));
    try {
      return await withRetries(
        async () => {
          try {
            const completion = await this.client.chat.completions.create(
              {
                model: this.profile.model,
                messages: toChatMessages(req.transcript),
                ...(tools.length > 0
                  ? { tools, tool_choice: "auto" as const }
                  : {}),
                max_tokens: Math.min(
                  req.maxOutputTokens,
                  this.profile.limits.maxOutputTokens,
                ),
                temperature: 0,
              },
              { signal: req.signal },
            );
            return fromChatCompletion(completion);
          } catch (err) {
            // 先分类再交给重试器：ModelTransportError.retryable 决定是否重试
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

/** openai 包错误 → ModelTransportError（429/5xx/网络可重试；其余 fail closed） */
export function wrapTransportError(err: unknown): ModelTransportError {
  if (err instanceof ModelTransportError) return err;
  if (err instanceof APIError) {
    const status = err.status ?? -1;
    const retryable = status === 408 || status === 429 || status >= 500;
    // H2 脱敏：APIError.message 含 provider 响应体片段（可能回显 prompt），
    // 只记状态码与错误类名——此消息会进 job last_error 与日志
    return new ModelTransportError(
      `模型端点错误 HTTP ${status}（${err.constructor.name}；响应体不记录）`,
      retryable,
      status,
    );
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new ModelTransportError("模型调用超时或被取消", true);
  }
  return new ModelTransportError(
    `模型端点不可达: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
    true,
  );
}
