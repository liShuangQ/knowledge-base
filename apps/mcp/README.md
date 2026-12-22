# 知识库 MCP Server（stdio）

把现有知识库以 **Model Context Protocol（MCP）** 暴露给模型客户端（Codex、Claude Desktop 等）。
所有工具都调用现有 API，复用用户身份、PDP、manifest 终审、claim 校验、反馈队列与评测入库；
MCP 不复制也不绕过任何安全边界。

## 依赖与许可证

- `@modelcontextprotocol/sdk`：MIT License（MCP 官方 TypeScript SDK）
- `zod`：MIT License

## 启动

```bash
pnpm install
pnpm --filter @kb/mcp run build
```

在 MCP 客户端配置中加入（示例）：

```json
{
  "mcpServers": {
    "knowledge-base": {
      "command": "node",
      "args": ["/absolute/path/to/knowledge-base/apps/mcp/dist/server.js"],
      "env": {
        "KB_API_URL": "http://localhost:8080",
        "KB_ACCESS_TOKEN": "<当前用户的 Keycloak access token>"
      }
    }
  }
}
```

本地开发也可用 `KB_USERNAME` / `KB_PASSWORD`（默认 Keycloak `http://localhost:8081`、realm `kb-local`），
服务会在 401 时自动刷新 token。生产环境建议为每个用户签发独立 token / API key，不要把共享管理员凭据写进配置。

## 工具

| 工具                  | 作用                                                                                                    | 权限                         |
| --------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `kb_ask`              | 可信问答：返回已验证答案、claims、证据（doc/version/chunk/block/摘录）、缺口/冲突、query_id/answer_hash | 当前用户可见面（服务端 PDP） |
| `kb_search_documents` | 按关键词搜索可见文档（不返回全文）                                                                      | 当前用户可见面               |
| `kb_list_spaces`      | 列出可见空间（用于 `kb_ask.space_id` 筛选）                                                             | 当前用户可见面               |
| `kb_whoami`           | 返回服务端解析的租户/主体/组/角色                                                                       | 当前 token                   |
| `kb_feedback`         | 对一次 `kb_ask` 提交 helpful / not_helpful / outdated 反馈                                              | 只能反馈自己的 query         |
| `kb_triage_feedback`  | 管理员分诊反馈；`promote_to_eval` 将确认有误的反馈写入「反馈纠正入库」评测集                            | 服务端强制 `kb-admin`        |
| `kb_add_note`         | 写入 Markdown 个人知识笔记；默认空间下自动 owner allow（仅本人可见）                                    | 上传权限 / 空间写权限        |

## 个人知识空间说明

`kb_add_note` 通过现有 `POST /documents` 上传 Markdown：上传服务会为创建者写入 owner allow，
因此在默认空间下笔记天然是“仅本人可见”的个人知识；经过扫描→解析→索引发布后，
同一用户可用 `kb_ask` 检索到。若传入 `space_id`，则按目标空间权限继承。

## 安全红线

- 工具参数中的身份字段（tenant/principal/roles 等）不存在，身份完全来自 token；
- 模型不能指定 evidence_id 或绕过校验，`kb_ask` 返回的每条 claim 都已通过证据覆盖校验；
- 反馈与分诊不保存问题/答案原文，审计只记 id/动作/用例 id。
