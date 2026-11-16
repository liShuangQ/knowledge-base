# 企业级知识库（试点基线）

可信 RAG、有界 Agentic RAG 与 LLM Wiki 的企业级知识库试点工程：多格式安全摄入、混合检索、
原文级引用、租户/ACL 权限隔离、可失效的派生知识层、有界 Agent 与评测门禁。

## 文档入口

| 文档 | 作用 |
|---|---|
| [`doc/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md`](doc/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md) | 架构设计（技术评审稿 v2.0，已冻结） |
| [`doc/企业级知识库_可运行实施计划与AI任务包.md`](doc/企业级知识库_可运行实施计划与AI任务包.md) | 实施计划；**§1 进度总表是唯一进度权威** |
| [`AGENTS.md`](AGENTS.md) | AI 执行协议（每次会话必读） |
| [`docs/adr/0001-stack-and-scope.md`](docs/adr/0001-stack-and-scope.md) | ADR-0001：技术选型与本期范围冻结 |
| [`docs/contracts/README.md`](docs/contracts/README.md) | 契约优先原则与契约清单 |

## 当前进度

```bash
python3 scripts/next_step.py     # 只读输出当前应执行的 Step（与计划 §1 表核对）
python3 scripts/verify_step0.py  # Step 0 骨架自检
```

进度只记录在实施计划 §1 进度总表；「人工签收」列只能由负责人修改。

## 技术基线

pnpm workspace monorepo；Node.js + TypeScript + Fastify + Zod（API/检索/Agent）、
Python 解析 Worker、Next.js Web；PostgreSQL（元数据/outbox 队列）、OpenSearch + 中文分析器
（混合检索）、MinIO（不可变原文）、本地 Keycloak（测试 IdP）；OpenAI 兼容模型接入。
详见 ADR-0001。

## 开发状态

当前为 **Step 0（工程骨架与文档冻结）**：无业务代码，无运行时依赖。
基础设施（Docker Compose：PostgreSQL / OpenSearch / MinIO）、数据库迁移与 API 骨架自 Step 1 起提供；
Makefile 中相关目标当前为占位并显式失败（fail closed），不会伪造成功。
