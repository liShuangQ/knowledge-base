"use client";

/**
 * 查询阶段条（P1-9）：SSE progress 阶段的实时可视化。
 * - 直接查询 6 阶段 / Agent 5 阶段，同一组件渲染（阶段枚举见 lib/stages.ts）
 * - 进行中的步骤转圈（CSS 动画），完成项打勾，未达项弱化
 * - 取消：进行中显示「取消」按钮（断连即取消，后端预算立即停止）
 */
import { STAGE_LABELS, type StageKind } from "@/lib/stages";

export function StageBar({
  stages,
  current,
  onCancel,
}: {
  stages: readonly StageKind[];
  current: number;
  onCancel?: () => void;
}) {
  const currentStage = stages[current];
  return (
    <div className="stagebar" role="status" aria-label="查询进度">
      <div className="stagebar-track">
        {stages.map((s, i) => (
          <div
            key={s}
            className={`stagebar-step${i < current ? " done" : ""}${i === current ? " cur" : ""}`}
            data-stage={s}
          >
            <span className="stagebar-dot" aria-hidden="true" />
            <span className="stagebar-label">{STAGE_LABELS[s] ?? s}</span>
          </div>
        ))}
      </div>
      <div className="stagebar-meta">
        <span className="muted">
          {currentStage ? (STAGE_LABELS[currentStage] ?? currentStage) : ""}
        </span>
        {onCancel ? (
          <button type="button" className="btn small ghost" onClick={onCancel}>
            取消
          </button>
        ) : null}
      </div>
    </div>
  );
}
