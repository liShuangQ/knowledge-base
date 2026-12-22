# ADR-0001：技术选型与本期范围冻结

- **状态**：已接受（2026-11-16，Step 0）；对象存储一项已被 [ADR-0002](0002-object-storage-rustfs.md) 修订（MinIO → RustFS）；运行时与依赖主版本已被 [ADR-0011](0011-p0-runtime-dependency-upgrade.md) 更新（不换栈）
- **决策依据**：架构设计 v2.0（技术评审稿冻结）与实施计划 §3「技术基线」
- **影响范围**：全部后续 Step；业务代码开始依赖后不得换栈

## 背景

本仓库从空工作区开始，按实施计划分 13 个主 Step 构建企业级知识库试点基线。
为避免执行型 AI 在后续会话中自行改架构，技术选型与本期边界在此冻结为仓库事实。

## 决策

### 技术基线（冻结）

| 层 | 选型 | 关键约束 |
|---|---|---|
| Monorepo | pnpm workspace | 锁定 Node（≥20）/ pnpm 版本；不在运行时使用 latest |
| API / 检索 / Agent | Node.js + TypeScript + Fastify + Zod | Agent harness 必须使用官方 `openai` npm 包 |
| 解析 Worker | Python（FastAPI / Worker） | 复杂格式解析不强行塞进 Node 进程 |
| Web | Next.js + TypeScript | 前期最小可用，不做大而全门户，后续补充 |
| 元数据 | PostgreSQL | 来源、版本、ACL、任务、manifest、Wiki、评测 |
| 检索 | OpenSearch + 中文分析器插件 | BM25、k-NN、前置过滤、索引代际 |
| 对象存储 | 本地 RustFS（生产 S3 兼容） | 不可变原文、页面图、解析产物 |
| 队列 | PostgreSQL outbox + `FOR UPDATE SKIP LOCKED` 任务表 | 先保证可靠与幂等，不提前引入 Kafka |
| 身份 | 本地 Keycloak（生产替换企业 OIDC） | 测试身份和组固定、可重复 |
| 模型 | OpenAI 兼容 Chat Completions + Function Calling | 经 ModelGateway 接入；Responses API 仅作可选适配器 |
| 解析 | PDF/DOCX 专用解析 + OCR；视觉模型适配器 | 解析库具体版本在 Step 4 固定 |
| 测试 | Vitest、pytest、Playwright、k6 | 外部模型调用在 CI 中用确定性 mock |
| 可观测 | OpenTelemetry + Prometheus / Grafana | 日志默认脱敏，不记录原文全文 |

### 本期范围边界（试点基线 ≠ 生产就绪）

本计划交付「可本地启动、可演示、可评测的工程基线」，以下内容**不在本期自动完成**，
必须在试点上线前另行接入和验收：

- 真实企业 IdP、源系统连接器、生产 ACL 同步；
- 真实 ClamAV / DLP / 视觉模型 / 企业模型网关的生产部署；
- 300～800 条由业务专家签字的正式评测集；
- 异步高风险问答的人工审核工作流（本期只有 Wiki 发布审核）；
- 多活、跨区域容灾、正式等保/合规认证；
- 大规模生产容量与安全渗透测试结论。

### 允许的步骤拆分

仅允许实施计划 §3.2 列出的拆分点（1A/1B、3A/3B〔ADR-0004 新增〕、4A/4B、
6A/6B〔ADR-0004 新增〕、7A/7B〔ADR-0003 新增〕、8A/8B、10A/10B、11A/11B），
不改变依赖顺序；拆分信息记录在 §1 备注列（`子步:4A` 等）。

## 后果

- **正**：架构与范围成为仓库事实，后续会话不再重开架构讨论；技术栈版本可锁定、可审计、可回滚。
- **负**：中途换栈成本高；因此任何变更必须新写 ADR 并经人工签收后方可生效。
- **风险与缓解**：
  - OpenSearch 中文分析器插件可用性在 Step 1 验证；不可用时按 §0.4 报告漂移，不得静默换栈。
  - 真实模型凭据缺失时，涉及真实质量的验收（Step 11 基线）保持 `[!]`，不得用 mock 冒充。
