/**
 * 轻量 OTel 兼容 Trace（设计 §14.1）。
 * - span 树：trace_id/span_id/parent 链、名称、状态、耗时；属性只允许
 *   标量（string/number/boolean），由调用方保证只记 id/计数/耗时/版本——
 *   问题、证据、答案、prompt 原文**永不入属性**（脱敏由构造保证，非事后过滤）
 * - 上下文传播：AsyncLocalStorage（同一请求的检索→重排→生成天然成树）
 * - 导出：内存 ring buffer（管理端看板用）+ 可选 OTLP/HTTP JSON 批量导出
 *   （TELEMETRY_OTLP_URL 配了才发；导出失败静默丢弃，不影响业务路径）
 * - 与 OpenTelemetry 的关系：字段语义对齐 OTLP（traceId/spanId/parentSpanId/
 *   name/status/kind），未引 SDK 依赖——Collector 可直接消费同一 wire format
 */
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export type SpanStatus = "unset" | "ok" | "error";

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: "internal" | "server" | "client";
  attributes: Record<string, string | number | boolean>;
  status: SpanStatus;
  statusMessage: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
}

export interface TraceExporter {
  export(spans: Span[]): void | Promise<void>;
}

export interface TracerOptions {
  /** ring buffer 容量（管理端 traces 视图；默认 500） */
  bufferSize?: number;
  /** OTLP/HTTP JSON 端点（如 http://collector:4318/v1/traces）；缺省不外发 */
  exporter?: TraceExporter;
  /** 采样率 0~1（默认 1 = 全采；span 无内容，成本可控） */
  sampleRatio?: number;
}

interface Ctx {
  traceId: string;
  spanId: string;
}

const als = new AsyncLocalStorage<Ctx>();

function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export class Tracer {
  private readonly buffer: Span[] = [];
  private readonly bufferSize: number;
  private readonly exporter?: TraceExporter;
  private readonly sampleRatio: number;

  constructor(opts: TracerOptions = {}) {
    this.bufferSize = opts.bufferSize ?? 500;
    this.exporter = opts.exporter;
    this.sampleRatio = opts.sampleRatio ?? 1;
  }

  /**
   * 启动一个 span 并在其生命周期内建立上下文（await fn 期间创建的子 span
   * 自动挂到本 span 之下）。结束自动记录耗时与状态；fn 抛错记 error 并原样上抛。
   */
  async withSpan<T>(
    name: string,
    attributes: Record<string, string | number | boolean>,
    fn: (span: ActiveSpan) => Promise<T>,
    kind: "internal" | "server" | "client" = "internal",
  ): Promise<T> {
    const sampled = Math.random() < this.sampleRatio;
    const parent = als.getStore();
    const ctx: Ctx = {
      traceId: parent?.traceId ?? hexId(16),
      spanId: hexId(8),
    };
    if (!sampled) {
      // 未采样：仍建上下文（子 span 归到同 trace），但不记录
      return als.run(ctx, async () =>
        fn({ setAttribute: () => undefined, setStatus: () => undefined }),
      );
    }
    const span: Span = {
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      parentSpanId: parent?.spanId ?? null,
      name,
      kind,
      attributes: { ...attributes },
      status: "unset",
      statusMessage: null,
      startedAt: Date.now(),
      endedAt: null,
      durationMs: null,
    };
    return als.run(ctx, async () => {
      const active: ActiveSpan = {
        setAttribute: (k, v) => {
          span.attributes[k] = v;
        },
        setStatus: (status, message) => {
          span.status = status;
          span.statusMessage = message ?? null;
        },
      };
      try {
        const out = await fn(active);
        if (span.status === "unset") span.status = "ok";
        return out;
      } catch (err) {
        span.status = "error";
        span.statusMessage = err instanceof Error ? err.name : "error";
        throw err;
      } finally {
        span.endedAt = Date.now();
        span.durationMs = span.endedAt - span.startedAt;
        this.buffer.push(span);
        if (this.buffer.length > this.bufferSize) this.buffer.shift();
        if (this.exporter) {
          try {
            await this.exporter.export([span]);
          } catch {
            // 导出失败不影响业务（Collector 属可观测面，非数据面）
          }
        }
      }
    });
  }

  /** 最近 span（管理端视图；倒序=最新在前） */
  recentSpans(limit = 100): Span[] {
    return this.buffer.slice(-limit).reverse();
  }

  /** 按 trace 聚合（看板分组用） */
  recentTraces(limit = 50): { traceId: string; spans: Span[] }[] {
    const byTrace = new Map<string, Span[]>();
    for (const s of [...this.buffer].reverse()) {
      const arr = byTrace.get(s.traceId) ?? [];
      arr.push(s);
      byTrace.set(s.traceId, arr);
    }
    return [...byTrace.entries()].slice(0, limit).map(([traceId, spans]) => ({
      traceId,
      spans,
    }));
  }
}

export interface ActiveSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus(status: SpanStatus, message?: string): void;
}

/** OTLP/HTTP JSON 导出器（无 SDK 依赖的 wire format 兼容实现） */
export class OtlpHttpExporter implements TraceExporter {
  constructor(
    private readonly url: string,
    private readonly timeoutMs = 5000,
  ) {}

  async export(spans: Span[]): Promise<void> {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "kb-api" } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "@kb/telemetry" },
              spans: spans.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                parentSpanId: s.parentSpanId ?? undefined,
                name: s.name,
                kind: s.kind === "server" ? 2 : s.kind === "client" ? 3 : 1,
                startTimeUnixNano: `${s.startedAt * 1e6}`,
                endTimeUnixNano: `${(s.endedAt ?? s.startedAt) * 1e6}`,
                attributes: Object.entries(s.attributes).map(
                  ([key, value]) => ({
                    key,
                    value: {
                      stringValue:
                        typeof value === "string" ? value : undefined,
                      doubleValue:
                        typeof value === "number" ? value : undefined,
                      boolValue: typeof value === "boolean" ? value : undefined,
                    },
                  }),
                ),
                status: {
                  code: s.status === "error" ? 2 : s.status === "ok" ? 1 : 0,
                  message: s.statusMessage ?? undefined,
                },
              })),
            },
          ],
        },
      ],
    });
    await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}
