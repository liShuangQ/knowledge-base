"use client";

/**
 * P1-11：运维观测面板（客户端轮询版）。
 * 仅 kb-platform 角色渲染（ADR-0009：全局数据）。
 * 每 10s 拉一次 /admin/telemetry/snapshot，前端解析 Prometheus 文本
 * （服务端渲染之外的自包含面板；错误静默置空不炸整页）。
 */
import { useCallback, useEffect, useState } from "react";
import {
  toSnapshotView,
  type SnapshotPayload,
  type TelemetrySnapshotView,
} from "@/lib/telemetryMetrics";

const POLL_MS = 10_000;

export function TelemetryPanel() {
  const [snap, setSnap] = useState<TelemetrySnapshotView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const tick = useCallback(async () => {
    try {
      const res = await fetch("/api/proxy/admin/telemetry/snapshot", {
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as SnapshotPayload;
      setSnap(toSnapshotView(payload));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "拉取失败");
    }
  }, []);

  useEffect(() => {
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => clearInterval(timer);
  }, [tick]);

  if (error && !snap) {
    return (
      <div className="card">
        <h2 className="card-title">系统观测（最近 30 分钟）</h2>
        <p className="muted">观测数据暂不可用：{error}</p>
      </div>
    );
  }
  if (!snap) {
    return (
      <div className="card">
        <h2 className="card-title">系统观测（最近 30 分钟）</h2>
        <p className="muted">观测数据加载中…</p>
      </div>
    );
  }

  const backlogWarn = snap.jobBacklog > 20;
  return (
    <div className="card">
      <h2 className="card-title">
        系统观测
        <span className="hint">
          进程内指标（每 10s 自动刷新）· 采样时间{" "}
          {snap.generatedAt.slice(11, 19)}
        </span>
      </h2>
      <div className="ops-metrics">
        <div className="ops-metric">
          <span className="ops-metric-num">{snap.simpleQueries}</span>
          <span className="ops-metric-label">简单查询</span>
        </div>
        <div className="ops-metric">
          <span className="ops-metric-num">{snap.agentQueries}</span>
          <span className="ops-metric-label">Agent 深度回答</span>
        </div>
        <div className={`ops-metric${snap.degraded > 0 ? " warn" : ""}`}>
          <span className="ops-metric-num">{snap.degraded}</span>
          <span className="ops-metric-label">降级兜底</span>
        </div>
        <div className={`ops-metric${snap.http5xx > 0 ? " warn" : ""}`}>
          <span className="ops-metric-num">{snap.http5xx}</span>
          <span className="ops-metric-label">HTTP 5xx</span>
        </div>
        <div className="ops-metric">
          <span className="ops-metric-num">{snap.aclDenied}</span>
          <span className="ops-metric-label">PDP 拒绝</span>
        </div>
        <div className={`ops-metric${backlogWarn ? " warn" : ""}`}>
          <span className="ops-metric-num">{snap.jobBacklog}</span>
          <span className="ops-metric-label">任务积压</span>
        </div>
        <div className="ops-metric">
          <span className="ops-metric-num">
            {snap.p50 === null ? "—" : `${(snap.p50 * 1000).toFixed(0)}ms`}
          </span>
          <span className="ops-metric-label">查询 P50</span>
        </div>
        <div className="ops-metric">
          <span className="ops-metric-num">
            {snap.p95 === null ? "—" : `${(snap.p95 * 1000).toFixed(0)}ms`}
          </span>
          <span className="ops-metric-label">查询 P95</span>
        </div>
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        撤权传播 {snap.revocationPropagation} 次 · token 输入{" "}
        {snap.tokensIn.toLocaleString()} / 输出{" "}
        {snap.tokensOut.toLocaleString()} · 指标仅计数/耗时（无内容字段，trace
        脱敏：名称/耗时/状态）
      </p>
    </div>
  );
}
