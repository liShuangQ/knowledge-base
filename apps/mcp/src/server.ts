/**
 * 知识库 MCP Server（stdio，Model Context Protocol 官方 TypeScript SDK，MIT）。
 *
 * 设计取舍：
 * - 不复制 RAG/权限逻辑：所有工具都调用现有 API，复用用户 token、PDP、manifest 终审、
 *   claim 校验与反馈/评测链路；MCP 只是模型访问知识库的协议入口。
 * - 一人一 token：优先 KB_ACCESS_TOKEN；本地可用 KB_USERNAME/KB_PASSWORD 走 Keycloak
 *   密码模式并在 401 时刷新。生产建议为每个用户签发独立 token/API key。
 * - 个人知识空间：kb_add_note 以 Markdown 上传到默认空间，上传服务自动授予创建者
 *   owner allow（仅本人可见）；传入 space_id 时按空间权限继承。
 */
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { KbApiError, KbClient } from "./client.js";

function textResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  if (err instanceof KbApiError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: `知识库 API 错误（HTTP ${err.status}）：${err.message}`,
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `知识库 MCP 调用失败：${err instanceof Error ? err.message : String(err)}`,
      },
    ],
  };
}

function wrap<T>(fn: (args: T) => Promise<unknown>) {
  return async (args: T) => {
    try {
      return textResult(await fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

export function createKbServer(client: KbClient): McpServer {
  const server = new McpServer({
    name: "knowledge-base",
    version: "0.1.0",
  });

  server.registerTool(
    "kb_ask",
    {
      title: "知识库可信问答",
      description:
        "在用户有权限的知识库内容中检索并回答。返回已验证答案、逐条 claim 引用、证据（doc/version/chunk/block/摘录）、缺口与冲突、query_id/answer_hash（可用于 kb_feedback）。所有引用均来自原文证据，不把 Wiki 当事实来源。",
      inputSchema: {
        question: z.string().min(2).max(500),
        as_of: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("业务有效时间 YYYY-MM-DD；按文档生效时间过滤"),
        domain: z.string().min(1).max(255).optional(),
        space_id: z.string().min(1).max(64).optional(),
        tags: z.array(z.string().min(1).max(64)).max(20).optional(),
        source_type: z.string().min(1).max(64).optional(),
        authority_level: z
          .enum(["normal", "official", "authoritative"])
          .optional(),
        strategy: z.enum(["auto", "keyword", "semantic"]).optional(),
        include_wiki: z.boolean().optional(),
      },
    },
    wrap(async (args) => client.ask(args)),
  );

  server.registerTool(
    "kb_search_documents",
    {
      title: "搜索知识库文档",
      description:
        "按关键词搜索当前用户可见的文档（返回文档元数据，不返回全文）。与问答链路共享同一套 ACL/manifest/PDP 安全结构。",
      inputSchema: {
        q: z.string().min(2).max(255),
        space_id: z.string().min(1).max(64).optional(),
        domain: z.string().min(1).max(255).optional(),
        tag: z.string().min(1).max(32).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    wrap(async (args) => client.searchDocuments(args)),
  );

  server.registerTool(
    "kb_list_spaces",
    {
      title: "列出可见空间",
      description:
        "列出当前用户可见的知识库空间（用于 kb_ask 的 space_id 筛选）。",
      inputSchema: {},
    },
    wrap(async () => client.listSpaces()),
  );

  server.registerTool(
    "kb_whoami",
    {
      title: "当前知识库身份",
      description:
        "返回当前 token 对应的租户、主体、组与角色（服务端解析结果）。",
      inputSchema: {},
    },
    wrap(async () => client.me()),
  );

  server.registerTool(
    "kb_feedback",
    {
      title: "提交答案反馈",
      description:
        "对一次 kb_ask 的结果提交反馈（helpful / not_helpful / outdated）。必须使用该次回答返回的 query_id、answer_hash 与 evidence_ids；反馈只进待审核队列，不直接改知识。",
      inputSchema: {
        query_id: z.string().min(3).max(80),
        answer_hash: z.string().regex(/^[0-9a-f]{64}$/),
        feedback_type: z.enum(["helpful", "not_helpful", "outdated"]),
        evidence_ids: z.array(z.string().min(3).max(80)).max(20).optional(),
        question_summary: z.string().max(64).optional(),
      },
    },
    wrap(async (args) => client.submitFeedback(args)),
  );

  server.registerTool(
    "kb_triage_feedback",
    {
      title: "反馈分诊/纠正入库（管理员）",
      description:
        "管理员对反馈执行 resolve / dismiss / promote_to_eval。promote_to_eval 会把确认有误的反馈写入「反馈纠正入库」评测集；不传 gold_evidence 时自动复用该反馈仍有效的原文证据。服务端强制 kb-admin 权限。",
      inputSchema: {
        feedback_id: z.string().min(3).max(80),
        action: z.enum(["resolve", "dismiss", "promote_to_eval"]),
        note: z.string().max(500).optional(),
        case: z.record(z.string(), z.unknown()).optional(),
      },
    },
    wrap(async (args) =>
      client.triageFeedback(args.feedback_id, {
        action: args.action,
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.case !== undefined ? { case: args.case } : {}),
      }),
    ),
  );

  server.registerTool(
    "kb_add_note",
    {
      title: "写入个人知识笔记",
      description:
        "把一段 Markdown 笔记上传到知识库，经过扫描→解析→索引后可用于问答。默认空间下上传服务会自动授予创建者 owner allow，即仅本人可见的个人知识；传入 space_id 时按空间权限继承。",
      inputSchema: {
        title: z.string().min(1).max(120),
        content: z.string().min(1).max(100_000),
        doc_id: z.string().min(3).max(255).optional(),
        space_id: z.string().min(1).max(64).optional(),
      },
    },
    wrap(async (args) => client.addNote(args)),
  );

  return server;
}

export function clientFromEnv(): KbClient {
  return new KbClient({
    apiUrl: process.env["KB_API_URL"] ?? "http://localhost:8080",
    accessToken: process.env["KB_ACCESS_TOKEN"] || undefined,
    username: process.env["KB_USERNAME"] || undefined,
    password: process.env["KB_PASSWORD"] || undefined,
    keycloakUrl: process.env["KB_KEYCLOAK_URL"] || undefined,
    keycloakRealm: process.env["KB_KEYCLOAK_REALM"] || undefined,
  });
}

async function main(): Promise<void> {
  const server = createKbServer(clientFromEnv());
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdio 协议占用 stdout；日志只能走 stderr
  console.error("[kb-mcp] ready (stdio)");
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error("[kb-mcp] failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
