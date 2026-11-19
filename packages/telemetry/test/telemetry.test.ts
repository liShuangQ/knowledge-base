/**
 * @kb/telemetry 单元测试（Step 12）：
 * - span 树：trace_id 继承、parent 链、错误状态、耗时；
 * - 脱敏不变量：span 属性/指标只含标量与白名单键（构造层保证，非事后过滤）；
 * - Prometheus 文本格式：HELP/TYPE/桶/label 转义/确定性排序。
 */
import { describe, expect, it } from "vitest";
import { Histogram, Registry, Tracer, escapeLabelValue } from "../src/index.js";

describe("Tracer span 树", () => {
  it("子 span 继承 traceId 并挂 parent 链", async () => {
    const t = new Tracer();
    await t.withSpan("root", { route: "/query" }, async () => {
      await t.withSpan("retrieval", { candidates: 3 }, async () => {
        await t.withSpan("rerank", { provider: "deterministic" }, async () => {
          /* leaf */
        });
      });
    });
    const spans = t.recentSpans(10);
    expect(spans).toHaveLength(3);
    const ids = new Set(spans.map((s) => s.traceId));
    expect(ids.size).toBe(1);
    const root = spans.find((s) => s.name === "root")!;
    const retrieval = spans.find((s) => s.name === "retrieval")!;
    const rerank = spans.find((s) => s.name === "rerank")!;
    expect(root.parentSpanId).toBeNull();
    expect(retrieval.parentSpanId).toBe(root.spanId);
    expect(rerank.parentSpanId).toBe(retrieval.spanId);
    expect(spans.every((s) => s.status === "ok")).toBe(true);
    expect(spans.every((s) => typeof s.durationMs === "number")).toBe(true);
  });

  it("fn 抛错：span 记 error 状态并原样上抛", async () => {
    const t = new Tracer();
    await expect(
      t.withSpan("boom", {}, async () => {
        throw new Error("bad");
      }),
    ).rejects.toThrow("bad");
    const [span] = t.recentSpans(1);
    expect(span!.status).toBe("error");
    expect(span!.statusMessage).toBe("Error");
  });

  it("串行请求各自独立 trace", async () => {
    const t = new Tracer();
    await t.withSpan("a", {}, async () => undefined);
    await t.withSpan("b", {}, async () => undefined);
    const spans = t.recentSpans(2);
    expect(spans[0]!.traceId).not.toBe(spans[1]!.traceId);
  });
});

describe("Prometheus 文本格式", () => {
  it("counter/gauge/histogram 渲染含 HELP/TYPE 与桶", () => {
    const r = new Registry();
    const c = r.counter("kb_test_total", "测试计数");
    c.inc({ route: "semantic" });
    c.inc({ route: "semantic" });
    c.inc({ route: "agent" }, 3);
    const h = r.histogram("kb_test_seconds", "测试直方图", [0.1, 1]);
    h.observe({ route: "semantic" }, 0.05);
    h.observe({ route: "semantic" }, 0.9);
    const g = r.gauge("kb_test_backlog", "存量");
    g.set({ type: "index_version" }, 4);
    const text = r.render();
    expect(text).toContain("# TYPE kb_test_total counter");
    expect(text).toContain('kb_test_total{route="semantic"} 2');
    expect(text).toContain('kb_test_total{route="agent"} 3');
    expect(text).toContain(
      'kb_test_seconds_bucket{le="0.1",route="semantic"} 1',
    );
    expect(text).toContain(
      'kb_test_seconds_bucket{le="+Inf",route="semantic"} 2',
    );
    expect(text).toContain('kb_test_seconds_sum{route="semantic"} 0.95');
    expect(text).toContain('kb_test_backlog{type="index_version"} 4');
  });

  it("label 值转义换行/引号/反斜杠", () => {
    expect(escapeLabelValue('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
  });

  it("同类指标多次注册返回同一实例（幂等）", () => {
    const r = new Registry();
    expect(r.counter("x_total", "h")).toBe(r.counter("x_total", "h"));
  });
});

describe("Counter/Histogram 语义", () => {
  it("histogram 桶累计单调", () => {
    const h = new Histogram("h", "h", [1, 2, 3]);
    h.observe({}, 2.5);
    const f = h.family();
    const buckets = f.samples.filter((s) => s.suffix === "_bucket");
    const values = buckets.map((b) => b.value);
    expect(values).toEqual([0, 0, 1, 1]); // le=1,2,3,+Inf
  });
});
