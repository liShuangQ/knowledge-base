/**
 * Step 12 可观测接线：进程级 Tracer 单例 + 环境装配。
 * - TELEMETRY_OTLP_URL：OTLP/HTTP JSON 导出（Collector 可选接入；不配则只进
 *   内存 ring buffer，管理端看板仍可用）；
 * - TELEMETRY_SAMPLE_RATIO：采样率（span 无内容、成本可控，缺省全采）；
 * - 指标注册表与语义指标从 @kb/telemetry 直接复用（/metrics 暴露）。
 * 脱敏边界：span/metric 只允许 id/计数/耗时/版本类标量（构造层纪律），
 * 问题、证据、答案、prompt 原文永不进入。
 */
import { OtlpHttpExporter, Tracer, metrics, registry } from "@kb/telemetry";

function numEnv(key: string, fallback: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const otlpUrl = process.env["TELEMETRY_OTLP_URL"];

export const tracer = new Tracer({
  exporter: otlpUrl ? new OtlpHttpExporter(otlpUrl) : undefined,
  sampleRatio: Math.min(1, numEnv("TELEMETRY_SAMPLE_RATIO", 1)),
  bufferSize: 500,
});

export { metrics, registry };

export function telemetryConfigFromEnv(): {
  otlpEnabled: boolean;
  metricsToken: string | null;
} {
  return {
    otlpEnabled: Boolean(otlpUrl),
    metricsToken: process.env["TELEMETRY_METRICS_TOKEN"] || null,
  };
}
