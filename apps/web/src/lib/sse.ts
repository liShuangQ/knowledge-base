/**
 * SSE 客户端（P1-9 问答流式进度）：
 * - fetch POST + ReadableStream 手动解析 event-stream（EventSource 不支持 POST
 *   且带不了自定义头）；走 /api/proxy 保持 token 不出服务端的 BFF 纪律
 * - 事件契约（与 API 侧 routes/query.ts / routes/agent.ts 对齐）：
 *   progress: {stage}（阶段枚举，无内容）；result: QueryResult 终局体；
 *   error: {code, message}（4xx 业务消息 / 5xx 内部错误）
 * - 断连取消：AbortController 由调用方持有，abort() 后 fetch 立即中断
 */

export interface SseEvents<TProgress, TResult> {
  onProgress?: (stage: TProgress) => void;
  onResult?: (result: TResult) => void;
  onError?: (err: { code: string; message: string }) => void;
}

/** 手动解析一行一行的 SSE 帧（event: xxx / data: {...} / 空行分隔） */
async function readSseStream<TProgress, TResult>(
  res: Response,
  events: SseEvents<TProgress, TResult>,
  signal: AbortSignal,
): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (eventName === "progress") {
        events.onProgress?.(parsed["stage"] as TProgress);
      } else if (eventName === "result") {
        events.onResult?.(parsed as TResult);
      } else if (eventName === "error") {
        events.onError?.({
          code: String(parsed["code"] ?? "unknown"),
          message: String(parsed["message"] ?? "查询失败"),
        });
      }
      // 未知事件类型：忽略（前向兼容）
    } catch {
      // 数据行不是合法 JSON：按错误处理（SSE 契约被破坏属异常态）
      events.onError?.({ code: "bad_stream", message: "流式响应格式异常" });
    }
    eventName = "";
  };

  while (true) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    // 按换行切帧（SSE 允许 \r\n 与 \n）
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        dispatch();
        continue;
      }
      if (line.startsWith(":")) continue; // SSE 注释行（心跳）
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
  dispatch(); // 流结束但最后一帧无尾随空行时兜底
}

/** 通过 BFF 代理发起流式查询（path: "query/stream" 或 "agent/query/stream"） */
export async function streamQuery<TProgress, TResult>(
  path: "query/stream" | "agent/query/stream",
  body: Record<string, unknown>,
  events: SseEvents<TProgress, TResult>,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`/api/proxy/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    // 非流式错误（401/400 等 JSON 错误体）
    let message = `查询失败（HTTP ${res.status}）`;
    let code = "http_error";
    try {
      const j = (await res.json()) as {
        error?: { code?: string; message?: string };
      };
      if (j.error?.message) {
        message = j.error.message;
        code = j.error.code ?? code;
      }
    } catch {
      // 非 JSON 错误体：保留 HTTP 状态信息
    }
    events.onError?.({ code, message });
    return;
  }
  await readSseStream(res, events, signal);
}
