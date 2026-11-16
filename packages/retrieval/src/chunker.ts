/**
 * 结构感知切块（设计 §4.5）：
 * - 以标题/段落/列表/表格/幻灯片等语义边界为主，字符长度只作约束
 * - small-to-big：child（段落/行组）负责召回，parent（章节聚合）负责完整语义
 * - 表格按「表头 + 单位（含在表头单元格）+ 行组 + 表题」组织；行组 child 复述表头
 *   保证单行可独立召回；跨页延续表按 table_id 归并
 * - 保留章节路径/页码/bbox/table_ref/block_ids 作为证据定位
 * - header/footer 为模板噪音，不进入检索 chunk（仍保留在 IR）
 * - 确定性：同一 IR + 同一 meta 必产出同一 chunk 序列与同一 chunk_hash
 */
import { createHash } from "node:crypto";
import { CHUNKER_VERSION } from "./pipelineVersion.js";
import type { Contextualizer } from "./contextualizer.js";

export interface IrBlock {
  block_id: string;
  type: string;
  text: string;
  section_path?: string[] | null;
  heading_level?: number | null;
  page?: number | null;
  bbox?: number[] | null;
  table_ref?: TableRef | null;
  image_ref?: string | null;
  language?: string | null;
  confidence: number;
  provenance: string;
}

export interface TableRef {
  table_id: string;
  row: number;
  columns?: string[] | null;
  [k: string]: unknown;
}

export interface ChunkMeta {
  versionId: string;
  docTitle: string;
  domain?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  language?: string | null;
}

export interface Chunk {
  chunkId: string;
  parentChunkId: string | null;
  role: "child" | "parent";
  kind: string;
  text: string;
  contextPrefix: string;
  indexText: string;
  chunkHash: string;
  sectionPath: string[];
  blockIds: string[];
  page: number | null;
  bbox: number[] | null;
  tableRef: TableRef | null;
  provenance: string;
}

export interface ChunkerOptions {
  /** child 文本上限（字符）；语义边界优先，超长再按句读切 */
  childMaxChars?: number;
  /** parent 聚合上限（字符）；超限顺序切分为 parent-2/3…（链式前缀） */
  parentMaxChars?: number;
  /** 表格行组大小（行/child） */
  tableRowGroup?: number;
}

const DEFAULTS = {
  childMaxChars: 600,
  parentMaxChars: 1600,
  tableRowGroup: 6,
};

/** 确定性文档切块入口 */
export function chunkDocument(
  blocks: IrBlock[],
  meta: ChunkMeta,
  contextualizer: Contextualizer,
  opts: ChunkerOptions = {},
): Chunk[] {
  const cfg = { ...DEFAULTS, ...opts };
  const seq = new ChunkIdSeq(chunkIdStem(meta.versionId));
  const chunks: Chunk[] = [];

  // 1) 预处理：剔除模板噪音；剩余块按 IR 顺序分组为 section / table 语义单元
  const body = blocks.filter((b) => b.type !== "header" && b.type !== "footer");
  const units = groupUnits(body, cfg);

  for (const unit of units) {
    const sectionPath = unit.sectionPath;
    const prefix = contextualizer.prefix({
      docTitle: meta.docTitle,
      sectionPath,
      domain: meta.domain,
      effectiveFrom: meta.effectiveFrom,
      effectiveTo: meta.effectiveTo,
    });
    if (unit.kind === "table") {
      chunks.push(...chunkTable(unit, prefix, seq, cfg));
    } else {
      chunks.push(...chunkSection(unit, prefix, seq, cfg));
    }
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// 语义单元划分
// ---------------------------------------------------------------------------

type Unit =
  | { kind: "section"; sectionPath: string[]; blocks: IrBlock[] }
  | {
      kind: "table";
      sectionPath: string[];
      tableId: string | null;
      header: IrBlock | null;
      columns: string[];
      rows: IrBlock[];
      caption: IrBlock | null;
    };

const TEXT_CHILD_TYPES = new Set([
  "paragraph",
  "list_item",
  "code_block",
  "footnote",
  "annotation",
  "figure_caption",
  "image",
]);

function currentPath(b: IrBlock, fallback: string[]): string[] {
  return b.section_path?.filter((s) => s.trim()) ?? fallback;
}

function groupUnits(blocks: IrBlock[], cfg: { tableRowGroup: number }): Unit[] {
  const units: Unit[] = [];
  let section: {
    kind: "section";
    sectionPath: string[];
    blocks: IrBlock[];
  } | null = null;
  let path: string[] = [];

  const flushSection = () => {
    if (section && section.blocks.length > 0) units.push(section);
    section = null;
  };

  for (const b of blocks) {
    if (b.type === "heading") {
      // 标题开启新章节（章节路径以 IR 的 section_path 为准，标题块文本兜底）
      flushSection();
      const nextPath = currentPath(b, [b.text.trim()]).length
        ? currentPath(b, [b.text.trim()])
        : [b.text.trim()];
      path = nextPath;
      section = { kind: "section", sectionPath: path, blocks: [b] };
      continue;
    }
    if (b.type === "table" || b.type === "table_row") {
      const tableId = b.table_ref?.table_id ?? null;
      const last = units[units.length - 1];
      const contd =
        b.type === "table_row" &&
        last !== undefined &&
        last.kind === "table" &&
        tableId !== null &&
        last.tableId === tableId;
      if (contd) {
        // 同表延续行（跨页表保留延续关系）
        (last as Extract<Unit, { kind: "table" }>).rows.push(b);
        continue;
      }
      // 新表（或无 table_ref 可归并的孤立行）：先收束当前 section
      const secPath = section?.sectionPath ?? currentPath(b, path);
      if (section) {
        if (section.blocks.length > 0) units.push(section);
        section = null;
      }
      units.push({
        kind: "table",
        sectionPath: secPath,
        tableId,
        header: b.type === "table" ? b : null,
        columns: b.table_ref?.columns?.map((c) => String(c)) ?? [],
        rows: b.type === "table_row" ? [b] : [],
        caption: null,
      });
      continue;
    }
    if (b.type === "figure_caption") {
      const last = units[units.length - 1];
      if (last && last.kind === "table" && !last.caption) {
        last.caption = b;
        continue;
      }
    }
    if (TEXT_CHILD_TYPES.has(b.type)) {
      if (!section) {
        section = {
          kind: "section",
          sectionPath: currentPath(b, path),
          blocks: [],
        };
      }
      section.blocks.push(b);
      continue;
    }
    // 未知类型：按文本处理（fail open 于块类型、fail closed 于空文本）
    if (b.text.trim()) {
      if (!section) {
        section = {
          kind: "section",
          sectionPath: currentPath(b, path),
          blocks: [],
        };
      }
      section.blocks.push(b);
    }
  }
  flushSection();
  // cfg.tableRowGroup 在 chunkTable 使用；此处保留参数以备行组预聚合
  void cfg;
  return units;
}

// ---------------------------------------------------------------------------
// 章节切块：parent 聚合 + child 逐块
// ---------------------------------------------------------------------------

function chunkSection(
  unit: Extract<Unit, { kind: "section" }>,
  prefix: string,
  seq: ChunkIdSeq,
  cfg: { childMaxChars: number; parentMaxChars: number },
): Chunk[] {
  const out: Chunk[] = [];
  const childTexts: { text: string; blocks: IrBlock[] }[] = [];

  for (const b of unit.blocks) {
    if (b.type === "heading") {
      childTexts.push({ text: b.text.trim(), blocks: [b] });
      continue;
    }
    const text = b.text.trim();
    if (!text) continue;
    if (text.length <= cfg.childMaxChars) {
      childTexts.push({ text, blocks: [b] });
    } else {
      for (const part of splitLongText(text, cfg.childMaxChars)) {
        childTexts.push({ text: part, blocks: [b] });
      }
    }
  }
  if (childTexts.length === 0) return out;

  // parent：章节全文聚合，超限顺序切分（链式 parent-p2/p3…）
  const parentGroups: { text: string; blocks: IrBlock[] }[] = [];
  let buf: string[] = [];
  let bufBlocks: IrBlock[] = [];
  for (const c of childTexts) {
    const merged = [...buf, c.text].join("\n");
    if (buf.length > 0 && merged.length > cfg.parentMaxChars) {
      parentGroups.push({ text: buf.join("\n"), blocks: bufBlocks });
      buf = [];
      bufBlocks = [];
    }
    buf.push(c.text);
    bufBlocks.push(...c.blocks);
  }
  if (buf.length > 0)
    parentGroups.push({ text: buf.join("\n"), blocks: bufBlocks });

  const parentIds: string[] = [];
  const parents: Chunk[] = parentGroups.map((g) => {
    const id = seq.next();
    parentIds.push(id);
    return makeChunk({
      chunkId: id,
      parentChunkId: null,
      role: "parent",
      kind: "section",
      text: g.text,
      prefix,
      blocks: g.blocks,
      sectionPath: unit.sectionPath,
    });
  });

  // child 挂到覆盖其 block 的 parent（确定性：按 block_id 首次出现位置）
  for (const c of childTexts) {
    const owner = parentGroups.findIndex((g) =>
      g.blocks.some((b) => b.block_id === c.blocks[0]!.block_id),
    );
    const parentId = owner >= 0 ? parentIds[owner]! : (parentIds[0] ?? null);
    out.push(
      makeChunk({
        chunkId: seq.next(),
        parentChunkId: parentId,
        role: "child",
        kind: kindOf(c.blocks[0]!),
        text: c.text,
        prefix,
        blocks: c.blocks,
        sectionPath: unit.sectionPath,
      }),
    );
  }
  out.unshift(...parents);
  return out;
}

// ---------------------------------------------------------------------------
// 表格切块：parent = 表头+表题；child = 行组（复述表头）
// ---------------------------------------------------------------------------

function chunkTable(
  unit: Extract<Unit, { kind: "table" }>,
  prefix: string,
  seq: ChunkIdSeq,
  cfg: { tableRowGroup: number },
): Chunk[] {
  const out: Chunk[] = [];
  const headerLine = unit.columns.length
    ? unit.columns.join(" | ")
    : (unit.header?.text.trim() ?? "");
  const parentBlocks = [unit.header, unit.caption].filter(
    (b): b is IrBlock => b !== null,
  );
  const parentText = [
    unit.header ? `表头: ${headerLine || unit.header.text.trim()}` : "",
    unit.caption ? `表题: ${unit.caption.text.trim()}` : "",
    unit.header ? `数据行数: ${unit.rows.length}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const parentId = unit.rows.length > 0 || unit.header ? seq.next() : null;
  if (parentId) {
    out.push(
      makeChunk({
        chunkId: parentId,
        parentChunkId: null,
        role: "parent",
        kind: "table",
        text: parentText || "(空表)",
        prefix,
        blocks: parentBlocks.length ? parentBlocks : unit.rows.slice(0, 1),
        sectionPath: unit.sectionPath,
      }),
    );
  }

  for (let i = 0; i < unit.rows.length; i += cfg.tableRowGroup) {
    const group = unit.rows.slice(i, i + cfg.tableRowGroup);
    const text = [headerLine, ...group.map((r) => r.text.trim())]
      .filter(Boolean)
      .join("\n");
    const first = group[0]!;
    out.push(
      makeChunk({
        chunkId: seq.next(),
        parentChunkId: parentId,
        role: "child",
        kind: "table_row_group",
        text,
        prefix,
        blocks: group,
        sectionPath: unit.sectionPath,
        tableRef: first.table_ref
          ? {
              ...first.table_ref,
              row_start: first.table_ref.row,
              row_end:
                group[group.length - 1]!.table_ref?.row ?? first.table_ref.row,
            }
          : null,
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

class ChunkIdSeq {
  private n = 0;
  constructor(private readonly stem: string = "chk") {}
  next(): string {
    this.n += 1;
    return `${this.stem}-${String(this.n).padStart(4, "0")}`;
  }
}

export function chunkIdStem(versionId: string): string {
  return `chk:${versionId.replace(/^ver:/, "").slice(0, 24)}`;
}

function kindOf(b: IrBlock): string {
  return b.type;
}

function makeChunk(input: {
  chunkId: string;
  parentChunkId: string | null;
  role: "child" | "parent";
  kind: string;
  text: string;
  prefix: string;
  blocks: IrBlock[];
  sectionPath: string[];
  tableRef?: TableRef | null;
}): Chunk {
  const first = input.blocks[0];
  const indexText = `${input.prefix}\n${input.text}`;
  return {
    chunkId: input.chunkId,
    parentChunkId: input.parentChunkId,
    role: input.role,
    kind: input.kind,
    text: input.text,
    contextPrefix: input.prefix,
    indexText,
    chunkHash: hashChunk(
      indexText,
      input.blocks.map((b) => b.block_id),
    ),
    sectionPath: input.sectionPath,
    blockIds: input.blocks.map((b) => b.block_id),
    page: first?.page ?? null,
    bbox: first?.bbox ?? null,
    tableRef: input.tableRef ?? first?.table_ref ?? null,
    provenance: first?.provenance ?? "extracted",
  };
}

function hashChunk(indexText: string, blockIds: string[]): string {
  return (
    "sha256:" +
    createHash("sha256")
      .update(indexText, "utf8")
      .update("\x00")
      .update(blockIds.join(","))
      .digest("hex")
  );
}

/** 超长文本确定性切分：句读（。！？；.!?; 与换行）优先，硬截断兜底 */
export function splitLongText(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = -1;
    for (const sep of ["\n", "。", "！", "？", "；", ". ", "! ", "? ", "; "]) {
      const idx = window.lastIndexOf(sep);
      if (idx > maxChars * 0.4) {
        cut = Math.max(cut, idx + sep.length);
      }
    }
    if (cut <= 0) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter((p) => p.length > 0);
}

export { CHUNKER_VERSION };
