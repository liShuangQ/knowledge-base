"use client";

/**
 * Wiki 知识关系图（页面 ↔ 页面）：
 * - 节点 = 知识页（实体/概念/主题），边 = 提及 / 共享编号关系；
 * - 确定性力导向布局（初始位置由 page_id 哈希与黄金角螺旋决定，无随机数）；
 * - 支持搜索、缩放、拖拽画布、节点高亮与详情侧栏；
 * - 只消费服务端已按 PDP + manifest 过滤的节点与边，前端不做授权判断。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { WikiKnowledgeGraphView } from "@/lib/types";

type RelationNode = WikiKnowledgeGraphView["nodes"][number];
type RelationEdge = WikiKnowledgeGraphView["edges"][number];
type Position = { x: number; y: number };

const COMPACT_THRESHOLD = 700;
const GOLDEN_ANGLE = 2.399963229728653;

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 确定性力导向布局：斥力（含碰撞）+ 边弹簧 + 向心力，逐轮降温。
 * 纯函数：同一输入必得同一布局，便于测试/避免刷新跳动。
 */
export function computeRelationLayout(
  nodes: RelationNode[],
  edges: RelationEdge[],
  width: number,
  height: number,
  compact: boolean,
): Map<string, Position> {
  const n = nodes.length;
  const pos = new Map<string, Position>();
  if (n === 0) return pos;
  const pad = compact ? 24 : 44;
  const cx = width / 2;
  const cy = height / 2;
  const spreadX = (width - 2 * pad) * (compact ? 0.4 : 0.44);
  const spreadY = (height - 2 * pad) * (compact ? 0.4 : 0.43);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  nodes.forEach((node, i) => {
    const angle = i * GOLDEN_ANGLE;
    // 黄金角螺旋铺开 + page_id 哈希扰动：确定性初始点，避免全部堆在中心
    const radius = Math.sqrt((i + 0.5) / n);
    const jitter =
      ((hashString(node.page_id) % 1000) / 1000 - 0.5) * (compact ? 8 : 20);
    xs[i] = clamp(
      cx + Math.cos(angle) * spreadX * radius + jitter,
      pad,
      width - pad,
    );
    ys[i] = clamp(
      cy + Math.sin(angle) * spreadY * radius + jitter,
      pad,
      height - pad,
    );
  });
  const indexOf = new Map<string, number>();
  nodes.forEach((node, i) => indexOf.set(node.page_id, i));
  const links: { a: number; b: number; w: number }[] = [];
  for (const e of edges) {
    const a = indexOf.get(e.source);
    const b = indexOf.get(e.target);
    if (a === undefined || b === undefined || a === b) continue;
    links.push({ a, b, w: Math.min(3, e.weight) });
  }
  // 力平衡参数：斥力 / 碰撞 / 边弹簧 / 向心引力（逐轮降温限幅，防震荡）
  const repulsion = compact ? 0.15 : 0.3;
  const collide = compact ? 22 : 46;
  const collideK = compact ? 0.6 : 0.8;
  const idealBase = compact ? 44 : 85;
  const weightPull = compact ? 3 : 5;
  const spring = 0.055;
  const gravity = compact ? 0.028 : 0.014;
  let temp = compact ? 5 : 10;
  const iterations = n > 70 ? 420 : compact ? 520 : 500;
  for (let iter = 0; iter < iterations; iter++) {
    const dxs = new Float64Array(n);
    const dys = new Float64Array(n);
    // 斥力 + 碰撞
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = xs[i]! - xs[j]!;
        let dy = ys[i]! - ys[j]!;
        if (dx === 0 && dy === 0) {
          dx = ((i + j) % 5) - 2 || 1;
          dy = ((i + j) % 3) - 1 || 1;
        }
        const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        const ux = dx / dist;
        const uy = dy / dist;
        let force = (repulsion * 100) / dist;
        if (dist < collide) force += (collide - dist) * collideK;
        dxs[i] = dxs[i]! + ux * force;
        dys[i] = dys[i]! + uy * force;
        dxs[j] = dxs[j]! - ux * force;
        dys[j] = dys[j]! - uy * force;
      }
    }
    // 边弹簧
    for (const link of links) {
      const dx = xs[link.b]! - xs[link.a]!;
      const dy = ys[link.b]! - ys[link.a]!;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const ideal = idealBase + link.w * weightPull;
      const force = (dist - ideal) * spring;
      const ux = dx / dist;
      const uy = dy / dist;
      dxs[link.a] = dxs[link.a]! + ux * force;
      dys[link.a] = dys[link.a]! + uy * force;
      dxs[link.b] = dxs[link.b]! - ux * force;
      dys[link.b] = dys[link.b]! - uy * force;
    }
    // 向心引力 + 温度限幅
    for (let i = 0; i < n; i++) {
      dxs[i] = dxs[i]! + (cx - xs[i]!) * gravity;
      dys[i] = dys[i]! + (cy - ys[i]!) * gravity;
      const dx = dxs[i]!;
      const dy = dys[i]!;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 0.0001) continue;
      const step = Math.min(dist, temp);
      xs[i] = clamp(xs[i]! + (dx / dist) * step, pad, width - pad);
      ys[i] = clamp(ys[i]! + (dy / dist) * step, pad, height - pad);
    }
    temp = Math.max(0.4, temp * 0.99);
  }
  nodes.forEach((node, i) => {
    pos.set(node.page_id, { x: xs[i]!, y: ys[i]! });
  });
  return pos;
}

export function WikiRelationCanvas({
  graph,
}: {
  graph: WikiKnowledgeGraphView;
}) {
  const { nodes, edges } = graph;
  const viewportRef = useRef<HTMLDivElement>(null);
  const [stageWidth, setStageWidth] = useState(960);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    x: number;
    y: number;
    ox: number;
    oy: number;
  } | null>(null);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setStageWidth(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const compact = stageWidth < COMPACT_THRESHOLD;
  const W = Math.max(300, Math.min(stageWidth, 1200));
  const H = compact ? 480 : 680;

  const nodeMap = useMemo(
    () =>
      new Map(
        nodes.map((node) => [
          node.page_id,
          { ...node, label: node.title ?? "知识页（标题不可见）" },
        ]),
      ),
    [nodes],
  );

  const layout = useMemo(
    () => computeRelationLayout(nodes, edges, W, H, compact),
    [nodes, edges, W, H, compact],
  );

  const degree = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of edges) {
      map.set(e.source, (map.get(e.source) ?? 0) + 1);
      map.set(e.target, (map.get(e.target) ?? 0) + 1);
    }
    return map;
  }, [edges]);

  const normalizedQuery = query.trim().toLowerCase();
  const visibleNodes = useMemo(
    () =>
      nodes.filter((node) => {
        if (!normalizedQuery) return true;
        const label = nodeMap.get(node.page_id)?.label ?? node.page_id;
        return label.toLowerCase().includes(normalizedQuery);
      }),
    [nodes, nodeMap, normalizedQuery],
  );
  const visibleIds = useMemo(
    () => new Set(visibleNodes.map((node) => node.page_id)),
    [visibleNodes],
  );

  const selectedNode = selected ? nodeMap.get(selected) : undefined;
  const selectedRelations = useMemo(
    () =>
      selected
        ? edges.filter((e) => e.source === selected || e.target === selected)
        : [],
    [edges, selected],
  );
  const connectedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selected) return set;
    for (const e of selectedRelations) {
      set.add(e.source === selected ? e.target : e.source);
    }
    return set;
  }, [selected, selectedRelations]);

  const relationCounts = useMemo(() => {
    let mentions = 0;
    let sharedCode = 0;
    for (const e of edges) {
      if (e.relation === "shared_code") sharedCode += 1;
      else mentions += 1;
    }
    return { mentions, sharedCode };
  }, [edges]);

  const svgStyle = {
    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
    transformOrigin: "0 0",
  };

  function resetView() {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }

  function selectNode(pageId: string) {
    setSelected((current) => (current === pageId ? null : pageId));
  }

  return (
    <div className="wiki-graph-shell">
      <div className="card wiki-graph-toolbar">
        <div className="wiki-graph-search">
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(null);
            }}
            placeholder="搜索知识页节点…"
            aria-label="搜索关系图节点"
          />
          {query ? (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => setQuery("")}
            >
              清除
            </button>
          ) : null}
        </div>
        <div className="wiki-graph-legend" aria-label="图例">
          <span>
            <i className="dot page-dot" /> 知识页
          </span>
          <span>
            <i className="line" /> 提及关系
          </span>
          <span>
            <i className="line dashed" /> 共享编号
          </span>
        </div>
        <div className="wiki-graph-controls">
          <button
            type="button"
            className="btn small ghost"
            onClick={() =>
              setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))
            }
            aria-label="缩小"
          >
            −
          </button>
          <span className="wiki-graph-zoom">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="btn small ghost"
            onClick={() =>
              setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))
            }
            aria-label="放大"
          >
            +
          </button>
          <button type="button" className="btn small ghost" onClick={resetView}>
            复位
          </button>
        </div>
      </div>

      <div className={`wiki-graph-layout${selectedNode ? " has-detail" : ""}`}>
        <div className="card wiki-graph-stage">
          <div
            className="wiki-graph-viewport"
            ref={viewportRef}
            onMouseDown={(e) => {
              dragRef.current = {
                x: e.clientX,
                y: e.clientY,
                ox: offset.x,
                oy: offset.y,
              };
            }}
            onMouseMove={(e) => {
              if (!dragRef.current) return;
              setOffset({
                x: dragRef.current.ox + (e.clientX - dragRef.current.x),
                y: dragRef.current.oy + (e.clientY - dragRef.current.y),
              });
            }}
            onMouseUp={() => {
              dragRef.current = null;
            }}
            onMouseLeave={() => {
              dragRef.current = null;
            }}
          >
            <svg
              className="wiki-graph-svg"
              width="100%"
              height={H}
              viewBox={`0 0 ${W} ${H}`}
              style={svgStyle}
              role="img"
              aria-label="Wiki 知识关系图"
            >
              <defs>
                <radialGradient id="wiki-relation-bg" cx="50%" cy="50%" r="70%">
                  <stop offset="0%" stopColor="#fbfbff" />
                  <stop offset="100%" stopColor="#f3f5ff" />
                </radialGradient>
              </defs>
              <rect
                width={W}
                height={H}
                fill="url(#wiki-relation-bg)"
                rx="12"
              />
              {edges.map((e) => {
                const a = layout.get(e.source);
                const b = layout.get(e.target);
                if (!a || !b) return null;
                if (
                  normalizedQuery &&
                  (!visibleIds.has(e.source) || !visibleIds.has(e.target))
                )
                  return null;
                const active =
                  selected !== null &&
                  (e.source === selected || e.target === selected);
                const dimmed = selected !== null && !active;
                const alpha = active
                  ? 0.9
                  : dimmed
                    ? 0.05
                    : 0.14 + Math.min(0.34, e.weight * 0.07);
                const shared = e.relation === "shared_code";
                return (
                  <line
                    key={`${e.source}|${e.target}|${e.relation}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={
                      shared
                        ? `rgba(15,118,110,${Math.min(1, alpha + 0.12).toFixed(2)})`
                        : `rgba(99,91,255,${alpha.toFixed(2)})`
                    }
                    strokeWidth={
                      active
                        ? 2.4
                        : shared
                          ? 1.3
                          : Math.min(2.4, 1 + e.weight * 0.25)
                    }
                    strokeDasharray={shared ? "5 4" : undefined}
                    strokeLinecap="round"
                    pointerEvents="none"
                  >
                    <title>
                      {`${nodeMap.get(e.source)?.label ?? e.source} ${
                        shared
                          ? "共享编号"
                          : e.source === selected
                            ? "提及"
                            : "被提及"
                      } ${nodeMap.get(e.target)?.label ?? e.target}`}
                    </title>
                  </line>
                );
              })}
              {visibleNodes.map((node) => {
                const pos = layout.get(node.page_id);
                if (!pos) return null;
                const label = nodeMap.get(node.page_id)?.label ?? node.page_id;
                const active = selected === node.page_id;
                const dimmed =
                  selected !== null &&
                  !active &&
                  !connectedIds.has(node.page_id);
                const nodeDegree = degree.get(node.page_id) ?? 0;
                const radius =
                  (compact ? 6.5 : 8) +
                  Math.min(
                    compact ? 6 : 8,
                    Math.sqrt(node.visible_claims) * (compact ? 1.5 : 2) +
                      Math.min(4, nodeDegree * 0.7),
                  );
                const typeFill =
                  node.page_type === "entity"
                    ? "rgba(10,37,64,0.16)"
                    : node.page_type === "topic"
                      ? "rgba(180,83,9,0.14)"
                      : "rgba(99,91,255,0.16)";
                const typeStroke =
                  node.page_type === "entity"
                    ? "#0a2540"
                    : node.page_type === "topic"
                      ? "#b45309"
                      : "#635bff";
                return (
                  <g
                    key={node.page_id}
                    className="wiki-relation-node"
                    opacity={dimmed ? 0.25 : 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectNode(node.page_id);
                    }}
                  >
                    <title>
                      {`${label} · ${node.visible_claims} 条可见知识点 · ${nodeDegree} 条关系`}
                    </title>
                    {active ? (
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r={radius + 7}
                        fill="rgba(99,91,255,0.12)"
                        pointerEvents="none"
                      />
                    ) : null}
                    <circle
                      cx={pos.x}
                      cy={pos.y}
                      r={radius}
                      fill={typeFill}
                      stroke={typeStroke}
                      strokeWidth={active ? 2.6 : 1.3}
                    />
                    <text
                      x={pos.x}
                      y={pos.y + radius + (compact ? 11 : 14)}
                      textAnchor="middle"
                      fontSize={compact ? 9.5 : 11.5}
                      fontWeight={active ? 700 : 500}
                      fill="#0a2540"
                      stroke="rgba(251,251,255,0.92)"
                      strokeWidth={3}
                      strokeLinejoin="round"
                      paintOrder="stroke"
                      pointerEvents="none"
                    >
                      {truncateLabel(label, compact ? 4 : 8)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
          <p className="muted wiki-graph-foot">
            共 {nodes.length} 个知识页 · {edges.length} 条关系（提及{" "}
            {relationCounts.mentions} · 共享编号 {relationCounts.sharedCode}）
            （图按当前权限过滤；点击节点查看关系
            {compact ? "" : "，拖拽画布移动"}）
          </p>
        </div>

        {selectedNode ? (
          <aside className="card wiki-graph-detail" aria-label="节点详情">
            <div className="wiki-graph-detail-head">
              <span className="badge info">
                {PAGE_TYPE_LABELS[selectedNode.page_type] ?? "知识页"}
              </span>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setSelected(null)}
              >
                关闭
              </button>
            </div>
            <h2>{selectedNode.label}</h2>
            <p className="muted">
              可见 {selectedNode.visible_claims} 条知识点 ·{" "}
              {selectedRelations.length} 条关系
            </p>
            <Link
              className="btn small"
              href={`/wiki?select=${encodeURIComponent(selectedNode.page_id)}`}
            >
              打开知识页 →
            </Link>
            {selectedRelations.length === 0 ? (
              <p className="muted" style={{ marginTop: 14 }}>
                该知识页暂未发现与其他页面的关系。
              </p>
            ) : (
              <div className="wiki-graph-detail-list">
                {selectedRelations.map((e) => {
                  const otherId =
                    e.source === selectedNode.page_id ? e.target : e.source;
                  const other = nodeMap.get(otherId);
                  const relationLabel = relationText(e, selectedNode.page_id);
                  return (
                    <button
                      type="button"
                      key={`${e.source}|${e.target}|${e.relation}`}
                      onClick={() => setSelected(otherId)}
                    >
                      <span>{other?.label ?? otherId}</span>
                      <span className="muted">
                        {relationLabel}
                        {e.relation === "shared_code"
                          ? ` ${e.weight}`
                          : ` ${e.weight} 次`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </aside>
        ) : null}
      </div>
    </div>
  );
}

const PAGE_TYPE_LABELS: Record<string, string> = {
  concept: "概念",
  entity: "实体",
  topic: "主题",
};

function relationText(edge: RelationEdge, selectedId: string): string {
  if (edge.relation === "shared_code") return "共享编号";
  return edge.source === selectedId ? "提及" : "被提及";
}

function truncateLabel(value: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of value) {
    const width = /[\u2e80-\u9fff\uf900-\ufaff]/.test(ch) ? 1 : 0.55;
    if (units + width > maxUnits) return `${out}…`;
    units += width;
    out += ch;
  }
  return value;
}
