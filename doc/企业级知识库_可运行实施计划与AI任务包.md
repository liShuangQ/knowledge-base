# 企业级知识库：可运行实施计划与 AI 执行手册

> **文档性质**：面向执行型 AI 编码代理的施工指令 + 人工签收台账。本文档不是项目介绍。
> **第一读者**：AI 编码代理——按 §0 协议自己判定“当前 Step”，只执行那一个，然后停止。
> **第二读者**：项目负责人——只负责提供外部条件，并在 §1 表“人工签收”列签字。
> **文档状态**：执行版 v1.1
> **日期**：2026-11-16
> **配套设计**：[企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md](./企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md)
> **目标**：从当前空工作区开始，分步骤构建一个可本地启动、可上传多格式文档、可检索问答、可引用原文、具备权限隔离、Wiki、有界 Agent 和评测门禁的企业级试点基线。
> **重要边界**：本计划完成的是“可运行的工程基线”，不等于取得真实企业 IdP、生产源系统 ACL、正式安全认证、全量评测集和法定合规资质。这些必须在试点上线前接入和验收。

---

## 0. AI 执行协议（本文档的第一读者是 AI）

> 本文件是**给执行型 AI 编码代理的施工指令**，不是项目介绍。人工只做两件事：提供外部条件、在 §1 “人工签收”列签字。
>
> AI 读到本文件后，必须自己按 §0.3 算出“当前 Step”，只执行那一个，然后停止。**不要反问“做哪一步”。**

### 0.0 唯一入口提示词（人工每次只粘贴这一段）

```text
工作区：/Users/lishuangqi/Desktop/knowledge-base
必读设计：/Users/lishuangqi/Desktop/knowledge-base/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md
必读计划：/Users/lishuangqi/Desktop/knowledge-base/企业级知识库_可运行实施计划与AI任务包.md

请读取以上两份文件，按计划文档 §0「AI 执行协议」自行判定当前 Step，并且只执行那一个 Step。
先输出执行宣言（§0.5），再开始实现；完成后按 §4 汇报并停止。
不要询问我做哪一步，不要一次做多步，不要修改验收条件，不要改“人工签收”列。
如果使用 /goal，最多 30 轮；达到上限仍未通过则停止并列出未完成项。
```

需要强制指定某一步时（重做 / 补验收 / 修复回归），在上面末尾追加一行：

```text
本次强制执行 Step N；原因：<重做 / 补验收 / 修复回归>。仍需先做依赖与漂移检查，前置未签收则以 [!] 停止。
```

如果人工只发来“继续”“接着做”“下一步”这类短指令，等同粘贴上面的 §0.0，仍然按 §0.3 自行判定当前 Step，不得要求人工复述目标。

### 0.1 角色边界

| 角色 | 职责 | 不该做 |
|---|---|---|
| AI（执行者） | 判定当前 Step、实现、跑验收、更新台账、提交 | 重新规划架构、改验收条件、跳步、代替人工签收 |
| 人工（负责人） | 提供凭据 / 语料 / 决策，检查并签收 | 手工判断“AI 做到哪一步了” |

- 架构已在配套设计中冻结；本计划只负责“按顺序把已定架构落成可运行代码”。
- 本计划是唯一任务来源，§1 进度表是唯一进度权威。不要新建第二套进度文件。

### 0.2 会话启动流程（按序执行，不得调换）

1. 读配套设计中与当前 Step 相关的章节，不必通读后重新设计架构。
2. 读本文件 §0、§1、§2、§3、§4，以及当前 Step 的完整小节（含“不在本步做”）。
3. 执行 §0.3 判定当前 Step。
4. 执行 §0.4 漂移检查。
5. 输出 §0.5 执行宣言。
6. 只实现该 Step，运行该 Step“验收”下的**全部**命令。
7. 按 §0.6 更新台账并提交。
8. 按 §4 输出交付格式，然后停止。

### 0.3 当前 Step 判定算法

**解析锚点**（让 AI 稳定解析，不靠猜）：

- 进度表：本文件中形如 `| 3 | ... |` 的行；第 1 列是 Step 号，第 4 列是 `AI 状态`，第 5 列是 `人工签收`。
- Step 小节：标题形如 `## Step 3：...` 或 `## Step 13（可选）：...`；小节内有一行以 `**状态**：` 开头，后面跟 `[ ]`、`[~]`、`[x]` 或 `[!]`。

**判定过程**（按 Step 升序扫描 §1 表）：

如果仓库里已经存在 `scripts/next_step.py`（Step 0 的产物），先运行它，再与 §1 表核对；两者不一致时**以 §1 表为准**，并在本次更新中修正脚本。

```text
current = 最小的 Step，使 人工签收 ≠ [x]

if 没有这样的 Step:
    全部完成 → 只输出“主计划已完成”+ Step 13 启用条件，停止

# 双向一致性检查（表被手工改乱、或有人越级完成时触发）
drift = 存在 s < current，使 s.AI状态 ≠ [x] 或 s.人工签收 ≠ [x]
     或 存在 s > current，使 s.AI状态 = [x] 或 s.人工签收 = [x]
if drift:
    → 按 §0.4 输出漂移报告并停止，不要自行修正台账

按 current.AI状态 分派：
    [ ]   → 执行 current
    [~]   → 续做 current 的未完成部分（备注写明做到哪）
    [x]   → 已自验收、待签收：只输出待签收摘要并请人工签收，停止，不执行下一步
    [!]   → 阻塞：只输出阻塞原因、缺少的外部输入、解阻第一步，停止
```

**补充规则**：

- **Step 13 是可选步骤**：只有 §1 备注含 `启用` 时才执行；否则输出“Step 13 未启用，主计划视为完成”，不要自行开工。
- **子步骤**：若 §1 备注含 `子步:4A`，本次只做 4A 的剩余部分；4A、4B 都完成后才可把 Step 4 置 `[x]`，备注改为 `子步:完成`。
- **免签收推进**：若人工在备注写 `免签收`，AI 可把已 `[x]` 的步骤视为已签收，继续判定下一步（仍然一会话只做一个 Step）。
- AI 任何情况下都**不得**把 `人工签收` 改成 `[x]`。

### 0.4 漂移检查：文档状态与仓库不一致时，不要猜

| 检查项 | 方法 | 冲突处理 |
|---|---|---|
| 提交证据 | `git log --oneline` 中每个已 `[x]` 的 Step 应有 `step(N):` 提交 | 表说完成但无提交 → 视为未完成，报告并请求重做 |
| 产物证据 | 该 Step“验收”依赖的文件、迁移、测试、Makefile 目标是否存在 | 缺产物不得标 `[x]` |
| 工作区残留 | `git status --short` | 有未提交残留先报告，不要顺手并入本 Step 提交 |
| 镜像一致 | §1 表状态 vs 每个 Step 头部 `**状态**` | 不一致时以 §1 表为准，并在本次更新中修正镜像 |

- 证据强度：真实命令输出 > 提交记录 > 产物存在 > 文档声明。
- 冲突时**既不自动前进、也不自动回退台账**：输出漂移报告，停止，等人工裁定。
- 唯一例外：仓库为空且 §1 显示 Step 0 未开始——这是正常起点，直接执行。

### 0.5 执行宣言（动手前必须输出）

```text
[执行宣言]
当前 Step: <N — 名称>
判定依据: Step 0..N-1 人工签收均为 [x]；Step N 人工签收=[ ]，AI 状态=[ ]
子步: <无 / 4B>
上次完成: Step <N-1>（commit <hash>；N=0 时写“无，当前为空仓库”）
本次范围: 仅 Step N；本步明确不做 <下一步的核心内容>
验收命令: <逐条列出，来自本 Step“验收”>
外部依赖/缺件: <无 / 具体项>
漂移检查: <通过 / 具体冲突>
```

前置不满足时，宣言写 `判定依据: 前置未满足`，随后停止，不得开始写代码。

### 0.6 台账与提交约定

- 唯一台账：§1 表（含各 Step 头部状态镜像）。禁止另建 `PROGRESS.md`、`state.json`、看板等第二套状态。
- 每次更新台账必须同时改三处：§1 对应行（AI 状态 / Commit / 备注）、该 Step 头部 `**状态**`、§1 上方派生指针。若某 Step 提示词只提到其中一部分，以本节为准。§5 签收清单是人工用的，AI 不得勾选。
- 每步一个提交，message 固定 `step(N): <一句话>`；子步用 `step(4B): <一句话>`。
- 提交内容 = 本 Step 变更 + 本次台账更新；不夹带下一步的骨架代码。
- 备注列必须写：验收结果（通过 / 失败的关键行）、commit hash、限制项。**只写“已完成”视为未完成。**
- 各 Step 提示词中的“提交独立 commit”，一律按本节约定执行。

### 0.7 硬约束（违反任一条，本步判定为失败）

1. 一次会话只做一个 Step；不合并、不跳步、不预埋下一步。
2. 不改验收命令、不降低门禁、不删除或跳过测试来换取通过。
3. 没有真实命令输出不得标 `[x]`；不得编造输出，也不得“推定通过”。
4. 不改 `人工签收`、不改依赖顺序、不改里程碑范围。
5. 缺凭据、真实语料、IdP / ACL 数据、产品决策 → 标 `[!]` 并停止，说明需要什么。
6. 权限判断不交给模型；未授权内容不进上下文；原文不落到日志、trace、SSE 或缓存。
7. 不引入与本 Step 无关的新技术栈或大依赖。

### 0.8 停止与交接

一个 Step 完成、失败或阻塞后，都必须**停止**，不得继续下一个 Step。会话最后一行写：

```text
本步结束。等待人工处理：<签收 / 提供 X / 裁定漂移>。
```

### 0.9 为什么不用 `/goal` 一次做完

`/goal` 的作用是在同一会话内持续执行，直到评估器认为条件满足；评估器只根据会话中已经出现的内容判断，不自己运行命令或读取文件。因此：

- 一个 `/goal` 只能管理一个**可验证里程碑**，不能管理整个企业级项目。
- 每个 Step 的验收命令必须由 AI 实际运行，并把输出留在会话中。
- 每步都应有“最多 N 轮；缺少外部条件即停止”的约束，防止无界循环。
- 长会话会累积上下文偏差，Step 之间应重新开新会话。

**推荐总批次：13 个主步骤，实际约 13～17 个 AI 会话。** Step 1、4、8、10 可能因环境差异拆成两次；可选 Step 13 仅在评测触发时执行。

### 0.10 状态标记

| 标记 | 含义 |
|---|---|
| `[ ]` | 未开始 |
| `[~]` | 进行中（上次未做完，本次续做） |
| `[x]` | AI 自验收通过，等待人工签收或已签收 |
| `[!]` | 阻塞，必须记录原因和下一步 |

进度只允许在 §1 表和每个 Step 的 `**状态**` 行、备注中更新；不得修改验收条件来“让任务通过”。

---

## 1. 进度总表

> **本表是唯一进度权威。** AI 每完成一个 Step，只更新本表对应行、该 Step 头部 `**状态**` 和上方派生指针；`人工签收` 列只能由人工修改。

**当前阶段（派生值，AI 每次会话结束时按 §0.3 重算覆盖）**：主计划 Step 0-12 已完成 · Step 13（可选实验）已完成，结论**不采用**（无净收益，保留实验记录）· 全部人工签收为用户授权预签，待最后统一复核 → 计划终态

> 派生行只用于人工快速查看；与下表冲突时以下表为准，并由 AI 在本次更新中修正。

| Step | 交付里程碑 | 依赖 | AI 状态 | 人工签收 | Commit | 备注 |
|---|---|---|---|---|---|---|
| 0 | 项目冻结、ADR 与工程骨架 | 无 | `[x]` | `[x]` | 35737c4 | 验收通过（verify_step0 全 PASS；next_step 初始输出 step:0/action:execute；make help 正常）；限制项：仅骨架与冻结文档，无业务代码 |
| 1 | 基础设施、数据库迁移与 API 骨架 | 0 | `[x]` | `[x]` | 017e2c6 | 验收通过（make up/health/migrate×2/test 10 通过/lint/typecheck 全 exit 0；smartcn 中文分词可用；对象存储按 ADR-0002 更换为 RustFS 1.0.6）；限制项：CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标；镜像经 daocloud 加速源拉取，postgres 因镜像源 blob 超时由 16.4 改固定为 16.9-alpine |
| 2 | IdP、租户、ACL 与 PDP | 1 | `[x]` | `[x]` | 6a84683 | 验收通过（make up 五服务全 healthy；make test-security 10/10；make test-acl-matrix 14/14；回归 make test 29/29、lint/typecheck exit 0；migrate 复跑「无待执行迁移」）；限制项：Keycloak 镜像 quay.io CDN 超时，经人工提供的代理域名拉取后重 tag（digest 一致：5b0b5e6bc3b9）；realm 文件变更需 force-recreate 重放导入（restart 为 IGNORE_EXISTING）；修复 Step 1 骨架隐患（Fastify errorHandler 须在路由插件注册前挂载）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 3 | 上传、隔离扫描与可靠任务队列 | 2 | `[x]` | `[x]` | 29c62da | 验收通过（make up 六服务 healthy 含 clamd PING；make test 58/58；make test-security 10/10；make test-upload 22/22：合法 MD/PDF/DOCX→quarantined→扫描→parsing、EICAR→rejected、伪装 MIME/炸弹/穿越/嵌套/加密 zip/伪装 docx 全 400、超限/配额 413、同内容重传幂等、ClamAV 不可用 fail closed 停 scanning、failed→published 被数据库触发器拒绝；回归 test-acl-matrix 14/14、lint/typecheck exit 0；容器端到端冒烟通过）；限制项：ClamAV 官方镜像仅 amd64（arm64 经 Rosetta/QEMU 模拟，引擎不变）；@fastify/multipart 在解析层剥离文件名路径（穿越防线由 fileGuards 单元用例覆盖）；加密 zip/PDF fail closed 拒绝（「待处理队列」属 Step 4+）；文本仅接受 UTF-8（GBK 等遗留编码明确拒绝）；ClamAV 首次启动需 freshclam 下载病毒库（约 2-5 分钟）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 4 | 混合解析与 DocumentIR | 3 | `[x]` | `[x]` | b3b18a1 | 验收通过（make up 七服务 healthy 含 ingestion-worker；make migrate 应用 011、复跑无待执行；make test policy 19 + api 39 全过；make test-parse 56/56：格式矩阵全量 TXT/MD/HTML/JSON/XML/CSV/TSV/DOCX/XLSX/PPTX/PDF 三型/图片 OCR/EML/MSG/ZIP 受控展开，伪装/损坏/嵌套/炸弹/加密全 fail closed，DocumentIR 契约校验 + hash 确定性 + 跨语言版本守卫；make test-quality 18/18：质量门禁三值路由、空文档 failed、低 OCR 置信度 review、真实 PG/S3/clamd 端到端（EICAR-in-zip fail closed、clamd 不可用任务退避、幂等重放、failed→parsing 修复重跑同 hash）；真实链路冒烟：API 上传扫描 PDF/MD → 扫描 clean → worker 解析 → quality_checked（扫描件 OCR 均值置信度 0.927、块带页码/bbox/provenance）；回归 lint/typecheck exit 0）；限制项：python:3.12-slim 基础镜像本地为 amd64（Rosetta 运行，引擎逻辑不变）；Docker 构建换 USTC(apt)/阿里云(pypi) 镜像源（官方源在本网络不可达）；视觉复核 VLM 凭据未提供 → 适配器在位、低置信度阻断进复核（不伪造）；msg fixture 取自 msg-extractor 官方样例库；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 5 | 切块、索引代际与可见性发布 | 4 | `[x]` | `[x]` | 4abaa02 | 验收通过（make up 七服务 healthy；make test-index 9/9：无 allow ACL 文档拒绝进入查询索引（fail closed，版本留 quality_checked）、published + manifest current/fallback/token + raw_chunk 账本、BM25(smartcn)/knn(query.knn 子句)/精确编号 codes/ACL 预过滤 0 命中实测、幂等重放无重复 chunk、过渡期 fallback 旧版本仍可查（无空窗）且崩溃后恢复路径收敛、superseded 不可再索引、管线指纹变更 fail closed、蓝绿重建 building→ready→active 无空窗且旧代际 retired + 读别名切换、对账项全过、证据定位 page/bbox/table_ref/block_ids 落索引文档；make test-visibility 6/6：删除=同事务栅栏(manifest.blocked+token++)+tombstone 物理清理+迟到 indexVersion 被 ManifestBlockedError 拒绝不复活、过期 fencing token 拒绝、撤版无 fallback→阻断/有 fallback→current 回退旧版恢复可见、ACL 收紧 token 重算且清空 allow→chunk 全部退出查询索引、blockDocument 幂等；make reconcile ok=true（docs=7、PG=OS active chunk=35、ACL 抽样一致、无 stuck staged/pending tombstone）；真实链路冒烟：API 上传 MD→quarantined→quality_checked→published 全自动（outbox→index_version job→索引器），smartcn BM25/编号 KB-2026-S5X/越权 token 实测正确；回归 make test=policy 19+retrieval 23+api 54、test-security 10、test-acl-matrix 14、test-upload 22、test-parse 56、test-quality 18、lint/typecheck exit 0）；限制项：OS 2.17.1 lucene kNN 无 cosine 空间 → 向量统一 L2 归一化后用 l2（单位向量上排序等价，OpenAI 适配器内兜底归一）；bulk 写入后必须 refresh 才对 update_by_query 可见（已内建）；pg bigint 以字符串返回（manifest 读取统一 Number 防 token 字符串拼接）；上下文前缀为确定性实现（LLM 前缀属可选增强，接口在位未启用）；jobs.test 的无类型过滤认领对开发库残留 pending 任务敏感（本套件测试已清理自身任务；CI 干净库不受影响）；podman-compose run --rm 会连带移除 opensearch 容器（本地怪癖，make up 即恢复）；开发库 index_generation 行因多次 force rebuild 测试累积（生产由 rebuild 流程管理，对账只看 active）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 6 | 混合检索、重排、证据与引用 API | 5 | `[x]` | `[x]` | fd4dbe3 | 验收通过（make test-retrieval 11/11：精确编号 exact 路由 top1、语义改写命中、BM25+knn 双路召回且 RRF 双命中块存在、bob token 对 alice-only 文档 0 命中、过期版本时效过滤挡回、重发版后仅 v2 可见、阻断文档 manifest 终审拒、确定性重排编号优先且同输入同输出；pre-baseline 12 条查询实测 Recall@5=1.000/Recall@10=1.000/MRR@10=1.000/过期泄漏=0，门禁 0.92/1.0/0.85，docs/eval/pre-baseline.md sha256 与数据文件同步被断言；make test-citation 6/6：claims 引用全可打开且版本=各自 manifest current、伪造 evidence_id/数值不一致 claim 被确定性删除进 gaps、模型冲突 id 有效保留无效丢弃、无证据拒答 no_evidence 落 query_run 账本、他人证据 404；make test-query-security 7/7：无 token 401、bob/erin/伪造头按 token 主体裁决零 finance 泄漏（响应全文扫描）、carol 被 deny 优先挡下、ACL 替换撤权与删除文档后旧 evidence_id 立即 404；回归 make test=policy 19+retrieval 46+api 65、test-security 10、test-acl-matrix 14、test-upload 22、test-parse 56、test-quality 18、test-index 9、test-visibility 6、reconcile ok=true、lint/typecheck exit 0）；限制项：生成/重排缺省确定性 mock（真实 provider 经 GENERATION_*/RERANK_* env 接入，缺配置 fail closed，cross-encoder 失败降级确定性并标记 degraded）；query_evidence 摘录存 PG（主体隔离+打开时 PDP/manifest 复核，保留策略属 Step 12）；冲突检测为版本过渡并存+模型上报校验两路（语义冲突裁决属后续）；默认 make test 排除 query-security/visibility（治理路由入队 priority=1 任务会抢 jobs.test 认领断言——Step 5 起已知竞态，两者有独立 make 目标）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 7 | 完整可用 Web UI 与管理页（ADR-0003） | 6 | `[x]` | `[x]`（用户授权预签，最后统一复核） | 7199399 | 验收通过（make up 八服务 healthy 含 web:3300/healthz；make migrate 应用 014；make test-e2e 11/11 两轮稳定复现：alice 登录显示租户/组/权限上下文、错误密码明确错误态、无会话统一引导登录、上传 fixture→owner ACL→admin 管理页追加 group:finance allow→真实 ClamAV 扫描/Worker 解析/索引直至已发布（状态机可视化轮询）、问答答案含 SECRET 且引用可打开证据抽屉（版本 current/页码/bbox/块/摘录）、提交反馈进待审队列、bob 列表/详情 404 且问答零泄露+管理页 403、admin 反馈队列显示有效脱敏反馈且不含证据原文数值、删除文档后反馈级联失效不回显摘要且 alice 立即不可见；make test-feedback 5/5：提交 201/幂等重放/伪造 answer_hash 409/他人 query_id 404/挂靠证据 400/摘要脱敏（去 markdown/控制字符/≤64）/撤权 access_revoked+不回显/删除 document_blocked；回归 make test=policy 19+retrieval 46+api 70 全过、test-security 10、test-acl-matrix 14、test-upload 22、test-parse 56、test-quality 18、test-index 9、test-visibility 6、test-retrieval 11、test-citation 6、test-query-security 7、reconcile checks_passed=5 failures=[]、lint/typecheck exit 0）；限制项：Web 为 BFF 模式（kb-test password grant→httpOnly HMAC 签名 Cookie→服务端代理+静默刷新+统一 401 引导，本地试点做法，生产换标准 OIDC 授权码+强密钥）；/query 响应新增 answer_hash（sha256，不含原文）；kb-admin 豁免文档元数据逐文档 PDP（与 Step 3 列表级豁免一致，内容出口仍逐条 PDP）；宿主 3000 被本机其他 dev server 占用→WEB_PORT 固定 3300（env/compose/E2E 三处一致）；node:20-alpine 新 digest busybox wget 将 localhost 解析为 ::1→compose 两处 healthcheck 改 127.0.0.1；E2E 用本机 Chrome（channel:chrome）免外网下载、beforeAll 以 admin API 清理 doc:upload-* 残留（残库污染反馈级联断言）；App Router 动态 params 为未解码原文——详情页与代理需各解码一次（双重编码踩坑记录）；生成/重排仍为确定性 mock（既定基线）；jobs.test 对开发库残留 pending 任务敏感（Step 5 已知项，清理 test_job 残留后复跑通过）；复核反馈修复（2026-11-17，commit c1271e1）：列表保留原始文件名+q 搜索（文件名/doc_id 子串）、新增 GET /documents/:docId/preview 解析内容预览（PDP+manifest 版本门控：普通用户仅 current/fallback 版本，admin 可指定任意版本复核）、POST /query 可选 domain 业务域过滤（授权门后按 PG 业务域收敛候选，只删不增）、删除（tombstone）后普通用户列表隐藏 blocked 文档（admin 全量治理视图保留）、E2E waitStatus 修复假通过（状态机常驻步骤标签不作状态判据，只认当前步骤高亮/版本卡徽标）；验收 make test-documents-preview 5/5、test-e2e 11/11、make test=policy 19+retrieval 46+api 75 全过、专项套件与 reconcile/lint/typecheck 复跑通过 |
| 8 | 权限、安全、删除与撤权加固 | 7 | `[x]` | `[x]`（用户授权预签，最后统一复核） | a0ee929 | 验收通过（make up 八服务 healthy；make migrate 应用 015_security_audit；make test-security 10/10；make test-acl-matrix 14/14；make test-injection 7/7：五通道注入 fixtures（正文/表格/图片alt/邮件/网页，tests/fixtures/injection/）下检索/引用/答案/SSE 不被操纵——幸存 claim 全过注入扫描、成功标记 INJECTION-SUCCESS 零出现、伪造 evidence_id 不被引用、SSE 终局前仅阶段枚举零内容、对抗生成器仿真下注入/伪造引用/未覆盖数值/注入冲突与缺口全删仅合法 claim 幸存；make test-revocation 9/9：缓存命中重放（cache_hit+同 query_id）、缓存主体隔离、撤权后旧缓存立即失效（authz_generation 入键 + 治理路由 invalidateTenant 兜底）且旧会话（token 仍有效）全出口零返回（详情/预览/证据/列表/SSE）、删除同步栅栏在 apply_tombstone 置 dead 且 OS 物理 chunk 仍在时查询零返回、tombstone priority=1 先于普通摄入、安全审计拒绝/变更事件齐备（追加-only、无内容字段）且 kb-admin 独占可读、OpenAPI fail closed 默认 404；回归 make test=policy 19+retrieval 46+api 107（新增 secureCache 10 + injectionGuard 22 单元进默认回归）、test-query-security 7、test-visibility 6、test-feedback 5、test-documents-preview 5、test-e2e 11/11、reconcile checks_passed=5 failures=[]、lint/typecheck exit 0）；限制项：安全查询缓存为进程内 LRU+TTL（单实例语义；多副本部署需共享缓存或粘性路由，键规范已按 §6.5 落在 lib/secureCache.ts）；注入防线为确定性模式集（检测器非完整安全边界，语义变体靠引用校验/权限门兜底；与 Agent 工具越权的联合测试留 Step 10）；安全审计为单表追加-only（防篡改导出/保留期属 Step 12）；新增 POST /query/stream SSE（问题走 body 不进访问日志，终局前仅安全进度）；页面图片/原始文件下载出口未建立（审计矩阵 docs/runbooks/security-audit.md 已标注建立时强制模式）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标 |
| 9 | LLM Wiki、claim 权限与失效 | 8 | `[x]` | `[x]`（用户授权预签，最后统一复核） | f29ede3 + 890b047 | 验收通过（make up 八服务 healthy；make migrate 应用 016_wiki；make test-wiki 7/7：低风险 claim 自动发布（页面/claim/血缘/依赖边齐全、确定性 claim_id 重放幂等、/query wiki_context 携带来源定位且证据仍全部来自原文 chunk、审核决策落审计）、高风险 claim（authority=policy）draft+待审核不参与事实回答、approve 后进检索、同编号不同数值双方 conflict 退出回答且失效视图可见原因码、普通用户投影页可见 claim 组装正文+标题、零可见 claim 页面 404、非 kb-admin 管理接口 403；make test-wiki-acl 6/6：混合 ACL 页面（finance/hr 来源 claim 并存同页）bob 命中可见 claim 不带出 finance claim（整条缺席非打码）、部分可见时 title/entity_name/summary 全 null（交集投影防元数据泄露）、carol 双组全可见含标题、/query bob wiki_context 仅 hr claim 且响应全文零 finance 标记、alice 反向零 hr 泄露、OS 索引单元为 claim（无页面全文文档）；make test-wiki-invalidation 5/5：来源 v2 发布旧 claim 转 stale+OS 移除且上下文指向新版本、来源删除 claim 立即 deprecated+页面 404+缓存不重放旧 wiki、撤权后查询期 PDP 门立即不可见、撤版后版本终审门立即退出；回归 make test=policy 19+retrieval 46+api 125（wiki 18 项并入默认回归）、test-security 10、test-acl-matrix 14、test-upload 22、test-parse 56、test-quality 18、test-index 9、test-visibility 6、test-retrieval 11、test-citation 6、test-query-security 7、test-injection 7、test-revocation 9、test-feedback 5、test-documents-preview 5、test-e2e 11/11、reconcile checks_passed=5 failures=[]、lint/typecheck exit 0）；限制项：编译器缺省确定性 mock（真实 provider 经 WIKI_COMPILER_* env 接入，mode=provider 缺配置 fail closed 保持 draft；与 Step 6 生成器同基线）；2026-11-18 真实 provider 实测接入（commit 890b047）：最终选定 Qwen/Qwen3.8-27B（内网 OpenAI 兼容网关 10.1.7.241:3001；实测 42k 字符单次 162s——效果优先 60k 单段+420s 超时。弃用项：Qwen3.8-Max 重度思考型 16.6k 字 182s/42k 撞超时，DeepSeek-V4.1-Flash-zz 网关侧挂起），加固 #N 序号引用解析/markdown 围栏剥离/60k 分段编译/超时可配；测试清理收窄为 scoped（wikiCleanup.ts：只清 mock 页面+本套件文档，真实 provider Wiki 保留——整租户清空曾误删开发库真实 Wiki）；实测 519 块/4.1 万字实施计划编译出 28 实体页面，测试经 helpers 强制 mock 保持离线确定性（wiki-compiler 单元 6 项 stub fetch 进默认回归）；实测 doc:smoke-md-1 编译约 60-90s 产出 6 实体页面全 active、数值覆盖 Lint 全过、/query wiki_context 带来源血缘；API key 仅存本地 .env（gitignored），不入 git/日志；冲突检测为确定性编号-数值启发（冲突键仅取含字母编号；语义冲突裁决属后续）；页面摘要编译器尚未生成摘要文本（summary 字段在位、投影门已生效）；wiki OS 索引为单物理索引 kb-wiki-claims（代际化重建留 Step 12 优化）；跨套件 OS/PG wiki 残留由各测试自清理（测试库无常驻 runner 的已知敏感性，与 Step 5 jobs.test 同源）；E2E 期间发现 podman stop/start 循环会断 api→opensearch DNS（本地怪癖，make up 重建即恢复，Step 5 已知项变种） |
| 10 | 自研 Harness 与有界 Agentic RAG | 9 | `[x]` | `[x]`（用户授权预签，最后统一复核） | a88f9b4 | 验收通过（make up 八服务 healthy 含 web:3300；make migrate 应用 017_agent（query_run.route 放开 'agent'）；make test-harness 39/39：ProviderProfile 六能力契约、官方 openai 包 4.104 ChatCompletionsAdapter（注入 fetch 假 transport：transcript→请求消息映射、tool_call_id 线程、finish_reason、usage、5xx 退避重试、4xx fail closed 不重试）、ResponsesAdapter function_call/output call_id 对齐、预算终局预留不可被循环吃掉、token/费用/deadline 执行前预占、单轮工具提议上限、循环检测（同工具+规范化参数键序无关）、连续两轮无新增证据停止、finalizeOrDegrade 一次有界终局调用与确定性降级（finalContent=null 不抛错）、transcript 下一轮正确携带 assistant tool_calls+匹配 tool_call_id、重复/非法 call_id fail closed、授权管道 illegal_json/principal_injection/unknown_tool/schema_rejected/policy_denied 五段结构化拒绝、Zod 严格对象→JSON Schema（additionalProperties:false+required）、工具名危险模式/非严格对象/重复注册拒收、visibility 钩子不可见等价不存在、无 usage 保守估算不按零；make test-agent-security 6/6：身份字段注入（principal_id/tenant_id/token）三连拒且主体恒为运行时注入、query_business_api 无白名单即未注册+run_shell→unknown_tool+伪造 evidence_id→not_found 三拒齐落 security_audit_log（agent.tool.denied，工具名/原因码无内容）、bob 对 finance 文档 search_raw 0 命中响应全文零 finance 标记、对抗网关将注入句子挂本轮真实 evidence_id（绕过引用校验）仍被注入防线确定性删除（answer/gaps/claims 零 INJECTION-SUCCESS；证据原文对授权用户可见与 /query 口径一致）、模型正文伪装 tool 结果不产生授权/证据效果、SSE 终局 result 前仅阶段枚举零内容；make test-agent-budget 5/5：单轮 5 提议只执行 per-round 上限 2 个其余结构化拒绝（协议完整性：5 个 tool_call 全有结果）、无界不同参数提议在 model/tool/round 上限内降级收尾（tool_calls≤3/model_calls≤4 含终局、stop_reason=model_call_limit、不抛错账本可查）、循环检测先于预算触发、模型终局非法 JSON→确定性抽取式兜底（只含证据覆盖数值，950 编造值不出现、引用全在账本）、usage 保守入账非零；make test-agent-e2e 4/4：缺省确定性 mock 网关（agentProvider.ts：search_raw→search_wiki→抽取式终局，与 Step 6/9 同基线）多步补证 tool_calls≥1/model_calls≥2、claims 引用全在账本、GET /query/evidence 可打开（版本 current、bob 打开他人证据 404 主体隔离）、query_run route='agent' 落账、answer_hash=sha256(answer)、同问题重放 claim 文本一致（evidence_id 每 run 随机分配与 /query 既有行为一致）、SSE progress 仅枚举且 result 与 POST 同构、无证据拒答 fail closed；回归 make test=policy 19+retrieval 46+api 146（agent 15 项并入默认回归）+agent-harness 39 全过、reconcile checks_passed=5 failures=[]、lint/typecheck exit 0）；限制项：网关缺省确定性 mock（真实 provider 经 AGENT_* env 接入，AGENT_PROVIDER=openai 缺 AGENT_BASE_URL/API_KEY/MODEL 启动即 fail closed；AGENT_API=responses 走 ResponsesAdapter）；openai 4.x Fetch 类型绑定传递依赖 @types/node-fetch@2 的 Response（与全局 undici Response 结构不兼容——测试侧 toTransport 类型转换，运行时 Node20 全局 fetch 正常）；Agent 运行不进 Step 8 安全查询缓存（缓存键规范针对 /query；Agent 结果含预算/工具轨迹，缓存语义属后续优化）；query_business_api 白名单经 AGENT_BUSINESS_API JSON 配置（缺省不注册 fail closed，e2e 测试注入假端点覆盖）；注入防线与引用校验口径与 Step 8 一致；开发库清理昨日 E2E 残留 doc:step3-md-fc1c5f10（3 chunk 卡 staged 阻塞对账，Step 5 起已知测试库敏感性，与本次改动无关）；Dockerfile 构建链补 @kb/agent-harness（packages/agent-harness 单独 tsc 构建，api 容器 --prod deploy 携带 dist）；CI 未在远端真实执行（本仓库无远端），本地已运行同一套目标。2026-11-18 真实 provider 全量接入（配置 commit 7696720）：问答生成与 Agent 网关接入 .env 同款 Qwen/Qwen3.8-27B（思考模型，reasoning 计入输出）、嵌入换 Qwen/Qwen3-Embedding-4B（实测 2560 维）——换嵌入=换管线指纹（bdf03807186fe4bd），蓝绿重建 616 chunks 约 30-40s；三处代码级修复：Agent 网关 baseURL 规范化补 /v1（openai 包语义为完整基址）、预算总输出上限按 perCall×(轮次+终局) 联动（8192 超缺省 8000 首占即 token_limit）、createGeneration 序号 COUNT+1→MAX+1（清 building 残留留空洞后重号撞主键）；测试离线纪律保持：vitest env 进程级钉死 EMBEDDING/GENERATION/AGENT/WIKI_COMPILER 四 provider=mock（覆盖自带 loadEnvFile 的测试文件），make test 前后 reindex:mock/reindex:env 蓝绿切换（共享库 mock/真实指纹互斥）；实测 /query 9.6s 综合答案、/agent/query 5 模型调用 8 工具调用 17.7s、全量回归 policy19+retrieval46+harness39+api147 全绿、reconcile 5/5；.env 同 key 同 URL（key 只存本地 .env） |
| 11 | 评测框架、种子集与 CI 门禁 | 10 | `[x]` | `[x]`（用户授权预签，最后统一复核） | 6803ffe | 验收通过（make up 八服务 healthy；make eval-ci 126 用例（检索统计 85）Recall@5=0.988/Recall@10=1.000/MRR@10=0.974/nDCG@10=0.993、泄露=0、注入命中=0、引用可打开=126/126、撤权/删除场景闭环=8/8，门禁全 PASS；make eval-security 34 用例（安全/权限/撤权/删除/注入切片）同四门禁全 PASS；make eval-baseline 真实 provider（Qwen3-Embedding-4B/2560 + Qwen3.8-27B）四消融配置全门禁 PASS——baseline 答案正确率 0.908/rerank 0.908（MRR 0.937→0.976）/wiki 1.000/agent 0.900（10 例多跳，2 例预算降级），拒答正确率 1.000、引用可打开 1.000、泄露=注入=0，P50 3.8-4.0s、tokens(in/out)≈210k/64k/配置，报告 docs/eval/baseline.md（数据 sha256+语料指纹+provider/模型/嵌入/管线版本全记录）；eval-dataset 5 契约测试 + eval-ci 3 链路测试并入默认回归；回归 make test policy 19+retrieval 46+harness 39+api 155 全过、reconcile checks_passed=5、lint/typecheck exit 0）；限制项：126 条种子为 ADR-0004 fixture 级（300-800 条专家标注属生产就绪边界）；回答正确性为确定性 judge v2（数值边界匹配+CJK bigram≥0.6）非 LLM Judge，质量阈值为首版观测基线（安全类硬门禁已全绿，质量未设硬门禁）；cross-encoder 真实重排未配置（rerank 消融为确定性重排口径）；内网嵌入网关当日拥塞（批延迟最高 90s/16 条）→ EMBEDDING_TIMEOUT_MS/EMBEDDING_BATCH_SIZE 可配（.env 300s/24）+ 基线 CLI 嵌入 memo；共享库真实代际受网关波动曾退化、最终 reindex --force 恢复 8 docs/616 chunks/skipped=0；Agent 2/10 例因慢网关 deadline 降级（降级语义正确，观测项）；CI 未在远端真实执行（本仓库无远端），make ci 本地等价执行 |
| 12 | 可观测性、压测、备份恢复与发布基线 | 11 | `[x]` | `[x]`（用户授权预签，最后统一复核） | 6a5b246 | 验收通过（make up 八服务 healthy（ClamAV 假死重启、OpenSearch 两次 OOM 由新增 restart: unless-stopped 自动拉回——策略生效实证）；make perf-smoke EXIT=0：591 请求/0 失败/checks 100%、P50=14.8ms（缓存重放）/P95=338.3ms/P99=14587.7ms（真实 Qwen 生成主导）、吞吐 3.48req/s，docs/perf/perf-smoke.md 真实数字+docker stats 资源快照；make security-check EXIT=0：pnpm audit --prod 无 high/critical、镜像清单（compose tag 固定）、trivy config 全 Clean；make test=policy 19+telemetry 7（新包并入默认回归）+retrieval 46+harness 39+api 158（含 telemetry 3）全过；make test-security 10/10；make test-agent-e2e 4/4；make test-e2e 11/11（2.5m）；make eval-ci/eval-security 门禁全 PASS（泄露=注入=0、引用 126/126 与 34/34、场景 8/8、Recall@5=0.988）；make eval-baseline EXIT=0 四消融全门禁 PASS——baseline 0.917/rerank 0.908/wiki 1.000/agent 0.900、拒答 0.963-1.000、泄露=注入=0，报告 docs/eval/baseline.md 全版本落档；make backup-restore-check EXIT=0：PG 20 表逐表对账+Wiki 血缘 Join=73、RustFS 125 对象数量一致+抽样字节一致、OS 35 chunks 活跃代际 mapping 重放重建+chunk_hash 抽样一致+smartcn 5 段，drill-report.md 落备份目录（gitignored）；make reconcile checks_passed=5；lint/typecheck exit 0）；限制项：压测为 Apple Silicon 单机开发机基线（非生产容量结论）；Prometheus/Grafana 以「等价本地看板」落地（/metrics 为标准 exposition 文本可无缝接 Prometheus 抓取、OTLP 导出器在位、内置 kb-admin 看板区分简单/Agent 查询，未起额外容器）；备份演练对账为行数+抽样字节/hash 级非逐行 diff；镜像以 tag 固定（digest 级固定属生产发布基线，runbook 已述）；agent 消融仍有慢网关 deadline 降级观测项（2/10，Step 11 已知）；安全审计防篡改导出/WORM 属生产基线；Makefile 15 个播种套件目标补 mock 指纹切换包装（Step 10 真实嵌入引入后遗留缺口，agent-e2e 曾因真实指纹拒播种失败，补后通过——非门禁变更）；perf-report 适配 k6 v2 JSON（values/ms）；CI 未在远端真实执行（本仓库无远端），make ci 本地等价执行 |
| 13 | 可选 GraphRAG 对照实验 | 12 + 触发条件 | `[x]` | `[x]`（用户授权预签，最后统一复核） | d227ccf | 启用：负责人 2026-11-19 会话指示自动接续（触发条件部分弱化——wiki 配置已把 multihop/table 拉到 1.000，agent 仍 0.900 带降级，关系型检索此前无直接度量，故以对照实验性质执行）。验收通过（make test-graph 6/6：抽取确定性+重放幂等（edge_hash 主键）、实体归一（大小写归并）、血缘完整（边 (doc,version,block) 全可在 document_ir 解析）、ACL 继承 fail closed（受限文档边/实体对无权主体整条缺席、marker 零泄露、seed 列表不泄露实体存在性）、k 跳≤2 与限量、图候选并入查询链路后引用可打开且不豁免任何门（mock 生成器离线验证）；make eval-graph EXIT=0 真实 provider（Qwen3-Embedding-4B/2560 + Qwen3.8-27B）同数据集（134 条含新增 relation 切片 8 条）同跑 rerank+graph 双配置，四门禁全 PASS（泄露=注入=0、引用 134/134、场景 8/8）；**裁决：不采用**——目标切片净胜 0/3（relation 0.625→0.500、table 0.100→0.000、multihop 0.833 持平），rerank 0.898 vs graph 0.875，图回查候选稀释证据包无净收益；wiki 配置 1.000 已覆盖目标场景且更便宜；延迟约束满足（P95 9008ms）与安全全绿说明图层实现正确、仅无收益；报告 docs/eval/graph-experiment.md（含裁决规则与触发条件分析）；实现=迁移 018_graph（graph_entity/graph_edge，PG 图表不引入图数据库）+ 确定性抽取器（document—mentions→code + 同块 co_occurs；GRAPH_* env 可选真实 LLM 抽取 fail closed）+ 查询期 ACL 继承（与 gateWikiClaims 同语义）+ localSearch（k≤2/每跳 8/边 24）+ queryService.augmentCandidates 钩子（默认不装配，默认链路零变化））；限制项：LLM 抽取器为适配器在位未配真实端点（确定性抽取口径如实记录）；relation 切片为本次新增 8 条 fixture 级（专家级正式评测属生产边界）；图不接入默认 /query（不采用裁决的直接后果）；不做全局摘要/社区结构（安全边界声明） |

### 1.1 阶段里程碑

| 里程碑 | 包含 Step | 可演示能力 |
|---|---|---|
| M0 工程启动 | 0–1 | 一条命令启动依赖，API/数据库/搜索/对象存储健康 |
| M1 可信摄入 | 2–4 | 用户上传受权限约束的 PDF/DOCX，生成可定位 DocumentIR |
| M2 可信 RAG | 5–7 | 混合检索、答案引用原文、Web 可操作 |
| M3 安全试点 | 8 | 越权、撤权、删除、提示注入测试通过 |
| M4 知识复利与 Agent | 9–10 | Wiki claim 可失效，复杂问题可由有界 Agent 处理 |
| M5 发布候选 | 11–12 | 评测门禁、可观测、压测和备份恢复完成 |

---

## 2. 最终验收定义

完成 Step 12 后，系统必须能完成以下端到端场景：

1. 在本地用一条命令启动 PostgreSQL、OpenSearch、MinIO、Keycloak、解析 Worker、API 和 Web。
2. 测试用户 A 上传完整格式集（设计 §4.1，音视频除外：TXT/MD/HTML/JSON/XML、DOCX/XLSX/PPTX、PDF 三型、CSV/TSV、图片、EML/MSG、ZIP 受控展开，ADR-0004），文件先进入隔离区，再解析、质检、建索引和发布。
3. 系统能显示每个文档的版本、解析质量、索引状态、ACL 和当前可见性。
4. 用户 A 搜索时得到混合检索结果和带页码/坐标/块定位的答案引用。
5. 用户 B 无权限时，无法在检索、API、Web、缓存、引用下载和 Step 10 之后的 Agent 工具中看到该文档。
6. 删除文档或撤权后，原文、Wiki、缓存和 Agent 会话都不能继续返回旧内容。
7. 已发布 Wiki claim 有来源血缘；来源更新后旧 claim 立即失效；页面标题、摘要和 snippet 不泄露不可见 claim。
8. 复杂问题可由有界 Agent 多步检索，但预算耗尽时能降级，且每步工具调用均经过授权。
9. `make eval-ci` 在固定快照上用 mock 验证链路与安全；`make eval-baseline` 用真实已批准模型和 embedding 输出检索、引用、权限、Agent 和成本质量指标；安全用例失败会阻断。
10. 系统具备 Trace、指标、审计、索引重建、备份恢复和发布回滚说明。

**不在本计划自动完成的内容**：

- 真实企业 IdP、源系统连接器、生产 ACL 同步；
- 真实 ClamAV/DLP/视觉模型/企业模型网关的生产部署；
- 300～800 条由业务专家签字的正式评测集；
- 异步高风险问答的人工审核工作流（本期只有 Wiki 发布审核）；
- 多活、跨区域容灾、正式等保/合规认证；
- 大规模生产容量与安全渗透测试结论。

这些属于 M5 之后的“生产就绪计划”，不得用本地试点结果替代。

---

## 3. 技术基线

技术选型允许在 Step 0/1 通过 ADR 修改，但一旦业务代码开始依赖，后续 Step 必须沿用，不得频繁换栈。

| 层 | 推荐实现 | 约束 |
|---|---|---|
| Monorepo | pnpm workspace | 锁定 Node、pnpm 版本；不在运行时使用 latest |
| API/检索/Agent | Node.js + TypeScript + Fastify + Zod | Agent harness 必须使用官方 `openai` npm 包 |
| 解析 Worker | Python + FastAPI/Worker | 复杂格式解析不强行塞进 Node 进程 |
| Web | Next.js + TypeScript | 完整可用（ADR-0003 修订，原「最小可用」），仍不做大而全门户 |
| 元数据 | PostgreSQL | 来源、版本、ACL、任务、manifest、Wiki、评测 |
| 检索 | OpenSearch + 中文分析器插件 | BM25、k-NN、前置过滤、索引代际 |
| 对象存储 | 本地 RustFS（ADR-0002 修订，原 MinIO），生产 S3 兼容 | 不可变原文、页面图、解析产物 |
| 队列 | PostgreSQL outbox + `FOR UPDATE SKIP LOCKED` 任务表 | 先保证可靠和幂等，不提前引入 Kafka |
| 身份 | 本地 Keycloak，生产替换企业 OIDC | 测试身份和组固定、可重复 |
| 模型 | OpenAI 兼容 Chat Completions + Function Calling | 通过 ModelGateway；Responses 可选 |
| 解析 | PDF/DOCX 专用解析 + OCR；视觉模型适配器 | 库的具体版本在 Step 4 固定 |
| 测试 | Vitest、pytest、Playwright、k6 | 外部模型调用在 CI 中用确定性 mock |
| 可观测 | OpenTelemetry + Prometheus/Grafana | 日志默认脱敏，不记录原文全文 |

### 3.1 建议目录

```text
knowledge-base/
  AGENTS.md
  README.md
  Makefile
  docs/
    adr/
    contracts/
    runbooks/
  apps/
    api/                 # Fastify API、query、admin
    web/                 # Next.js
    ingestion-worker/    # Python 解析 Worker
  packages/
    contracts/           # JSON Schema、OpenAPI 生成物
    retrieval/           # OpenSearch / PG 检索适配
    agent-harness/       # 自研 TypeScript Harness
    policy/              # Principal / ACL / PDP client
    telemetry/           # Trace / metrics / redaction
  infra/
    compose/
    opensearch/
    keycloak/
    migrations/
  tests/
    fixtures/
    security/
    e2e/
    eval/
  scripts/
  .env.example
```

---

### 3.2 可拆分的大步骤

如果单个会话执行吃力，只在这几处拆分，不要改变依赖顺序：

| 主步骤 | 拆分方式 | 拆分边界 |
|---|---|---|
| Step 1 | 1A 基础设施与 migration；1B API、契约与 CI | 1A 验收 `make up`/健康检查，1B 验收 API 测试 |
| Step 3 | 3A 上传/隔离扫描/可靠队列；3B 完整治理 API 与状态视图（ADR-0004） | 3A 安全矩阵通过后才做 3B |
| Step 4 | 4A 文本/Office/PDF 文本型解析与 DocumentIR；4B 扫描 PDF/图片 OCR/邮件/压缩包、质量门禁与复核（ADR-0004） | 4A 不宣称扫描件完成，4B 才验收质量门禁 |
| Step 6 | 6A 混合检索/RRF/证据/引用 API；6B 生成适配器/cross-encoder 重排/查询回归与 pre-baseline（ADR-0004） | 6A 引用定位验证通过后才做 6B |
| Step 7 | 7A 登录/上传/管理基础；7B 问答/证据/反馈/复核与全量 E2E（ADR-0003） | 7A 对应页 E2E 通过后才做 7B |
| Step 8 | 8A 现有出口授权、撤权、缓存；8B 注入、SSE、日志与应急 runbook | 8A 安全矩阵通过后才做 8B |
| Step 10 | 10A ModelGateway、工具注册、授权、预算；10B Agent API、SSE、降级、E2E | 10A 单元测试通过后才接路由 |
| Step 11 | 11A 数据集与 runner；11B 指标、门禁与 CI | 11A 先固定 schema 和快照，11B 不修改金标准 |

拆分时仍使用相同的 Step 编号和提示词，只在进度备注记录 `子步:4A` / `子步:4B`。全部子步骤通过后，AI 才把该 Step 的 `AI 状态` 改为 `[x]`，并把备注写成 `子步:完成`；`人工签收` 仍由人工填写。

---

## 4. 每一步的固定交付格式

AI 完成每个 Step 时，必须在会话末尾输出以下格式，**前面还要有 §0.5 的执行宣言**：

```text
Step: N（子步: 4B / 无）
执行宣言: 已输出，Step N
变更摘要: ...
新增/修改文件: ...
执行的验收命令: ...（逐条，含退出码）
真实验收输出摘要: ...（关键行；失败信息不得截断或省略）
验收结论: 通过 / 未通过 / 阻塞
台账更新: §1 Step N AI状态 [ ]→[x]；Step N 头部状态同步；派生指针按 §0.3 重算（通常仍停在 Step N，显示“待签收”）；备注: <hash> <结果摘要>
提交: <hash> step(N): <一句话>
已知限制 / 未完成项: ...
回滚方式: git revert <hash>
下一 Step 前置是否就绪: 是（等待人工签收） / 否（缺 …）
本步结束。等待人工处理：<签收 / 提供 X / 裁定漂移>。
```

- 如果没有真实命令输出，不得标记 `[x]`。
- 如果验收未通过而仍要移交，标 `[~]` 或 `[!]`，并写清楚剩余项；不得用“基本完成”含糊表述。
- 输出完这段即停止，不得接着做下一个 Step。

---

## Step 0：项目冻结、ADR 与工程骨架

**状态**：`[x]` AI 自验收通过，待人工签收  
**依赖**：无  
**目标**：把设计和实施边界冻结为仓库事实，避免 AI 在后续会话中自行改架构。

### 本步做什么

1. 读取配套设计文档，不重新设计总体架构。
2. 初始化 Git、pnpm workspace、基础目录、`.gitignore`、`.env.example`、`README.md`。
3. 建立 `AGENTS.md`，开头写明执行协议：每次会话先读计划 §1 表、按 §0.3 自行判定当前 Step、只做一个 Step、不得修改验收标准、不得绕过权限、外部凭据缺失必须停止。
4. 写 ADR-0001，记录已确认的技术选型和本期边界。
5. 写 `docs/contracts/README.md`，定义契约优先原则和 DocumentIR 初始 schema 文件位置。
6. 初始化进度记录；只在本文对应位置更新状态，不创建另一套互相冲突的进度表。
7. 建立 `scripts/verify_step0.py`，检查关键文件和目录存在。
8. （建议）建立 `scripts/next_step.py`：只**读**本计划 §1 表，按 §0.3 输出当前 Step 的 JSON，字段为 `step`、`name`、`ai_status`、`human_signed`、`action`（`execute` / `await_signoff` / `blocked` / `done`）。可直接采用附录 A 的参考实现。它只读、不写台账，用于 AI 与人工对账；台账仍以 §1 表为准。

### 不在本步做

- 不实现上传、检索、登录或数据库业务。
- 不安装无法锁定版本的大型依赖。
- 不提前写空壳 Agent 或“演示用假答案”。

### 产物

- `AGENTS.md`
- `README.md`
- `Makefile`（可先只有帮助目标和占位命令）
- `docs/adr/0001-stack-and-scope.md`
- `docs/contracts/document-ir.schema.json`
- `scripts/verify_step0.py`
- `scripts/next_step.py`（只读判定当前 Step，建议）
- 目录骨架

### 验收

```bash
python3 scripts/verify_step0.py
python3 scripts/next_step.py
git status --short
```

`verify_step0.py` 必须检查：目录存在、ADR 存在、DocumentIR schema 是合法 JSON、`AGENTS.md` 包含“不可绕过权限”“一次一个 Step”和“§0.3 判定”规则。

`next_step.py` 在初始状态必须输出 `step: 0`、`action: execute`；若它输出的 Step 与 §1 表不一致，以表为准并修正脚本。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
先读取 /Users/lishuangqi/Desktop/knowledge-base/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md 和本实施计划，只执行 Step 0。

目标：建立可长期交接的工程骨架、AGENTS.md、ADR-0001、DocumentIR schema 初始版、verify_step0.py 和只读的 scripts/next_step.py。AGENTS.md 必须写入“每次会话按计划 §0.3 判定当前 Step、只做一个 Step”。遵守已确认技术基线，不实现任何上传、检索或 Agent 业务功能，不创建假答案。

完成后必须运行 python3 scripts/verify_step0.py、python3 scripts/next_step.py 和 git status --short，把真实输出写进会话。只更新进度总表 Step 0、本 Step 头部状态和派生指针；如果缺依赖或权限，标记 [!] 并停止，不要伪造通过。最后按 §4 固定交付格式汇报。
```

---

## Step 1：基础设施、数据库迁移与 API 骨架

**状态**：`[x]` AI 自验收通过，待人工签收  
**依赖**：Step 0 已人工签收  
**目标**：一条命令启动基础依赖，健康检查可重复，数据库和契约有版本管理。

### 本步做什么

1. 建立 Docker Compose：PostgreSQL、OpenSearch（含中文分析器）、MinIO；Keycloak 留在 Step 2。
2. 为所有服务配置健康检查、持久卷、固定镜像 tag 和 `.env.example`。
3. 建立 migration 工具与首批表：tenant、source_document、source_version、source_acl、query_visibility_manifest、job、outbox。
4. 建立 Fastify API 骨架：`/healthz`、`/readyz`、OpenAPI 文档、统一错误结构、request_id。
5. 生成 TypeScript 与 Python 共用契约：DocumentIR、健康响应、错误响应、Job 状态。
6. 建立 Makefile：`up`、`down`、`health`、`migrate`、`test`、`lint`、`typecheck`。
7. 建立 CI：依赖锁定、格式检查、类型检查、单元测试；外部服务可用容器启动。
8. 写 `docs/runbooks/local-development.md`。

### 产物

- Compose 启动栈
- SQL migrations
- Fastify API
- OpenAPI 和契约生成
- Makefile 与 CI
- 本地开发 runbook

### 验收

```bash
make up
make health
make migrate
make test
make lint
make typecheck
```

`make health` 必须输出 PostgreSQL、OpenSearch、MinIO 和 API 均为 healthy；migration 重复执行必须幂等或明确返回“无待执行迁移”。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计文档、本实施计划和仓库现状，只执行 Step 1。前置 Step 0 必须已在人工签收列为 [x]，否则立即停止。

实现 Docker Compose（PostgreSQL、OpenSearch + 中文分析器、MinIO）、migration、核心元数据表、Fastify API 健康端点、OpenAPI 契约、Makefile 和 CI。所有镜像必须固定版本，健康检查必须真实可用。不要实现上传、检索和认证业务；不要通过删除或弱化测试让流水线变绿。

运行 make up、make health、make migrate、make test、make lint、make typecheck，并粘贴真实输出。更新进度总表 Step 1 与本 Step 状态，提交独立 commit，按固定交付格式汇报。遇到端口冲突、镜像不可用或环境限制，标记 [!] 并说明最小修复方案。
```

---

## Step 2：IdP、租户、ACL 与 PDP

**状态**：`[x]` AI 自验收通过，待人工签收  
**依赖**：Step 1 已人工签收  
**目标**：先建立权限边界，再允许任何文档进入系统。

### 本步做什么

1. 在 Compose 增加 Keycloak，使用可重复导入的测试 realm。
2. 建立固定测试身份：
   - `admin`：管理权限；
   - `alice`：finance 组，可见 finance 文档；
   - `bob`：hr 组，不可见 finance 文档；
   - `carol`：两个组，验证多组和 deny 优先。
3. 实现 JWT/JWKS 验证、租户上下文和 `PrincipalContext`；禁止信任前端传入的 user_id/tenant_id/group_ids。
4. 实现 ACL 数据模型和 PDP：资源 + principal/group + allow/deny + tenant + security_domain + authz_generation；deny 优先。
5. 实现批量授权接口或库，并支持“用户组成员变化后提升 authz_generation”。
6. 建立策略测试矩阵：跨租户、deny 优先、组继承、未知资源 fail closed。
7. 实现最小管理 API：创建测试文档资源 ACL（不实现上传）。

### 产物

- Keycloak realm 与测试用户
- Principal 中间件
- PDP / ACL schema
- 权限测试套件
- ACL 管理 API

### 验收

```bash
make up
make test-security
make test-acl-matrix
```

最低要求：无 token 返回 401；伪造 tenant/user 头无效；bob 不能读取 finance 资源；deny 覆盖 allow；未知 ACL 默认拒绝。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计文档、计划和仓库，只执行 Step 2。Step 1 必须已人工签收。

加入 Keycloak 测试 IdP，建立 admin/alice/bob/carol 固定身份和组关系；实现服务端 PrincipalContext、JWT/JWKS 校验、ACL/PDP、deny 优先和 authz_generation。安全边界必须在代码中执行，不能只靠 prompt 或前端隐藏。写权限矩阵测试，覆盖跨租户、组继承、deny 覆盖、未知资源 fail closed。暂不实现文档上传。

运行 make test-security 和 make test-acl-matrix，粘贴真实输出。更新进度并提交独立 commit；任何权限测试失败都必须保持 [!]，不得通过跳过测试完成。
```

---

## Step 3：上传、隔离扫描与可靠任务队列

**状态**：`[x]` AI 自验收通过，等待人工签收  
**依赖**：Step 2 已人工签收  
**目标**：安全接收多格式文件，并把“文件已接收”和“内容已发布”严格分开。

### 本步做什么

1. 实现上传 API：multipart、文件大小限制、MIME + magic + 扩展名一致性、租户配额。
2. 加入 ClamAV 隔离扫描容器；扫描失败或不可用时不进入解析。
3. 防范压缩炸弹、路径穿越、嵌套压缩包和伪装文件；限制文件名长度。
4. 原文写入 MinIO 不可变对象键：`tenant/doc/version/content_hash`。
5. 建立 PostgreSQL outbox + Job 表，支持幂等键、状态机、重试、指数退避、死信、优先级和 `FOR UPDATE SKIP LOCKED`。
6. 实现文档状态 API：uploaded/scanned/parsing/quality_review/indexed/published/blocked/failed。
7. 建立完整文档治理 API（ADR-0004）：上传后设置业务域、权威级别、生效时间和 ACL，并提供文档/版本列表查询、状态机只读视图与租户配额管理（普通用户不能自行提权）。
8. 建立上传测试：合法 PDF/DOCX/MD、超限文件、伪装 MIME、EICAR 测试文件、重复文件。

### 产物

- 上传 API
- 隔离区和 ClamAV
- 对象存储适配器
- Job/outbox 状态机
- 文档状态与 ACL 管理 API
- 安全上传测试

### 验收

```bash
make up
make test
make test-security
make test-upload
```

验收必须证明：恶意文件不会进入解析；ClamAV 不可用时 fail closed；任务重试不会创建重复文档版本；状态转换不可从 failed 直接跳到 published。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计文档、计划和仓库，只执行 Step 3。Step 2 必须已人工签收。

实现安全上传、ClamAV 隔离扫描、MinIO 不可变原文、PostgreSQL outbox + 可靠 Job 队列、文档状态机和完整治理 API（ADR-0004，含文档/版本查询、状态视图与配额管理）。严格区分“原文已保存”和“索引已发布”；扫描失败、ACL 不完整或文件不可信时必须阻断。不得把上传文件直接交给解析器或浏览器预览。

写并运行上传、恶意文件、任务幂等、状态机测试，运行 make test、make test-security、make test-upload 并粘贴输出。更新进度、提交独立 commit。若 ClamAV 或容器环境不可用，[!] 停止并说明，不得用假扫描通过。
```

---

## Step 4：混合解析与 DocumentIR

**状态**：`[x]` 已完成（人工签收于 2026-11-17：用户授权 AI 会话内预签，最后统一复核）  
**依赖**：Step 3 已人工签收  
**目标**：把至少 PDF、DOCX、Markdown/TXT 变成带结构、页码、坐标和质量信息的统一文档表示。

### 本步做什么

1. 建立 Python ingestion worker，消费 Job，更新真实解析状态。
2. 格式矩阵按设计 §4.1 全量落地（ADR-0004，音视频除外）：TXT、Markdown、HTML、JSON、XML；DOCX、XLSX、PPTX（旧格式先安全转换）；文本型/扫描型/混合型 PDF；CSV、TSV；图片（PNG/JPEG/TIFF/WebP，OCR）；EML/MSG 邮件（含附件血缘）；ZIP 受控展开（嵌套深度/展开大小/逐文件扫描）。不支持的格式明确失败，不允许「解析为空但状态成功」。
3. 建立 DocumentIR v1：block 类型、标题层级、页码、bbox、表格行/列、列表、图片、语言、置信度。
4. 实现格式专用解析器：
   - PDF：版式与阅读顺序 + 页码/坐标；
   - DOCX：标题、段落、表格、页眉页脚、批注；
   - Markdown/TXT：编码和标题结构。
5. 实现 OCR 和视觉复核适配器接口；真实 VLM 可后接，但低置信度必须进入 `quality_review`，不能伪装通过。
6. 实现质量门禁：空文档、文本覆盖率、空白页比例、表格完整性、OCR 置信度、解析器异常。
7. 固定解析器版本、OCR 版本和 DocumentIR schema 版本。
8. 建立 golden fixtures 和解析回归测试。

### 产物

- Python Worker
- DocumentIR v1
- PDF/DOCX/Markdown/TXT 解析器
- OCR 适配器
- 质量门禁与复核队列
- 解析 fixtures 与 pytest

### 验收

```bash
make up
make test
make test-parse
make test-quality
```

最低要求：所有 fixture 有页/块/坐标；空文档、损坏 PDF、低 OCR 置信度不能自动 published；重复解析同一原文的 DocumentIR hash 可重复。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计文档、计划和仓库，只执行 Step 4。Step 3 必须已人工签收。

实现 Python ingestion worker 和 DocumentIR v1，格式按设计 §4.1 全量落地（ADR-0004，音视频除外：TXT/MD/HTML/JSON/XML、DOCX/XLSX/PPTX、PDF 三型、CSV/TSV、图片 OCR、EML/MSG、ZIP 受控展开）。必须保留页码、bbox、标题层级、表格结构、语言和解析置信度。实现质量门禁、低置信度复核队列和解析器版本化。真实视觉模型不可用时保留明确适配器并阻断低置信度发布，不能用猜测文本填充。

建立 golden fixtures 并运行 make test、make test-parse、make test-quality，粘贴真实输出。更新进度并提交独立 commit；无法可靠解析的文件应 fail closed，不得以空内容成功。
```

---

## Step 5：切块、索引代际与可见性发布

**状态**：`[x]` 已完成（人工签收于 2026-11-17：用户授权 AI 会话内预签，最后统一复核）  
**依赖**：Step 4 已人工签收  
**目标**：把可信 DocumentIR 变成可检索、可撤销、可重建的原文索引。

### 本步做什么

1. 实现结构感知切块与父子关系；表格按表头/单位/行组组织；保存证据定位。
2. 建立 OpenAI 兼容 embedding 适配器；CI 使用确定性 embedding mock，真实 provider 通过环境变量配置。
3. 配置 OpenSearch mapping：BM25 字段、k-NN 向量、tenant、ACL token、security_domain、状态、版本、时效、index_generation。
4. 实现索引代际：building/ready/active/retired，蓝绿构建和 manifest 激活。
5. 实现 `QueryVisibilityManifest`、fencing token、单文档 current/fallback 更新流程。
6. 实现删除/撤权阻断栅栏和 tombstone；迟到任务不得复活旧版本。
7. 实现索引对账：文档数、chunk 数、ACL 抽样、当前版本数。

### 产物

- 切块器与上下文前缀接口
- embedding 适配器
- OpenSearch mapping 与索引器
- 索引代际和 manifest
- 删除/撤权栅栏
- 索引测试与对账脚本

### 验收

```bash
make up
make test-index
make test-visibility
make reconcile
```

验收必须证明：无 ACL 的 chunk 不会进入查询索引；新版本未激活时旧版本仍可查；删除/撤权后旧内容无法被激活；索引代际切换不导致空窗或旧版本复活。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 5。Step 4 必须已人工签收。

实现结构感知切块、父子块、OpenAI 兼容 embedding 适配、OpenSearch raw 索引、索引代际、QueryVisibilityManifest、fencing token、删除/撤权阻断和索引对账。CI 不得依赖真实外部模型；用确定性 mock 验证链路，生产 provider 通过配置接入。任何无法确认 ACL 或版本的内容必须 fail closed。

运行 make test-index、make test-visibility、make reconcile，并粘贴真实输出。更新进度和独立 commit；若 OpenSearch 中文分析器或 k-NN 环境不可用，记录 [!] 和最小修复，不得伪造索引成功。
```

---

## Step 6：混合检索、重排、证据与引用 API

**状态**：`[x]` 已完成（人工签收于 2026-11-17：用户授权 AI 会话内预签，最后统一复核）  
**依赖**：Step 5 已人工签收  
**目标**：把索引变成可解释、可引用、默认拒绝越权的问答链路。

### 本步做什么

1. 实现 `/query` API：principal 解析、查询规范化、确定性路由、直接 RAG 默认路径。
2. 实现 BM25 + 向量并行召回，每个子查询都执行 tenant/ACL/版本/时效前置过滤。
3. 实现 RRF 融合；deterministic 重排作为内置回退，cross-encoder HTTP 重排适配器完整实现并接入配置（真实 provider 经环境变量配置，CI 用确定性 mock，ADR-0004）。
4. 实现父子块扩展、证据去重、多样性、冲突标记和 token 预算。
5. 实现 `EvidencePack` 和 `evidence_id`；引用必须回到原文版本、页码、bbox/表格位置。
6. 实现 OpenAI 兼容生成适配器：结构化 claims + evidence_ids；引用、版本和权限校验在代码中完成。
7. 实现不可回答、部分回答、冲突和拒答策略；不把 Wiki-only 或模型记忆当作事实。
8. 编写查询回归测试：精确编号、语义改写、无权限、无证据、过期版本。
9. 基于 Step 4 的文档 fixtures 建立独立 `tests/eval/pre-baseline.queries.jsonl`：每条包含 question 与人工固定的 gold block/evidence 定位，禁止从检索结果反推标注。脚本计算 Recall@k、MRR，并把数据 hash、索引/embedding mock 版本和“仅链路回归、不代表语义质量”的声明写入 `docs/eval/pre-baseline.md`；并入 `make test-retrieval`，作为 Step 11 真实质量基线前的防退化保护。

### 产物

- `/query` API
- 混合检索和 RRF
- 重排适配器
- EvidencePack
- 结构化生成与引用验证
- 检索回归测试、`tests/eval/pre-baseline.queries.jsonl` 与 `docs/eval/pre-baseline.md`

### 验收

```bash
make up
make test-retrieval
make test-citation
make test-query-security
```

至少通过：精确编号可命中；bob 查询不能出现 finance 证据；无证据问题能拒答；每个引用 ID 可打开且版本正确；`pre-baseline.queries.jsonl` 的标注不由检索结果生成；`docs/eval/pre-baseline.md` 记录可重复的 Recall@k/MRR，并明确它只验证链路与防退化，不代表真实语义质量。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 6。Step 5 必须已人工签收。

实现混合检索 query API：BM25 + 向量并行召回，三路前置过滤，RRF 融合，可插拔重排，父子块证据包，结构化 claim 生成，引用/版本/权限确定校验，部分回答和拒答。不得让 LLM 做最终授权，不得把未授权候选送进上下文。CI 用 mock 模型验证，不依赖真实网络。基于 Step 4 文档 fixtures 人工固定 tests/eval/pre-baseline.queries.jsonl（question + gold block/evidence），不得用检索输出反推标注；计算 Recall@k/MRR 并写入 docs/eval/pre-baseline.md，明确它只做链路与防退化回归，不代表语义质量，真实质量基线在 Step 11。

运行 make test-retrieval、make test-citation、make test-query-security，粘贴真实输出。更新进度并提交独立 commit；如果引用无法定位到页/块/表格，保持 [!]，不能以“答案看起来正确”替代引用验证。
```

---

## Step 7：完整可用 Web UI 与管理页（ADR-0003）

**状态**：`[x]` 已完成（人工签收于 2026-11-17：用户授权 AI 会话内预签，最后统一复核）  
**依赖**：Step 6 已人工签收  
**目标**：交付可日常使用的完整界面（ADR-0003：由「最小可用」升级），覆盖知识库核心流程，而不是只靠 curl。

### 本步做什么

1. 登录页接到 Keycloak，展示当前用户、租户、组和权限上下文；token 过期/刷新处理与统一 401 引导。
2. 上传页：选择文档、填写业务属性、查看安全扫描/解析/索引状态（uploaded/scanned/parsing/quality_review/indexed/published/blocked/failed 全状态机可视化）。
3. 问答页：显示答案、claims、引用、证据面板、版本和限制；证据可打开原文页/块定位。
4. 管理页：文档列表（筛选/搜索/分页）、解析质量、索引代际、复核队列、删除/撤权入口、ACL 管理与 authz_generation 操作入口（复用 Step 2 管理 API，仅 kb-admin 可见）。
5. 错误态：401/403、解析失败、无证据和冲突必须有明确 UI；本期不实现异步高风险人工问答流程，因此不伪造 `pending_review` 触发源。
6. 安全渲染：Markdown 禁止脚本、事件处理、未批准远程图片；链接显示目标。
7. 增加反馈按钮和 `POST /feedback`：只保存租户、principal、query_id、answer_hash、evidence_ids、反馈类型和脱敏问题摘要，默认不保存问题/回答/证据全文。反馈只进入待审核队列，不直接成为评测金标准；evidence 被删除或撤权时，关联反馈按 evidence/version 级联失效，管理页不回显失效内容。
8. 体验完成度（ADR-0003 新增）：导航与信息架构完整、加载态/空态/错误态齐备、文案统一，达到可日常使用水平；仍不做大而全门户（无 IM/多语言/主题定制/移动端专项/数据大盘）。
9. Playwright E2E：登录、上传、轮询状态、查询、打开引用、提交反馈、撤权后不可见（覆盖全部核心页面）。

### 产物

- Next.js Web（登录/上传/问答/证据/管理/反馈完整页面）
- 反馈 API 与待审核队列
- 安全渲染
- Playwright E2E（全流程）

### 验收

```bash
make up
make test-e2e
```

E2E 必须真实使用测试 IdP 和 fixture 文档；不能 mock 掉权限过滤；bob 登录后看不到 alice 的文档；反馈提交成功但默认日志和普通 UI 不显示敏感原文全文；删除/撤权关联 evidence 后，对应反馈不可回显；E2E 用例覆盖登录/上传/问答/证据/管理/反馈全部核心页面（ADR-0003 完整版要求）。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 7。Step 6 必须已人工签收。

按 ADR-0003 实现完整可用 Next.js Web：Keycloak 登录与权限上下文、上传与全状态机可视化、查询与证据面板、文档管理与复核队列、ACL/代际管理入口、删除/撤权入口、反馈按钮和 POST /feedback 待审核队列。反馈只存 query_id、answer_hash、evidence_ids、类型和脱敏摘要，不默认存问题/回答/证据全文；evidence 删除或撤权时反馈级联失效。UI 必须真实调用现有 API，不得在前端伪造权限或答案；本期不实现 pending_review 人工问答流程，不要造假触发源。Markdown/HTML 安全渲染，禁止脚本、事件和未批准远程资源。体验完成度按 ADR-0003：导航/加载态/空态/错误态齐备，可日常使用，但不做大而全门户。

编写并运行 Playwright E2E 覆盖全部核心页面：alice 可上传查询并打开引用、提交反馈，bob 不可见。运行 make test-e2e 并粘贴输出。更新进度、提交独立 commit；若 UI 只做静态假数据，不得标记完成。
```

---

## Step 8：权限、安全、删除与撤权加固

**状态**：`[x]` 已完成（AI 执行；人工签收预签：用户授权「歧义按推荐自决、预签签收，最后统一复核」）  
**依赖**：Step 7 已人工签收  
**目标**：把“功能可用”提升为“默认安全”，形成 M3 安全试点门禁。

### 本步做什么

1. 审计当前已有数据出口：检索、引用下载、页面图片、缓存、会话、日志、SSE 和调试接口。Agent 工具出口在 Step 10 建立后单独补齐同等审计。
2. 为每个出口加 PDP 复核和 fail closed；禁止用前端隐藏或模型提示代替授权。
3. 实现安全缓存键：tenant、principal/权限指纹、authz_generation、index_generation、模型/prompt 版本。
4. 删除/撤权/ACL 变更：同步阻断，异步 tombstone；高优先级事件与普通摄入任务隔离。
5. 增加提示注入 fixture：文档正文、图片 alt、表格、邮件和网页；验证注入内容不能操纵检索、引用获取、答案或 SSE。工具结果通道和“调用未注册工具”的测试留到 Step 10。
6. SSE 在终局验证前只发送安全进度；答案正文不绕过校验。
7. 日志/trace 脱敏；禁止原文全文、token、证据内容进入普通日志。
8. 写 `docs/runbooks/security-incident.md` 和越权应急处理脚本。

### 产物

- 全覆盖授权审计
- 安全缓存
- 撤权/删除栅栏
- Prompt injection 测试
- 安全审计与日志脱敏
- 事件响应 runbook

### 验收

```bash
make up
make test-security
make test-acl-matrix
make test-injection
make test-revocation
```

关键验收：跨租户泄露 0；撤权后旧缓存和旧会话不返回内容；删除任务失败时仍先阻断查询；检索/引用/SSE 不被注入内容操纵；SSE 不泄露未验证正文。注入与 Agent 工具越权的联合测试在 Step 10 单独执行。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 8。Step 7 必须已人工签收。

对当前已有数据出口做授权审计：检索、下载、图片、缓存、会话、日志、SSE。实现安全缓存、删除/撤权同步阻断和异步清理、提示注入 fixtures、日志脱敏和事件响应 runbook。Agent 工具出口尚未建立，不在此 Step 伪造或实现；留到 Step 10 单独审计。所有未知权限 fail closed；不要把安全做成前端按钮或 prompt 提示。

运行 make test-security、make test-acl-matrix、make test-injection、make test-revocation，粘贴真实输出。任何一项泄露风险未关闭都必须保持 [!]，不得以平均通过率掩盖。更新进度并提交独立 commit。
```

---

## Step 9：LLM Wiki、claim 权限与失效

**状态**：`[x]` 已完成（AI 执行；人工签收预签：用户授权「歧义按推荐自决、预签签收，最后统一复核」）  
**依赖**：Step 8 已人工签收  
**目标**：建立“可综合但不可替代原文”的派生知识层。

### 本步做什么

1. 建立 wiki_page、wiki_claim、claim_source_ref、dependency_edge 数据模型。
2. 只有在 DocumentPublished 后异步编译；按内容策略决定 wiki/no-op。
3. claim 区分 required/supporting source_refs；页面标题、摘要、snippet 独立可见性投影。
4. Wiki 索引与返回单元只允许 claim 或 ACL 同质片段，禁止全局页面全文。
5. 实现状态机：draft/published/stale/conflict/deprecated；来源更新/删除/撤权立即失效。
6. 实现审核队列：高风险 claim 人工审核，低风险抽样；好答案转 Wiki 必须重走来源和权限审核。
7. 实现 Wiki 检索回查 raw；Wiki 与原文冲突时以原文证据处理。
8. 加测试：混合 ACL 页面、标题泄露、撤权、旧 claim、冲突。

### 产物

- Wiki 数据模型
- 编译器与依赖图
- claim ACL/安全投影
- 审核、失效、回滚
- Wiki API 和完整管理 UI（ADR-0004：审核队列、失效视图、血缘视图，并入 ADR-0003 的同一 Web 应用）
- Wiki 测试

### 验收

```bash
make up
make test-wiki
make test-wiki-acl
make test-wiki-invalidation
```

验收必须证明：命中可见 claim 不会带出页面其他不可见内容；来源删除后 claim 立即不可用；未审核页面不参与事实回答；Wiki 命中必须回查原文。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 9。Step 8 必须已人工签收。

实现选择性 LLM Wiki：wiki_page/claim/source_refs/dependency_edge、异步编译、claim 级权限、安全页面投影、状态机、审核、失效和回滚。CI 使用确定性 mock 编译器验证状态机和权限，不依赖外部模型；真实编译通过已批准 provider 配置，缺凭据时真实 Wiki 保持草稿/阻断，不得用 mock 内容冒充真实知识。Wiki 只作为派生知识，不替代原文；页面标题、摘要、目录和 snippet 不得绕过 claim ACL。所有 Wiki 命中必须能回到当前原文。

运行 make test-wiki、make test-wiki-acl、make test-wiki-invalidation，粘贴真实输出。更新进度并提交独立 commit。若无法证明页面投影权限，保持 [!]，不要以“只显示命中 claim”作为安全证明。
```

---

## Step 10：自研 Harness 与有界 Agentic RAG

**状态**：`[x]` AI 自验收通过（人工签收 `[x]` 用户授权预签，最后统一复核）  
**依赖**：Step 9 已人工签收  
**目标**：让复杂问题可以多步补证，但 Agent 不能越权、不能无界循环、不能绕过终局验证。

### 本步做什么

1. 创建 `packages/agent-harness`，使用官方 `openai` npm 包和 Chat Completions 基线。
2. 实现 ModelGateway：`baseURL`、API key 环境变量、provider profile、超时、限流、重试、AbortSignal、usage。
3. 实现 ProviderProfile 契约测试：流式、Function Calling、JSON Schema、视觉、usage 可声明；ResponsesAdapter 可选。
4. 实现 ToolRegistry：`search_raw`、`search_wiki`、`fetch_evidence`、可选 `query_business_api`；默认只读，拒绝任意 shell/HTTP/SQL。
5. 实现预算预占：模型/工具/token/费用/轮次/deadline；单轮工具提议上限；循环检测；`finalizeOrDegrade`。
6. 实现 `protocolTranscript` 与 `EvidenceLedger` 分离，正确回写 assistant tool_calls 和 tool results。
7. 实现工具授权：schema → PDP → 参数校验 → 执行 → 证据账本；模型不能注入 principal。
8. 实现 SSE 进度与已验证答案；终局验证不通过时返回部分答案/拒答。
9. 用 mock provider 测试预算耗尽、非法 JSON、重复 call、越权工具、循环、降级和 transcript。
10. 增加 Agent 工具出口授权审计：工具入参、结果、证据写入、SSE 和日志均不能绕过 principal；注入 fixture 必须覆盖检索原文、Wiki、工具结果和伪造 tool 输出。

### 产物

- `agent-harness` 包
- OpenAI Chat Completions 适配器
- 工具注册表和授权中间件
- 预算/循环/降级
- 协议 transcript
- Agent API 和测试

### 验收

```bash
make up
make test-harness
make test-agent-security
make test-agent-budget
make test-agent-e2e
```

必须证明：模型无法指定其他 principal；越权工具被拒；一次返回大量工具提议不能突破预算；预算耗尽能降级；Chat Completions transcript 可被下一次请求正确使用；检索文档、Wiki 或工具结果中的注入不能诱导新增未授权工具或改变 principal。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 10。Step 9 必须已人工签收。

使用官方 openai npm 包实现自研 TypeScript harness：Chat Completions 兼容基线、工具注册表、PDP 授权、schema 校验、调用前预算预占、循环检测、协议 transcript/证据账本分离、可取消、SSE 安全进度和 finalizeOrDegrade。默认只读工具，禁止任意 shell/HTTP/SQL。模型只能提议工具，执行器决定是否执行。审计 Agent 工具出口：入参、结果、证据、SSE、日志均不能绕过 principal；注入 fixture 覆盖检索原文、Wiki、工具结果和伪造 tool 输出。

用 mock provider 和真实内部 fixture 运行 make test-harness、make test-agent-security、make test-agent-budget、make test-agent-e2e，粘贴真实输出。更新进度并提交独立 commit；任何越权、预算穿透或 transcript 错误均为 [!]，不得通过减少工具或放宽权限“修复”。
```

---

## Step 11：评测框架、种子集与 CI 门禁

**状态**：`[x]` 已完成（AI 自验收通过；人工签收见 §1 表——用户授权预签，最后统一复核）  
**依赖**：Step 10 已人工签收  
**目标**：让后续改动可比较、可回归、可阻止安全退化。

### 本步做什么

1. 建立 eval_case schema：corpus_snapshot、question、principal_fixture、gold_evidence、expected_answer、answerability、tags、risk。
2. 生成/整理至少 120 条种子用例（测试 fixture 级别，ADR-0004），覆盖精确事实、语义改写、无证据、版本、表格、权限和提示注入；不足的业务样本必须明确标记待补。
3. 建立双模式评测：
   - **CI 管道/安全回归**：mock 模型和确定性 embedding，可频繁运行，只用于验证链路、权限、引用 ID 和状态机；
   - **真实质量基线**：真实 Chat 模型 + 真实 embedding，可选真实重排，用于正确性、忠实度、拒答和消融。录制响应只能做回归，不能代替质量基线。
4. 输出指标：Recall@k、nDCG@k、MRR、证据 precision/recall、引用正确率、回答正确性、拒答质量、ACL 泄露、延迟、token 和成本；mock 模式不得报告“回答质量”。
5. 建立安全硬门禁：跨租户/越权泄露必须 0；撤权、删除、注入失败阻断。
6. 建立消融配置：baseline、+rerank、+Wiki、+Agent；真实模型下输出同一快照对比。
7. 接入 CI：仅有 `make eval-ci`、安全门禁通过才允许合并；真实质量基线报告写入 `docs/eval/baseline.md`，记录 provider、模型、embedding、prompt、索引和语料版本。

### 产物

- eval schema 和 runner
- 50+ 种子用例
- CI 回归与真实质量基线
- 指标报告
- 安全/质量门禁
- CI 集成
- `docs/eval/baseline.md`

### 验收

```bash
make up
make eval-ci
make eval-security
make eval-baseline
```

验收必须证明：`make eval-ci` 在 mock 下可重复；`make eval-security` 泄露即非零退出；`make eval-baseline` 使用真实已批准 provider/embedding 产出质量报告。缺少真实模型凭据或 embedding 配置时，本 Step 标 `[!]`，不能用 mock 结果冒充质量基线。每个切片与总结果、模型/prompt/索引/parser 版本和语料快照必须写入报告。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 11。Step 10 必须已人工签收。

建立可重复评测框架和至少 120 条 fixture 种子用例（ADR-0004），覆盖事实、改写、版本、表格、无证据、权限、撤权和注入。严格区分两种模式：CI 使用 mock 验证管道/安全，不报告回答质量；真实质量基线必须使用已批准的 Chat 模型和 embedding，输出 Recall/nDCG/MRR、证据、引用、答案、拒答、安全、延迟和成本。禁止用录制响应或 mock 结果充当质量基线。安全泄露必须硬失败；报告记录语料/parser/index/prompt/embedding/model 版本。未验证样本必须标记，不得冒充人工金标准。

运行 make eval-ci、make eval-security、make eval-baseline，粘贴真实输出和报告路径。若缺少真实模型/embedding 凭据，保持 [!] 并说明需要什么；若安全门禁失败也不得降低门禁。更新进度并提交独立 commit。
```

---

## Step 12：可观测性、压测、备份恢复与发布基线

**状态**：`[x]` 已完成（AI 自验收通过；人工签收见 §1 表——用户授权预签，最后统一复核）  
**依赖**：Step 11 已人工签收  
**目标**：形成可交接、可诊断、可恢复、可回滚的企业级试点候选版本。

### 本步做什么

1. 接入 OpenTelemetry Trace：API → 路由 → 检索 → 重排 → PDP → Agent/模型 → 引用验证；默认脱敏。
2. 指标：查询延迟、错误率、降级率、索引延迟、任务积压、撤权传播、token/成本、ACL 拒绝数。
3. 建立 Prometheus/Grafana 或等价本地看板；区分简单查询和 Agent 查询。
4. 写 k6 压测脚本：普通查询、上传、混合并发；记录 P50/P95/P99、错误率、资源瓶颈。
5. 建立备份与恢复：PostgreSQL、MinIO、OpenSearch mapping/索引重建；至少执行一次本地恢复演练。
6. 建立蓝绿索引重建、回滚、模型/prompt 配置回滚 runbook。
7. 构建多阶段 Docker 镜像，固定版本和 non-root；加入依赖/镜像安全检查。
8. 写最终 `README`、架构边界、部署说明、故障处理、已知限制和试点验收清单。

### 产物

- Trace/metrics/dashboards
- 压测脚本和报告
- 备份恢复演练记录
- 蓝绿与回滚 runbook
- 容器镜像与安全检查
- 试点交接文档

### 验收

```bash
make up
make test
make test-security
make test-agent-e2e
make test-e2e
make eval-ci
make eval-security
make eval-baseline
make perf-smoke
make backup-restore-check
```

所有验收必须真实执行；恢复演练要证明文档、ACL、Wiki 血缘和索引代际可恢复；压测报告不得用“本地很快”代替数据。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 12。Step 11 必须已人工签收。

补齐 OpenTelemetry、指标看板、k6 压测、备份恢复、蓝绿索引重建/回滚、non-root 镜像、依赖检查和试点交接文档。所有 trace/日志脱敏；恢复必须覆盖文档、ACL、Wiki 血缘和索引代际。不要宣称完成等保、生产多活或正式合规。

运行 make test、make test-security、make test-agent-e2e、make test-e2e、make eval-ci、make eval-security、make eval-baseline、make perf-smoke、make backup-restore-check，粘贴真实输出和报告。更新进度并提交独立 commit；任何恢复失败或未脱敏日志均为 [!]。
```

---

## Step 13（可选）：GraphRAG 对照实验

**状态**：`[x]` 实验完成，结论**不采用**（无净收益；保留实验记录与报告，不接入默认链路。人工签收见 §1 表——用户授权预签，最后统一复核）  
**依赖**：Step 12 已人工签收 + 评测触发条件成立  
**触发条件**：Step 11 评测显示多跳/关系/全语料归纳切片仍有明确缺口，且 raw + Wiki + bounded Agent 无法在预算内解决。

### 本步做什么

1. 固定一个小型、安全域隔离的图数据集。
2. 建立实体/关系抽取、实体去重、来源血缘、ACL 继承。
3. 实现 Local Search 或受控多跳查询；不生成跨安全域全局摘要。
4. 与 raw 基线、Wiki、Agent 做同快照消融。
5. 只有目标切片有净收益且权限/延迟/成本可接受，才进入后续产品化。

### 验收

```bash
make up
make test-graph
make eval-graph
```

如果没有明确净收益，保留实验报告并停止，不把 GraphRAG 加入默认路径。

### 交给 AI 的提示词（仅在人工强制指定本步时使用；默认走 §0.0）

```text
读取设计和计划，只执行 Step 13。只有主计划 Step 12 已签收且评测报告证明关系/多跳切片存在缺口时才执行。

在隔离数据集上实现最小 GraphRAG 实验，保留来源血缘、安全域和可撤销性；不生成跨权限域摘要。与 raw/Wiki/Agent 同快照对照，运行 make test-graph、make eval-graph。若没有净收益，明确报告“不采用”并停止，不得为了技术完整度强行并入默认链路。
```

---

## 5. 每步人工签收清单

完成一个 Step 后，你只需要检查以下几项：

- [ ] AI 是否先输出了执行宣言，且判定的 Step 与 §1 表一致（没有擅自跳步或续做下一步）。
- [ ] AI 是否真的运行了验收命令，并给出非伪造的输出。
- [ ] 是否产生了超出本 Step 范围的大量代码或架构改动。
- [ ] 是否通过删除/跳过测试让结果变绿。
- [ ] 是否存在权限、密钥、原文或证据进入日志/trace。
- [ ] 是否只更新了 §1 表和 Step 头部状态（没有另建进度文件、没有改“人工签收”）。
- [ ] 是否按 `step(N): ...` 提交独立 commit，可回滚。
- [ ] 是否明确列出未完成、假设、外部依赖和已知限制。

签收后，把对应行的“人工签收”改为 `[x]`。下一个 AI 会话会自动识别并推进到下一步，你不需要告诉它做哪一步。

---

## 6. 推荐实际推进顺序

最小风险路线：

```text
Step 0 → 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12
```

不要改变以下顺序：

- 先身份/ACL，再上传；
- 先安全上传，再解析；
- 先索引可见性，再问答；
- 先原文引用和权限，再 Wiki；
- 先安全与评测，再让 Agent 扩大能力；
- GraphRAG 最后，且必须由评测触发。

完成 Step 12 后，你可以得到一个可运行、可演示、可评测的企业级试点基线。下一阶段再决定是否接入真实 IdP、生产文档源、正式评测集、专用重排模型和生产高可用。

---

## 7. 一句话总结（给 AI 的最后提醒）

> 你不是来问“做什么”的。读 §1 表，找到第一个“人工签收 ≠ `[x]`”的 Step，做它，跑验收，更新表，提交 `step(N):`，然后停下。人工负责签收，你负责一个 Step。

---

## 附录 A：`scripts/next_step.py` 参考实现

Step 0 可以直接落地这份脚本到仓库 `scripts/next_step.py`。它只读计划文档，不写任何状态；计划路径默认取仓库根目录下的同名文件，可用环境变量 `KB_PLAN` 覆盖。

```python
#!/usr/bin/env python3
"""只读解析实施计划 §1 进度表，输出当前应执行的 Step。不写入任何状态。"""
import json
import os
import re
import sys
from pathlib import Path

PLAN = Path(os.environ.get(
    "KB_PLAN",
    Path(__file__).resolve().parents[1] / "企业级知识库_可运行实施计划与AI任务包.md",
))
ROW = re.compile(
    r"^\|\s*(\d{1,2})\s*\|([^|]*)\|([^|]*)\|"
    r"\s*`\[(.)\]`\s*\|\s*`\[(.)\]`\s*\|([^|]*)\|\s*([^|]*)\|"
)
ACTION = {" ": "execute", "~": "continue", "x": "await_signoff", "!": "blocked"}


def load_rows():
    rows = []
    for line in PLAN.read_text(encoding="utf-8").splitlines():
        m = ROW.match(line.strip())
        if m:
            rows.append({
                "step": int(m.group(1)),
                "name": m.group(2).strip(),
                "ai": m.group(4),
                "human": m.group(5),
                "commit": m.group(6).strip(),
                "note": m.group(7).strip(),
            })
    if not rows:
        sys.exit(json.dumps({"error": "进度表解析失败：请检查 §1 表格式"}, ensure_ascii=False))
    return sorted(rows, key=lambda r: r["step"])


def main():
    rows = load_rows()
    current = next((r for r in rows if r["human"] != "x"), None)
    if current is None:
        print(json.dumps({"step": None, "action": "done"}, ensure_ascii=False))
        return

    drift = []
    for r in rows:
        if r["step"] < current["step"] and (r["ai"] != "x" or r["human"] != "x"):
            drift.append(f"Step {r['step']} 出现在 Step {current['step']} 之前但未双签")
        if r["step"] > current["step"] and (r["ai"] == "x" or r["human"] == "x"):
            drift.append(f"Step {r['step']} 越级完成，而 Step {current['step']} 尚未签收")
    if drift:
        print(json.dumps({
            "step": current["step"],
            "action": "drift",
            "reason": "；".join(drift),
        }, ensure_ascii=False))
        return

    if current["step"] == 13 and "启用" not in current["note"]:
        print(json.dumps({"step": 13, "action": "skip_optional"}, ensure_ascii=False))
        return

    print(json.dumps({
        "step": current["step"],
        "name": current["name"],
        "ai_status": f"[{current['ai']}]",
        "human_signed": f"[{current['human']}]",
        "action": ACTION.get(current["ai"], "drift"),
        "note": current["note"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
```

使用约定：

- `action: execute` → 执行该 Step；`continue` → 续做未完成部分；`await_signoff` → 停下等人工签收；`blocked` → 报告阻塞原因；`drift` → 输出漂移报告；`done` → 主计划完成。
- 脚本只做判定，不做签收，也不能替代 §0.4 的证据检查。
- 任何情况下不得让脚本自动改写 §1 表。
