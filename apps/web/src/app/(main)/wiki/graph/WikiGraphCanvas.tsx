"use client";

/**
 * 纯 SVG 交互式 Wiki 关系图：
 * - 文档/知识页两列按字母和权重定位，避免复杂图布局库；
 * - 支持搜索、缩放、拖拽画布、节点高亮与详情侧栏；
 * - 只消费已经过服务端 PDP/manifest 过滤的节点与边，不在前端做授权判断。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { WikiGraphView } from "@/lib/types";

type Selection =
  { kind: "doc"; id: string } | { kind: "page"; id: string } | null;

const DESKTOP_W = 1040;
const DESKTOP_NODE_W = 210;
const NODE_H = 46;
const DESKTOP_X_DOC = 52;
const COMPACT_THRESHOLD = 760;

export function WikiGraphCanvas({ graph }: { graph: WikiGraphView }) {
  const { docs, pages, edges } = graph;
  const viewportRef = useRef<HTMLDivElement>(null);
  const [stageWidth, setStageWidth] = useState(DESKTOP_W);
  const compact = stageWidth < COMPACT_THRESHOLD;
  const W = compact ? Math.max(300, stageWidth) : DESKTOP_W;
  const nodeW = compact
    ? Math.max(118, Math.min(190, (W - 56) / 2))
    : DESKTOP_NODE_W;
  const xDoc = compact ? 14 : DESKTOP_X_DOC;
  const xPage = compact ? W - 14 - nodeW : W - 52 - nodeW;
  const yStep = compact ? NODE_H + 14 : NODE_H + 22;
  const rows = Math.max(docs.length, pages.length);
  const H = Math.max(420, 44 + Math.max(0, rows - 1) * yStep + NODE_H + 44);
  const titleFont = nodeW < 150 ? 10 : 11;
  const subFont = nodeW < 150 ? 8 : 9;
  const titleUnits = Math.floor(
    (nodeW - (nodeW < 150 ? 18 : 22)) / (nodeW < 150 ? 5.8 : 6.5),
  );
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Selection>(null);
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

  const normalizedQuery = query.trim().toLowerCase();
  const docMap = useMemo(
    () =>
      new Map(
        docs.map((d) => [
          d.doc_id,
          {
            ...d,
            label: d.filename ?? d.doc_id,
          },
        ]),
      ),
    [docs],
  );
  const pageMap = useMemo(
    () =>
      new Map(
        pages.map((p) => [
          p.page_id,
          {
            ...p,
            label: p.title ?? "知识页（标题不可见）",
          },
        ]),
      ),
    [pages],
  );

  const layout = useMemo(() => {
    const docPos = new Map<string, { x: number; y: number }>();
    const pagePos = new Map<string, { x: number; y: number }>();
    const docHiddenX = xDoc - (nodeW + 20);
    const pageHiddenX = xPage + nodeW + 20;
    docs.forEach((d, i) => {
      const x =
        normalizedQuery && !matches(d.filename ?? d.doc_id, normalizedQuery)
          ? docHiddenX
          : xDoc;
      docPos.set(d.doc_id, {
        x,
        y: 44 + i * yStep,
      });
    });
    pages.forEach((p, i) => {
      const x =
        normalizedQuery &&
        !matches(
          p.title ?? p.entity_name ?? "知识页（标题不可见）",
          normalizedQuery,
        )
          ? pageHiddenX
          : xPage;
      pagePos.set(p.page_id, {
        x,
        y: 44 + i * yStep,
      });
    });
    return { docPos, pagePos };
  }, [docs, pages, normalizedQuery, nodeW, xDoc, xPage, yStep]);

  const maxWeight = Math.max(1, ...edges.map((e) => e.weight));
  const selectedEdges = edges.filter((e) => {
    if (!selected) return false;
    return selected.kind === "doc"
      ? e.doc_id === selected.id
      : e.page_id === selected.id;
  });
  const selectedDoc = selected?.kind === "doc" ? docMap.get(selected.id) : null;
  const selectedPage =
    selected?.kind === "page" ? pageMap.get(selected.id) : null;
  const visibleDocs = docs.filter(
    (d) =>
      !normalizedQuery ||
      matches(d.filename ?? d.doc_id, normalizedQuery) ||
      (selected?.kind === "doc" && selected.id === d.doc_id),
  );
  const visiblePages = pages.filter(
    (p) =>
      !normalizedQuery ||
      matches(
        p.title ?? p.entity_name ?? "知识页（标题不可见）",
        normalizedQuery,
      ) ||
      (selected?.kind === "page" && selected.id === p.page_id),
  );

  const svgStyle = {
    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
    transformOrigin: "0 0",
  };

  function resetView() {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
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
            placeholder="搜索文档或知识页…"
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
            <i className="dot doc" /> 文档
          </span>
          <span>
            <i className="dot page-dot" /> 知识页
          </span>
          <span>
            <i className="line" /> 溯源关系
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

      <div className={`wiki-graph-layout${selected ? " has-detail" : ""}`}>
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
              viewBox={`0 0 ${W} ${H}`}
              style={svgStyle}
              role="img"
              aria-label="文档与知识页关系图"
            >
              <defs>
                <linearGradient id="wiki-graph-bg" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor="#f8faff" />
                  <stop offset="100%" stopColor="#ffffff" />
                </linearGradient>
              </defs>
              <rect width={W} height={H} fill="url(#wiki-graph-bg)" rx="12" />
              {Array.from({ length: Math.max(1, Math.ceil(H / 92)) }).map(
                (_, i) => (
                  <line
                    key={`h-${i}`}
                    x1={0}
                    y1={44 + i * 92}
                    x2={W}
                    y2={44 + i * 92}
                    stroke="rgba(99,91,255,0.08)"
                    strokeWidth="1"
                  />
                ),
              )}
              {Array.from({ length: compact ? 3 : 6 }).map((_, i) => (
                <g key={i}>
                  <line
                    x1={((i + 1) * W) / (compact ? 4 : 7)}
                    y1={0}
                    x2={((i + 1) * W) / (compact ? 4 : 7)}
                    y2={H}
                    stroke="rgba(99,91,255,0.08)"
                    strokeWidth="1"
                  />
                </g>
              ))}

              {edges.map((e) => {
                const a = layout.docPos.get(e.doc_id);
                const b = layout.pagePos.get(e.page_id);
                if (!a || !b) return null;
                const active =
                  selected &&
                  ((selected.kind === "doc" && e.doc_id === selected.id) ||
                    (selected.kind === "page" && e.page_id === selected.id));
                const dimmed =
                  selected !== null && !active && selectedEdges.length > 0;
                const alpha = active
                  ? 0.9
                  : dimmed
                    ? 0.06
                    : 0.15 + (e.weight / maxWeight) * 0.45;
                const x1 = a.x + nodeW;
                const y1 = a.y + NODE_H / 2;
                const x2 = b.x;
                const y2 = b.y + NODE_H / 2;
                const mx = (x1 + x2) / 2;
                return (
                  <path
                    key={`${e.doc_id}|${e.page_id}`}
                    d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke={`rgba(99,91,255,${alpha.toFixed(2)})`}
                    strokeWidth={
                      active
                        ? Math.min(5, 2 + e.weight * 0.5)
                        : Math.min(3, 0.8 + e.weight * 0.3)
                    }
                    pointerEvents="none"
                  >
                    <title>{`${docMap.get(e.doc_id)?.label ?? e.doc_id} ↔ ${pageMap.get(e.page_id)?.label ?? e.page_id}（${e.weight} 条引用）`}</title>
                  </path>
                );
              })}

              {visibleDocs.map((d) => {
                const pos = layout.docPos.get(d.doc_id);
                if (!pos) return null;
                const active =
                  selected?.kind === "doc" && selected.id === d.doc_id;
                const dimmed =
                  selected !== null && !active && selectedEdges.length > 0;
                return (
                  <g
                    key={d.doc_id}
                    className="wiki-graph-node"
                    opacity={dimmed ? 0.28 : 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelected(
                        active ? null : { kind: "doc", id: d.doc_id },
                      );
                    }}
                  >
                    <rect
                      x={pos.x}
                      y={pos.y}
                      width={nodeW}
                      height={NODE_H}
                      rx="9"
                      fill={
                        active ? "rgba(10,37,64,0.10)" : "rgba(10,37,64,0.04)"
                      }
                      stroke={
                        active ? "var(--color-navy)" : "rgba(10,37,64,0.28)"
                      }
                      strokeWidth={active ? "2" : "1"}
                    />
                    <text
                      x={pos.x + (compact ? 10 : 12)}
                      y={pos.y + 18}
                      fontSize={titleFont}
                      fill="#0a2540"
                      fontWeight="600"
                    >
                      {truncateToUnits(d.filename ?? d.doc_id, titleUnits)}
                    </text>
                    <text
                      x={pos.x + (compact ? 10 : 12)}
                      y={pos.y + 35}
                      fontSize={subFont}
                      fill="#5d6b7e"
                    >
                      文档 · {d.claim_count} 个知识点
                    </text>
                  </g>
                );
              })}

              {visiblePages.map((p) => {
                const pos = layout.pagePos.get(p.page_id);
                if (!pos) return null;
                const active =
                  selected?.kind === "page" && selected.id === p.page_id;
                const dimmed =
                  selected !== null && !active && selectedEdges.length > 0;
                return (
                  <g
                    key={p.page_id}
                    className="wiki-graph-node"
                    opacity={dimmed ? 0.28 : 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelected(
                        active ? null : { kind: "page", id: p.page_id },
                      );
                    }}
                  >
                    <rect
                      x={pos.x}
                      y={pos.y}
                      width={nodeW}
                      height={NODE_H}
                      rx="9"
                      fill={
                        active ? "rgba(99,91,255,0.18)" : "rgba(99,91,255,0.08)"
                      }
                      stroke={
                        active ? "var(--color-violet)" : "rgba(99,91,255,0.45)"
                      }
                      strokeWidth={active ? "2" : "1"}
                    />
                    <text
                      x={pos.x + (compact ? 10 : 12)}
                      y={pos.y + 18}
                      fontSize={titleFont}
                      fill="#0a2540"
                      fontWeight="600"
                    >
                      {truncateToUnits(
                        p.title ?? "知识页（标题不可见）",
                        titleUnits,
                      )}
                    </text>
                    <text
                      x={pos.x + (compact ? 10 : 12)}
                      y={pos.y + 35}
                      fontSize={subFont}
                      fill="#5d6b7e"
                    >
                      知识页 · {p.visible_claims} 条可见
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
          <p className="muted wiki-graph-foot">
            共 {docs.length} 篇文档 · {pages.length} 个知识页 · {edges.length}{" "}
            条溯源关系 （图按当前权限过滤；
            {compact ? "点击节点查看详情" : "拖拽画布移动，点击节点查看详情"}）
          </p>
        </div>

        {selected ? (
          <aside className="card wiki-graph-detail" aria-label="节点详情">
            <div className="wiki-graph-detail-head">
              <span className="badge info">
                {selectedDoc ? "文档节点" : "知识页节点"}
              </span>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setSelected(null)}
              >
                关闭
              </button>
            </div>
            {selectedDoc ? (
              <>
                <h2>{selectedDoc.label}</h2>
                <p className="muted">
                  贡献 {selectedDoc.claim_count} 个可见知识点 ·{" "}
                  {selectedEdges.length} 个关联知识页
                </p>
                <Link
                  className="btn small"
                  href={`/documents/${encodeURIComponent(selectedDoc.doc_id)}`}
                >
                  打开文档详情 →
                </Link>
                <div className="wiki-graph-detail-list">
                  {selectedEdges.map((e) => {
                    const p = pageMap.get(e.page_id);
                    return (
                      <button
                        type="button"
                        key={e.page_id}
                        onClick={() =>
                          setSelected({ kind: "page", id: e.page_id })
                        }
                      >
                        <span>{p?.label ?? e.page_id}</span>
                        <span className="muted">{e.weight} 条引用</span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <h2>{selectedPage?.label}</h2>
                <p className="muted">
                  可见 {selectedPage?.visible_claims ?? 0} 条知识点 ·{" "}
                  {selectedEdges.length} 篇来源文档
                </p>
                <Link
                  className="btn small"
                  href={`/wiki?select=${encodeURIComponent(selectedPage?.page_id ?? "")}`}
                >
                  打开知识页 →
                </Link>
                <div className="wiki-graph-detail-list">
                  {selectedEdges.map((e) => {
                    const d = docMap.get(e.doc_id);
                    return (
                      <button
                        type="button"
                        key={e.doc_id}
                        onClick={() =>
                          setSelected({ kind: "doc", id: e.doc_id })
                        }
                      >
                        <span>{d?.label ?? e.doc_id}</span>
                        <span className="muted">{e.weight} 条引用</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function matches(value: string, query: string): boolean {
  return value.toLowerCase().includes(query);
}

function truncateToUnits(s: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of s) {
    const width = /[\u2e80-\u9fff\uf900-\ufaff]/.test(ch) ? 1.8 : 1;
    if (units + width > maxUnits) return `${out}…`;
    units += width;
    out += ch;
  }
  return s;
}
