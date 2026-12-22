/**
 * 运营指标趋势图：纯 SVG，无外部图表依赖。
 * 单序列折线 + 面积填充；输入为空时渲染明确空态，避免“假坐标轴”。
 */
export interface ChartPoint {
  label: string;
  value: number;
}

export function MetricsTrendChart({
  title,
  subtitle,
  points,
  accent = "var(--color-violet)",
}: {
  title: string;
  subtitle?: string;
  points: ChartPoint[];
  accent?: string;
}) {
  const width = 720;
  const height = 210;
  const pad = { left: 42, right: 14, top: 16, bottom: 30 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = Math.max(1, ...points.map((p) => p.value));
  const x = (index: number) =>
    pad.left +
    (points.length <= 1 ? plotW / 2 : (index * plotW) / (points.length - 1));
  const y = (value: number) => pad.top + plotH - (value / max) * plotH;
  const line = points.map((p, i) => `${x(i)},${y(p.value)}`).join(" ");
  const area =
    points.length > 0
      ? `${pad.left},${pad.top + plotH} ${line} ${x(points.length - 1)},${pad.top + plotH}`
      : "";
  const labelStep = Math.max(1, Math.ceil(points.length / 6));

  return (
    <div className="metric-chart-card">
      <div className="metric-chart-head">
        <div>
          <h3>{title}</h3>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {points.length > 0 ? (
          <span className="metric-chart-total">
            峰值 {max.toLocaleString()}
          </span>
        ) : null}
      </div>
      {points.length === 0 ? (
        <div className="metric-chart-empty">当前时间范围内暂无数据</div>
      ) : (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={title}
          className="metric-chart-svg"
        >
          {[0, 0.5, 1].map((ratio) => {
            const gy = pad.top + plotH * ratio;
            return (
              <g key={ratio}>
                <line
                  x1={pad.left}
                  x2={width - pad.right}
                  y1={gy}
                  y2={gy}
                  stroke="rgba(10,37,64,0.10)"
                  strokeDasharray="3 4"
                />
                <text x={8} y={gy + 4} fontSize="10" fill="#5d6b7e">
                  {Math.round(max * (1 - ratio))}
                </text>
              </g>
            );
          })}
          {area ? <polygon points={area} fill={accent} opacity="0.12" /> : null}
          <polyline
            points={line}
            fill="none"
            stroke={accent}
            strokeWidth="2.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {points.map((p, i) => (
            <g key={`${p.label}-${i}`}>
              <circle
                cx={x(i)}
                cy={y(p.value)}
                r="3.2"
                fill="#fff"
                stroke={accent}
                strokeWidth="2"
              >
                <title>{`${p.label}：${p.value.toLocaleString()}`}</title>
              </circle>
              {i % labelStep === 0 || i === points.length - 1 ? (
                <text
                  x={x(i)}
                  y={height - 8}
                  fontSize="10"
                  textAnchor="middle"
                  fill="#5d6b7e"
                >
                  {shortDay(p.label)}
                </text>
              ) : null}
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}

function shortDay(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.slice(5) : value;
}
