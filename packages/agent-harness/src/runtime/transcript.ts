/**
 * ProtocolTranscript（设计 §10.4）：OpenAI Chat Completions 协议对话历史。
 * 与 EvidenceLedger（企业证据状态）严格分离：transcript 只服务于协议正确性——
 * 下一轮请求必须包含 assistant tool_calls 消息与带匹配 tool_call_id 的 tool
 * 结果（§10.4 硬性要求）；账本只记 id/计数/摘要，不进协议。
 * 约束（fail closed）：
 * - appendToolResult 必须引用本 transcript 中已存在的 tool_call id；
 * - 同一 tool_call id 只能有一条 tool 结果（重复调用由 AgentLoop 显式拒绝）；
 * - assistant 消息的 tool_calls id 必须全 transcript 唯一。
 */
import type { ProtocolMessage, ProtocolToolCall } from "../model/types.js";

export class TranscriptProtocolError extends Error {}

export class ProtocolTranscript {
  private readonly messages: ProtocolMessage[] = [];
  private readonly toolCallIds = new Set<string>();
  private readonly answeredCallIds = new Set<string>();

  constructor(system: string, user: string) {
    this.messages.push({ role: "system", content: system });
    this.messages.push({ role: "user", content: user });
  }

  /** 模型响应 → assistant 消息（tool_calls id 唯一性校验；重复 id 拒收） */
  appendAssistant(content: string | null, toolCalls: ProtocolToolCall[]): void {
    for (const c of toolCalls) {
      if (this.toolCallIds.has(c.id)) {
        throw new TranscriptProtocolError(`tool_call id 重复: ${c.id}`);
      }
    }
    for (const c of toolCalls) this.toolCallIds.add(c.id);
    this.messages.push({
      role: "assistant",
      content,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    });
  }

  /** 工具结果 → role:"tool" 消息（call_id 必须存在且未应答过） */
  appendToolResult(callId: string, payload: unknown): void {
    if (!this.toolCallIds.has(callId)) {
      throw new TranscriptProtocolError(`tool_call_id 不存在: ${callId}`);
    }
    if (this.answeredCallIds.has(callId)) {
      throw new TranscriptProtocolError(`tool_call_id 已有结果: ${callId}`);
    }
    this.answeredCallIds.add(callId);
    this.messages.push({
      role: "tool",
      tool_call_id: callId,
      content: safeJson(payload),
    });
  }

  /** 追加用户侧附加消息（终局降级指令等） */
  appendUser(content: string): void {
    this.messages.push({ role: "user", content });
  }

  /**
   * 协议一致性自检：每个 tool 消息都对应一个 assistant tool_call，且每个
   * tool_call 恰有一条结果。Chat Completions 服务端会拒绝不满足此结构的历史。
   */
  validate(): void {
    let pending = 0;
    for (const m of this.messages) {
      if (m.role === "assistant" && m.tool_calls)
        pending += m.tool_calls.length;
      if (m.role === "tool") {
        if (pending <= 0) {
          throw new TranscriptProtocolError(
            "tool 消息没有前置 assistant tool_call",
          );
        }
        pending -= 1;
      }
    }
    if (pending !== 0) {
      throw new TranscriptProtocolError(
        `存在未应答的 tool_call（${pending} 个）——下一轮请求前必须补齐`,
      );
    }
  }

  /** 供下一次模型请求使用的只读快照 */
  messages_(): readonly ProtocolMessage[] {
    return this.messages;
  }

  /** 粗略字符量（估算 input token 用；不含敏感语义） */
  approxChars(): number {
    return this.messages.reduce(
      (n, m) => n + (typeof m.content === "string" ? m.content.length : 0),
      0,
    );
  }
}

function safeJson(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ ok: false, error: "result_not_serializable" });
  }
}
