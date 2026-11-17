/**
 * 安全 Markdown 子集渲染（Step 7 安全渲染要求）：
 * - 输出全部为 React 元素/文本节点——**没有 dangerouslySetInnerHTML**，
 *   脚本/事件属性/危险标签在构造上不可能出现
 * - 不支持任何图片（含远程图），未批准远程资源无从谈起
 * - 链接仅允许 http/https，并在链接后显示目标地址
 * - 支持子集：标题、无序/有序列表、代码块、粗体/斜体/行内代码、链接、段落
 */
import type { ReactNode } from "react";

type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; href: string; label: string };

function parseInline(src: string): Inline[] {
  // 顺序无关紧要的贪心扫描：`code` → **strong** → *em* → [label](url)
  const out: Inline[] = [];
  let buf = "";
  let i = 0;
  const pushText = () => {
    if (buf) {
      out.push({ kind: "text", text: buf });
      buf = "";
    }
  };
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^`([^`\n]+)`/))) {
      pushText();
      out.push({ kind: "code", text: m[1]! });
      i += m[0].length;
    } else if ((m = rest.match(/^\*\*([^*\n]+)\*\*/))) {
      pushText();
      out.push({ kind: "strong", children: [{ kind: "text", text: m[1]! }] });
      i += m[0].length;
    } else if ((m = rest.match(/^\*([^*\n]+)\*/))) {
      pushText();
      out.push({ kind: "em", children: [{ kind: "text", text: m[1]! }] });
      i += m[0].length;
    } else if ((m = rest.match(/^\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/))) {
      pushText();
      out.push({ kind: "link", href: m[2]!, label: m[1] || m[2]! });
      i += m[0].length;
    } else {
      buf += src[i]!;
      i += 1;
    }
  }
  pushText();
  return out;
}

function renderInline(nodes: Inline[], keyPrefix: string): ReactNode[] {
  return nodes.map((n, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (n.kind) {
      case "text":
        return <span key={key}>{n.text}</span>;
      case "code":
        return (
          <code className="md-code" key={key}>
            {n.text}
          </code>
        );
      case "strong":
        return <strong key={key}>{renderInline(n.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(n.children, key)}</em>;
      case "link":
        return (
          <a key={key} href={n.href} rel="noreferrer noopener" target="_blank">
            {n.label}
            <span className="md-link-target">（{n.href}）</span>
          </a>
        );
    }
  });
}

/** 安全渲染：空白文本 → null；其余按块级子集渲染 */
export function SafeMarkdown({ text }: { text: string | null | undefined }) {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let listItems: { ordered: boolean; text: string }[] = [];
  let codeLines: string[] | null = null;
  let key = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const inline = parseInline(paragraph.join("\n"));
    blocks.push(<p key={`p-${key++}`}>{renderInline(inline, `p${key}`)}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (listItems.length === 0) return;
    const ordered = listItems[0]!.ordered;
    const items = listItems.map((it, idx) => (
      <li key={`li-${key}-${idx}`}>
        {renderInline(parseInline(it.text), `l${key}-${idx}`)}
      </li>
    ));
    blocks.push(
      ordered ? (
        <ol key={`ol-${key++}`}>{items}</ol>
      ) : (
        <ul key={`ul-${key++}`}>{items}</ul>
      ),
    );
    listItems = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (codeLines !== null) {
      if (line.trim() === "```") {
        blocks.push(
          <pre className="md-pre" key={`pre-${key++}`}>
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        codeLines = null;
      } else {
        codeLines.push(raw);
      }
      continue;
    }
    if (line.trim() === "```") {
      flushParagraph();
      flushList();
      codeLines = [];
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]!.length;
      const content = renderInline(parseInline(heading[2]!), `h${key}`);
      const cls = `md-h${level}`;
      blocks.push(
        level === 1 ? (
          <h3 className={cls} key={`h-${key++}`}>
            {content}
          </h3>
        ) : level === 2 ? (
          <h4 className={cls} key={`h-${key++}`}>
            {content}
          </h4>
        ) : (
          <h5 className={cls} key={`h-${key++}`}>
            {content}
          </h5>
        ),
      );
      continue;
    }
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      flushParagraph();
      listItems.push({ ordered: false, text: ul[1]! });
      continue;
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      flushParagraph();
      listItems.push({ ordered: true, text: ol[1]! });
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (codeLines !== null) {
    blocks.push(
      <pre className="md-pre" key={`pre-${key++}`}>
        <code>{codeLines.join("\n")}</code>
      </pre>,
    );
  }
  flushParagraph();
  flushList();
  return <div className="md">{blocks}</div>;
}
