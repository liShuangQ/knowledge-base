/**
 * 协议中立的消息与调用类型（设计 §10.2/§10.4）。
 * 内部只流转这一套结构；Chat Completions / Responses 的差异被适配层吸收，
 * runtime（AgentLoop）不感知具体协议。
 */

/** Chat Completions 协议消息（transcript 的物理形态） */
export interface ProtocolTextPart {
  type: "text";
  text: string;
}

export interface ProtocolToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ProtocolMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ProtocolToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

/** 模型一次响应的协议中立投影 */
export interface ModelCallResponse {
  /** 文本正文（终局答案或伴随工具调用的说明；可能为 null） */
  content: string | null;
  toolCalls: ProtocolToolCall[];
  finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "other";
  /** provider 返回的用量；缺省 null（由 Budget 保守估算，不得按零处理） */
  usage: { inputTokens: number; outputTokens: number } | null;
}

export interface ModelCallRequest {
  transcript: readonly ProtocolMessage[];
  /** 可用工具声明（JSON Schema 形态，由 ToolRegistry 生成） */
  tools: ToolDeclaration[];
  maxOutputTokens: number;
  signal?: AbortSignal;
}

/** 暴露给模型的工具声明（OpenAI function calling 形态） */
export interface ToolDeclaration {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}
