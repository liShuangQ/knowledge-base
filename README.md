# 企业级知识库（试点基线）

可信 RAG、有界 Agentic RAG 与 LLM Wiki 的企业级知识库试点工程：多格式安全摄入、混合检索、
原文级引用、租户/ACL 权限隔离、可失效的派生知识层、有界 Agent、评测门禁与可观测/可恢复运维基线。

## 快速开始

```bash
cp .env.example .env && pnpm install   # 按需在 .env 填真实模型网关（可全部留 mock 离线跑）
make up && make health && make migrate # 一条命令起全栈
```

- **Web**：<http://localhost:3300>（本地测试账号 alice/bob/carol/erin/admin，密码 `<用户名>-local-dev`）
- **API**：<http://localhost:8080/healthz>；指标：<http://localhost:8080/metrics>；
  看板：管理员登录后 `GET /admin/telemetry/dashboard`
- 常用验收：`make test`（全量回归）、`make eval-ci && make eval-security`（合并门禁）、
  `make eval-baseline`（真实模型质量基线，报告 `docs/eval/baseline.md`）、
  `make perf-smoke`（k6 压测）、`make backup-restore-check`（备份恢复演练）、`make security-check`

## 文档入口

| 文档                                                                                                                                | 作用                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [`doc/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md`](doc/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md)      | 架构设计（技术评审稿 v2.0，已冻结）                                         |
| [`doc/企业级知识库_可运行实施计划与AI任务包.md`](doc/企业级知识库_可运行实施计划与AI任务包.md)                                      | 实施计划；**§1 进度总表是唯一进度权威**                                     |
| [`AGENTS.md`](AGENTS.md)                                                                                                            | AI 执行协议（每次会话必读）                                                 |
| [`docs/html/`](docs/html/index.html)                                                                                                | **工程实录文档集**（总览 + 每个 Step 一篇详解 + 科普版；面向零基础读者）    |
| [`docs/adr/`](docs/adr/0001-stack-and-scope.md)                                                                                     | 架构决策记录（选型与范围冻结、对象存储 RustFS、Web 完整版、全 Step 完整版） |
| [`docs/eval/baseline.md`](docs/eval/baseline.md)                                                                                    | 真实质量基线报告（Step 11 起，含版本与消融）                                |
| [`docs/runbooks/local-development.md`](docs/runbooks/local-development.md)                                                          | 本地开发手册                                                                |
| [`docs/runbooks/backup-restore.md`](docs/runbooks/backup-restore.md)                                                                | 备份与恢复（含演练与灾难恢复步骤）                                          |
| [`docs/runbooks/bluegreen-rollback.md`](docs/runbooks/bluegreen-rollback.md)                                                        | 蓝绿索引重建 / 代际回滚 / 模型与 prompt 配置回退                            |
| [`docs/runbooks/security-audit.md`](docs/runbooks/security-audit.md) / [`security-incident.md`](docs/runbooks/security-incident.md) | 安全审计矩阵与应急响应                                                      |

## 架构一页纸

```text
Web(Next.js BFF) ─► API(Fastify) ─► 五道授权的查询链路 ─► 答案=已验证 claims+引用
   │                    │                (检索预过滤→manifest 终审→PDP→证据授权→输出校验)
   │                    ├─► 摄入：上传→隔离扫描(ClamAV)→Python Worker 解析(DocumentIR)
   │                    │        →质量门禁→切块/嵌入→索引代际(蓝绿)→可见性发布
   │                    ├─► LLM Wiki：发布后异步编译 claim（血缘/失效/claim 级 ACL）
   │                    ├─► 有界 Agent：自研 Harness（预算预占/工具授权/降级收尾）
   │                    └─► 可观测：/metrics(Prometheus 文本) + 管理端 trace 树/看板
   PostgreSQL(权威元数据/outbox 队列)   RustFS(不可变原文)   OpenSearch(BM25+向量,可重建)
   Keycloak(测试 IdP)                  模型网关(OpenAI 兼容: 生成/嵌入/Wiki/Agent)
```

- **权限不交给模型**：所有授权由服务端确定性 ACL/PDP 执行；未授权内容不进上下文、日志、trace、SSE、缓存。
- **答案可信**：每个 claim 携带可打开的原文引用（页码/bbox/块）；数值/编号必须被证据覆盖，注入模式确定性删除。
- **派生知识可失效**：Wiki claim 记录来源血缘，来源更新/删除/撤权立即失效。
- **一切可回归**：126 条种子评测 + 安全硬门禁（泄露=0/注入=0/引用可打开/撤权删除闭环）并入 CI。

## 技术基线（ADR-0001 冻结）

pnpm workspace monorepo；Node.js 26 + TypeScript + Fastify 5 + Zod 4（API/检索/Agent）、
Python 3.12 解析 Worker、Next.js Web；PostgreSQL（元数据/outbox 队列）、OpenSearch 2.17 +
smartcn 中文分析器（BM25+kNN 混合检索、索引代际）、RustFS（S3 兼容对象存储，ADR-0002）、
本地 Keycloak（测试 IdP；生产替换企业 OIDC）、ClamAV 隔离扫描、OpenAI 兼容模型网关
（生成/嵌入/Wiki 编译/Agent 四路独立配置，缺配置 fail closed 不降级冒充）、
k6 压测 + trivy/pnpm-audit 安全检查。镜像：node:26-alpine 多阶段构建、non-root（USER node）；pnpm 9.15.0 显式安装（Node 26 不再自带 Corepack）。

## 部署说明（试点拓扑）

1. `make up`（docker compose：PG/OpenSearch/RustFS/Keycloak/ClamAV/Worker/API/Web 八服务）；
2. `make migrate`（幂等 SQL 迁移）；
3. 模型接入：`.env` 配 `GENERATION_*` / `EMBEDDING_*` / `WIKI_COMPILER_*` / `AGENT_*`
   （OpenAI 兼容网关）；不配则全链路用确定性 mock（可离线开发，评测基线会明确标注）；
4. 换嵌入模型 = 换管线指纹：执行蓝绿重建（`reindex:env --force`），见 runbook；
5. 生产化差异：IdP 换企业 OIDC、对象存储换 S3、密钥管理、多副本部署（安全查询缓存需共享或粘性）、
   正式评测集与渗透测试——见「已知限制」。

## 故障处理速查

| 症状                                  | 首查                                         | 参考                     |
| ------------------------------------- | -------------------------------------------- | ------------------------ |
| 查询全部拒答 `generation_unavailable` | 生成网关可达性/凭据（fail closed）           | bluegreen-rollback.md §3 |
| 索引任务失败「管线指纹已变更」        | 嵌入配置被换过 → 蓝绿重建                    | bluegreen-rollback.md §1 |
| 检索结果与 PG 不一致                  | `make reconcile` 对账                        | local-development.md     |
| 某用户突然看不到某文档                | 撤权/删除传播（预期行为）；审计日志核对      | security-audit.md        |
| 嵌入批量超时                          | 慢网关参数 `EMBEDDING_TIMEOUT_MS/BATCH_SIZE` | bluegreen-rollback.md §3 |
| 容器 OOM/退出                         | `docker stats`；OpenSearch 内存参数          | compose 注释             |
| 需要回滚索引/模型                     | 代际回滚 + .env 回退                         | bluegreen-rollback.md §2 |

## 已知限制（试点边界，不宣称生产就绪）

- 未接真实企业 IdP / 生产 ACL 同步 / 源系统连接器；测试身份来自本地 Keycloak realm；
- 评测集为 fixture 级 126 条（ADR-0004），300–800 条业务专家标注集、LLM-as-Judge 校准属生产就绪工作；
- 单实例语义：安全查询缓存为进程内 LRU；多副本需共享缓存或粘性路由；
- 安全审计为单表追加-only（防篡改导出/WORM 属生产基线）；注入防线为确定性模式集（非完整语义边界）；
- CI 在本地等价执行（`make ci`）；远端 CI/发布流水线未配置；
- 回答正确性判定为确定性 judge（数值边界 + CJK bigram），非人工/LLM 评审；
- ClamAV 官方镜像仅 amd64（arm64 经 Rosetta）；python:3.12-slim 构建镜像同；
- 未做多活/跨区域容灾/等保合规认证/渗透测试。

## 试点验收清单（M5）

- [x] 一条命令启动全部依赖（`make up` / `make health` 八服务 healthy）
- [x] 完整格式集上传→隔离扫描→解析→质检→索引→发布（Step 3–5）
- [x] 混合检索 + 原文级引用问答；越权/撤权/删除/注入零泄露（Step 6–8 专项套件 + Step 11 安全评测）
- [x] Wiki claim 血缘与失效；有界 Agent 多步补证与预算降级（Step 9–10）
- [x] 评测门禁与真实质量基线（`make eval-ci/eval-security/eval-baseline`；报告落档）
- [x] Trace/指标/看板、k6 压测报告、备份恢复演练、蓝绿与回滚 runbook、依赖审计（Step 12）
- [ ] 生产化事项（见「已知限制」；由生产就绪计划承接）

## 当前进度

```bash
python3 scripts/next_step.py     # 只读输出当前应执行的 Step（与计划 §1 表核对）
```

进度只记录在实施计划 §1 进度总表；「人工签收」列只能由负责人修改。
