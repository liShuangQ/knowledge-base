# 企业级知识库系统：可信 RAG、Agentic RAG 与 LLM Wiki 架构设计

> **文档状态**：技术评审稿 v2.0  
> **日期**：2026-11-16  
> **前置文档**：《企业级知识库：混合检索与 LLM Wiki 共存架构设计》v1.0  
> **目标读者**：产品负责人、架构师、后端/算法工程师、安全与权限负责人、知识运营与评测负责人  
> **设计范围**：多格式知识摄入、混合检索、LLM Wiki、可选 GraphRAG、有界 Agentic RAG、OpenAI 兼容智能体 harness、权限、安全、评测与运营

---

## 0. 执行摘要

### 0.1 最终推荐

企业级知识库不应以“向量库 + 大模型”作为完整架构，也不应让所有问题都进入 Agent。推荐采用以下组合：

1. **可信原文与业务权威源**：文档原文是文档知识的举证依据；库存、订单、经营指标等实时事实由业务 API/SQL 负责。
2. **高质量知识摄入**：安全隔离、混合格式解析、DocumentIR、结构感知切块、解析质量门禁和原子索引发布。
3. **混合检索底座**：BM25 + 向量 + 元数据/ACL 前置过滤 + RRF/带权融合 + 重排 + 父子上下文 + 原文引用。
4. **LLM Wiki 派生知识层**：沉淀实体、概念、综述和冲突，但每个 claim 都有来源血缘、权限、版本、状态和审核记录。
5. **有界 Agentic RAG**：只对复杂问题启用，具备路由、预算、证据账本、循环终止、工具授权和失败降级；默认只读。
6. **GraphRAG 按需启用**：只针对实体关系、多跳和全语料归纳问题，且必须通过独立评测证明收益。
7. **权限贯穿全链路**：身份来自企业 IdP，文档权限来自源系统；检索、原文回查、Wiki、Graph、缓存、会话、引用下载和日志均不能绕过授权。
8. **评测驱动优化**：先建立可信基线和安全硬门禁，再通过消融实验决定是否增加上下文化、Wiki、Agent 或 Graph。

> **“效果最好”不等于把所有技术叠加到每次请求上，而是让每种问题走经过评测证明最有效的最小链路。**

### 0.2 已确认的关键决策

| 决策项 | 已选方向 | 设计含义 |
|---|---|---|
| 生成模型接入 | **OpenAI 兼容优先** | 使用官方 `openai` npm 包；以 Chat Completions + Function Calling 为通用基线，`baseURL` 可配置；Responses API 作为可选适配器 |
| 智能体实现 | **TypeScript 自研 harness** | 不依赖高层 Agent 框架；自管工具循环、状态、权限、预算、流式、重试、追踪和结构化校验 |
| 身份与文档权限 | **现有 IdP + 源系统 ACL** | OIDC/SAML 接入身份，同步用户组和源 ACL；知识库不自建一套孤立权限事实源 |
| 检索存储 | **统一搜索引擎** | 默认 OpenSearch/Elasticsearch 承载 BM25、向量、元数据和 ACL 前置过滤；通过 RetrievalGateway 隔离产品绑定 |
| 文档解析 | **混合解析** | 本地专用解析器/OCR 为主，困难页面按需视觉模型或文档 AI 复核，统一输出 DocumentIR |
| Agent 权限 | **默认只读、有界执行** | 写操作、外部通信和高影响动作不属于本期 RAG 能力，未来必须独立审批与授权 |
| Wiki | **选择性编译、风险分级审核** | 稳定且高价值知识优先，不对所有文档机械生成摘要 |
| GraphRAG | **可选增强层** | 不作为默认路径，不做跨权限域的全局摘要 |

---

## 1. 对前置文档的评审

### 1.1 应保留的核心设计

前置文档的主线正确，以下部分应原样保留并继续细化：

- 原文不可变、Wiki 是可重建的派生视图。
- raw 与 Wiki 双命名空间参与检索，最终事实回查当前原文。
- 文档变化后“立即失效、异步增量重编”，而非全量实时重算。
- Wiki claim 绑定 `source_refs`，并维护来源到页面依赖图。
- 精确事实优先 raw，综合问题可利用 Wiki，实时业务事实走 API/SQL。
- 普通用户不选择底层索引技术，由管理员按内容策略治理。
- 评测覆盖不可回答、时效、冲突、删除和越权场景。

LLM Wiki 原始构想主要面向个人知识库，提供 Raw Sources、Wiki、Schema 以及 Ingest、Query、Lint 等抽象。前置文档已经补充了企业所需的版本和血缘；本设计继续补齐权限、安全、质量、可靠性和评测，不能把个人 Wiki 模式直接等同于企业生产方案。

### 1.2 需要修正或补足的设计

| 前置设计或缺口 | 风险 | 本设计修正 |
|---|---|---|
| “一个事实源”表述过宽 | 实时业务事实并不存在于文档中 | 改为“每类事实有明确权威源”；文档原文与业务系统各负其责 |
| “统一检索引擎”容易被理解为强制单一物理产品 | 阻碍后续扩展和替换 | 统一的是逻辑检索平面；本期物理实现选择统一搜索引擎 |
| 上传后“立即可检索” | 恶意文件、错误 ACL 或解析失败内容可能提前发布 | 安全扫描、解析质检、ACL 完整性校验通过后，才原子发布 |
| Wiki 页面只继承“最严格权限” | 页面过度封锁；复杂权限下难以维护；claim 粒度仍可能泄露 | claim 级权限 + 安全域分片 + 查询时逐 claim 过滤 |
| 只强调检索前 ACL | 原文回查、缓存、图谱、日志和引用下载仍可能泄露 | 每个数据出口独立授权，检索后、入 prompt 前再批量 PDP 复核 |
| `source_refs` 只定位 chunk | 引用可能无法证明具体句子，也难以处理表格和扫描件 | 增加页码、坐标、文本偏移、表格单元格、证据片段哈希 |
| 解析只列“OCR/表格处理” | 多格式效果不可控，失败可能静默进入索引 | 统一 DocumentIR、格式专用管线、置信度、覆盖率和人工复核队列 |
| 混合检索缺少中文与业务词法策略 | 制度编号、型号、缩写和中英混合查询效果不稳定 | 中文分析器、精确字段、实体词典、同义词和字段权重独立治理 |
| Agentic RAG 只是路由项 | 容易形成无界循环、成本失控和工具越权 | 有界状态机、证据账本、预算、终止条件、逐工具授权和直接 RAG 降级 |
| 缺少提示注入与知识投毒威胁模型 | 文档内容可能操纵 Agent 或诱导数据外泄 | 所有检索内容视为不可信数据；模型不做权限边界；执行层确定性校验 |
| 缺少索引和模型代际 | parser、embedding 或 prompt 升级后无法稳定重建和回滚 | 全链路版本化，蓝绿重建、索引别名切换、旧代际只读保留 |
| 评测只有平均效果指标 | 平均分可能掩盖高危泄露和关键切片退化 | 安全硬门禁 + 分切片指标 + 消融实验 + 线上灰度 |

---

## 2. 目标、非目标与设计原则

### 2.1 系统目标

- **正确**：优先找到当前、权威、完整的证据，答案不超出证据。
- **可举证**：事实性 claim 可定位到原文页码、区域或结构化位置。
- **安全**：默认拒绝跨租户、越权、撤权后旧缓存和派生知识泄露。
- **可治理**：文档、Wiki、Graph、prompt、模型和索引均可版本化、审核、回滚和审计。
- **可评测**：每个优化都有离线证据、分切片收益和线上灰度结果。
- **可运营**：解析失败、知识冲突、权限变化、成本异常和过期内容均有处理队列。
- **可演进**：模型、搜索引擎、解析器和 Agent 工具通过接口解耦。

### 2.2 非目标

- 本期不让 Agent 自主执行付款、发信、删改业务数据等高影响动作。
- 本期不为了“完整”而默认建设全量知识图谱。
- 本期不通过微调替代检索、权限或证据校验。
- 本期不支持任意非 OpenAI 格式的生成模型协议；内部 embedding/reranker 服务不被迫套用 Chat Completions。
- 本期不允许普通用户把聊天答案直接发布为权威 Wiki。

### 2.3 核心原则

1. **证据优先于流畅**：无法举证时，宁可选段回答、说明缺口或拒答。
2. **权限优先于召回**：不可见内容不能先进入候选集再依赖模型忽略。
3. **确定性控制优先于模型自觉**：授权、预算、工具参数、循环次数由代码执行。
4. **简单查询走简单链路**：Agent、Graph 和多查询扩展必须证明必要。
5. **派生知识必须可失效**：Wiki、Graph、摘要、缓存和会话记忆都不是新的事实黑箱。
6. **先质量基线，再复杂增强**：解析和检索基线不稳定时，Agent 只会放大问题。

---

## 3. 总体架构

```mermaid
flowchart TB
    U[员工 / 管理员 / 业务应用] --> API[Knowledge API Gateway]
    IDP[企业 IdP<br/>OIDC / SAML / 用户组] --> API

    subgraph INGEST[知识摄入与治理平面]
        SRC[上传 / 源系统连接器] --> Q[隔离区<br/>病毒扫描 / DLP / 格式与大小校验]
        Q --> P[混合解析<br/>专用解析器 / OCR / 视觉复核]
        P --> IR[DocumentIR<br/>结构 / 页码 / 坐标 / 质量]
        IR --> CH[结构切块 / 上下文化 / Embedding]
        CH --> RAW[raw 混合索引]
        RAW --> PUB[DocumentPublished 事件]
        PUB --> WC[Wiki 编译器<br/>影响分析 / claim / 冲突 / 审核]
        WC --> WIKI[wiki claim / 安全片段索引]
        PUB -.按需.-> KG[实体关系与 GraphRAG]
    end

    Q --> OBJ[(不可变原文与页面对象存储)]
    OBJ --> P
    INGEST --> META[(PostgreSQL<br/>来源 / 版本 / ACL / 任务 / 血缘 / 评测)]
    RAW --> SEARCH[(OpenSearch / Elasticsearch<br/>统一逻辑索引代际)]
    WIKI --> SEARCH
    KG -.-> GRAPH[(可选图存储)]

    subgraph QUERY[查询与答案平面]
        API --> AUTH[Principal Context<br/>租户 / 用户 / 用户组 / 授权代际]
        AUTH --> ROUTER[查询理解与确定性路由]
        ROUTER --> DIRECT[直接混合检索]
        ROUTER -.复杂问题.-> AGENT[有界 Agent Runtime]
        AGENT --> TOOLS[只读工具注册表<br/>search / fetch / graph / business API]
        DIRECT --> EVIDENCE[证据收敛<br/>RRF / 重排 / 父块 / 去重 / 冲突]
        TOOLS --> EVIDENCE
        SEARCH --> DIRECT
        SEARCH --> TOOLS
        GRAPH -.-> TOOLS
        TOOLS --> BIZ[业务 API / SQL]
        EVIDENCE --> VERIFY[PDP 复核 / 引用支持度 / 时效检查]
        VERIFY --> ANSWER[答案 / 部分答案 / 拒答<br/>引用 / 反馈 / 审计]
    end

    ROUTER --> HARNESS[OpenAI-compatible Model Gateway<br/>自研 TypeScript Harness]
    AGENT --> HARNESS
    WC --> HARNESS
    EVAL[离线评测 / 安全回归 / 灰度发布] --> INGEST
    EVAL --> QUERY
    INGEST --> OBS[指标 / Trace / 审计 / 成本]
    QUERY --> OBS
```

### 3.1 组件职责

| 组件 | 核心职责 | 不应承担的职责 |
|---|---|---|
| API Gateway | 认证、限流、租户解析、请求追踪、SSE | 根据前端传入的用户 ID 直接授权 |
| Source Registry | 文档身份、版本、权威级别、有效期、源 ACL、删除状态 | 保存可变的“当前原文”覆盖历史 |
| Ingestion Pipeline | 安全处理、解析、质检、切块、索引任务编排 | 在质检前发布检索内容 |
| RetrievalGateway | 统一检索、过滤、融合、证据获取 | 把产品特定 DSL 泄露给 Agent |
| Wiki Compiler | 影响分析、claim 生成、血缘、冲突、审核与发布 | 生成无来源的长期事实 |
| Agent Runtime | 计划、工具循环、预算、证据账本、终止与降级 | 自己决定用户是否有权限 |
| Model Gateway | OpenAI 兼容调用、能力配置、重试、超时、用量和模型路由 | 直接执行任意模型返回的工具调用 |
| Policy Engine / PDP | 用户、租户、资源、动作和环境授权 | 使用 LLM 打分替代确定性授权 |
| Evaluation Service | 数据集、快照、离线指标、安全回归、灰度对比 | 只用单一 LLM Judge 平均分决定上线 |

---

## 4. 多格式知识摄入设计

### 4.1 格式支持矩阵

| 类别 | 示例 | 处理重点 |
|---|---|---|
| 文本与 Web | TXT、Markdown、HTML、JSON、XML | 编码、正文抽取、标题层级、链接、代码块、不可见内容 |
| Office | DOCX、XLSX、PPTX 及旧格式 | 样式、批注、页眉页脚、表格、工作表、公式、演讲者备注；旧格式先安全转换 |
| PDF | 文本型、扫描型、混合型 | 阅读顺序、页面坐标、OCR、跨页表格、公式、图片和隐藏层 |
| 表格数据 | CSV、TSV、XLSX | 表头、单位、数据类型、公式与显示值；大型数据优先结构化查询而非盲目切块 |
| 图片 | PNG、JPEG、TIFF、WebP | OCR、图中文字、图注、视觉复核、提示注入风险 |
| 邮件 | EML、MSG | 发件人、时间、主题、正文与附件血缘；邮件正文仍是不可信内容 |
| 音视频 | MP3、WAV、MP4 等，作为后续扩展 | 转写、说话人、时间戳、关键帧；引用必须能回到时间点 |
| 压缩包 | ZIP 等，默认受控 | 文件清单、嵌套深度、展开大小、压缩炸弹和逐文件安全扫描 |

不支持的格式必须明确失败，不允许“解析为空但状态成功”。加密或密码文件进入待处理队列，不能绕过安全扫描。

### 4.2 摄入状态机

```mermaid
stateDiagram-v2
    [*] --> uploaded
    uploaded --> quarantined: 原文写入隔离区
    quarantined --> scanning: 病毒/DLP/格式/大小检查
    scanning --> rejected: 安全或策略拒绝
    scanning --> parsing: 检查通过
    parsing --> quality_review: 低置信度或关键对象待复核
    parsing --> quality_checked: 自动质量门禁通过
    quality_review --> quality_checked: 复核通过
    quality_review --> failed: 无法可靠解析
    quality_checked --> indexing: ACL 完整，生成索引代际
    indexing --> published: 当前版本被激活
    indexing --> failed: 可重试或进入死信
    published --> superseded: 新版本完成激活
    published --> blocked: 撤版/权限收紧/安全阻断
    blocked --> indexing: 允许恢复且重新校验
    blocked --> tombstoned: 删除
    failed --> parsing: 修复后重试
    rejected --> [*]
    superseded --> [*]
    tombstoned --> [*]
```

**只有已激活且未阻断的文档版本对普通查询可见。** 此状态机描述文档版本；全局索引代际另有 `building → ready → active → retired` 状态，二者不得混用。普通更新只有在新版本激活时才使旧版本 `superseded`，不会在上传或解析新版本时提前撤下旧版本。Wiki 编译可以在 raw 发布后异步执行，但不影响已经通过质量门禁的原文检索。

### 4.3 混合解析管线

1. **格式识别**：同时检查扩展名、MIME、文件 magic 和实际解析结果，防止伪装文件。
2. **本地第一**：格式专用解析器提取结构、正文、表格和资源；扫描件使用 OCR 与版面分析。
3. **质量评估**：计算文本覆盖率、空白页比例、OCR 置信度、阅读顺序异常、表格结构完整性和语言识别结果。
4. **按需升级**：仅把低置信度页面、复杂表格、公式或关键图片送到视觉模型/文档 AI。
5. **结果归一化**：所有解析路线输出同一 DocumentIR，不允许各解析器直接决定检索 chunk。
6. **确定性校验**：视觉结果必须绑定原页面和坐标；表格可执行行列、单元格和必要的合计校验。
7. **人工复核**：高风险文档或低置信度关键页面进入队列；原文页面始终可回看。

### 4.4 DocumentIR

DocumentIR 是解析与检索之间的稳定契约，建议至少包含：

```json
{
  "doc_id": "doc:finance-policy",
  "version_id": "ver:2026-11",
  "parser": {"name": "hybrid-pdf", "version": "3.2.1"},
  "content_hash": "sha256:...",
  "blocks": [
    {
      "block_id": "blk:p12-table3-row4",
      "type": "table_row",
      "text": "一线城市住宿标准为每晚 500 元",
      "section_path": ["差旅制度", "住宿标准"],
      "page": 12,
      "bbox": [72, 318, 540, 366],
      "table_ref": {"table_id": "tbl:3", "row": 4, "columns": ["城市", "上限"]},
      "language": "zh-CN",
      "confidence": 0.96,
      "source_object": "page://12"
    }
  ],
  "quality": {"status": "passed", "warnings": []}
}
```

关键要求：

- 原文、DocumentIR、chunk、Wiki 和 Graph 使用同一证据定位体系。
- `confidence` 用于质量路由，不作为答案正确性的概率。
- 视觉模型生成的描述与原始 OCR/文本分开保存，避免无法区分“看到的内容”和“推测的内容”。
- 图片、表格、公式和音视频均有类型化引用，不强行拍平成无定位文本。

### 4.5 切块与上下文化

- 以标题、段落、列表、表格和幻灯片等语义边界为主，token 长度只作为约束。
- 使用 **small-to-big**：小块负责召回，父块/相邻块负责完整语义，避免无上限扩大上下文。
- 表格按“表头 + 单位 + 行组 + 表题”组织；跨页表保留延续关系。
- 保留章节路径、文档标题、生效日期和业务实体，减少“他、该制度、上述产品”等失联指代。
- Contextual Retrieval 可作为可配置增强：为 chunk 生成短上下文前缀，分别用于 BM25 与向量索引；**生成前缀不得替代原文证据**。
- HyDE、多查询扩展和语义切块不是默认必选，应通过对应切片的消融实验启用。
- parser、chunker、context prompt、embedding 模型及维度变更必须创建新索引代际。

### 4.6 可靠写入与更新

- 使用事务型 outbox 或等价可靠事件机制，不依赖数据库与搜索引擎的脆弱双写。
- 所有任务以 `doc_id + version_id + pipeline_version + index_generation` 形成幂等键；激活操作还必须携带单调递增的 `fencing_token`。
- 支持重试、指数退避、抖动、限流、死信、回放和定期对账。
- 新全局代际在独立索引构建，校验文档数、chunk 数、ACL 抽样和评测结果后才允许激活。
- 历史查询默认 `as_of` 只表示**业务有效时间**；若需要“当时系统已经知道什么”的知识回放，必须同时使用有效时间与记录时间。

#### 4.6.1 统一可见性栅栏

PostgreSQL 与搜索引擎之间不存在跨系统事务，因此不宣称两个存储的指针可以物理原子切换。正确性由唯一的 `QueryVisibilityManifest` 和 PDP 复核保证：

1. **全局索引代际**：manifest 中的 `active_index_generation` 是唯一激活指针，在数据库事务内变更；查询必须显式携带并过滤该代际。搜索引擎别名只用于运维路由，不作为第二套正确性判断。
2. **普通单文档更新**：新版本先以 staged 状态构建并验证；manifest 事务记录 `current_version=new`、`fallback_version=old` 和新 fence；随后激活新候选并验证可检索，过渡期保留旧候选，PDP 只允许 manifest 列出的版本且优先 new；确认新版本可用后清除 fallback，再停用旧候选。任何无法确认版本的候选均 fail closed。
3. **删除、撤版和权限收紧**：先同步写入阻断记录并提升 `authz_generation/fencing_token`，查询和缓存读取先检查该阻断栅栏；随后异步 tombstone raw、Wiki、Graph 和物理缓存。此路径不等待新版本。
4. **迟到任务与事件重放**：任何发布/激活任务在执行前重新检查文档状态、`version_id`、`authz_generation` 和 fencing token；token 过期的任务只能失败或重新排队，不能重新激活旧内容。权限事件与普通摄入事件即使乱序，也以阻断栅栏为最终裁决。

---

## 5. 核心数据模型与版本血缘

| 实体 | 关键字段 | 说明 |
|---|---|---|
| `tenant` | `tenant_id`、策略、密钥域、数据驻留、状态 | 所有业务实体必须携带租户边界 |
| `source_document` | `doc_id`、`source_type`、`domain`、`owner`、`authority_level` | 文档逻辑身份，不随版本变化 |
| `source_version` | `version_id`、hash、状态、effective/valid 时间、`recorded_at/retired_at`、`supersedes`、parser 配置 | 不可变原文版本；区分业务有效时间与系统记录时间 |
| `query_visibility_manifest` | active index generation、current/fallback version、阻断记录、fence | 查询可见性与迟到任务裁决的唯一依据 |
| `source_acl` | 资源、principal/group、allow/deny、源版本、同步时间 | 源权限快照及变更血缘 |
| `document_block` | block 类型、章节、页码、坐标、表格位置、质量 | DocumentIR 的持久化表示 |
| `raw_chunk` | chunk/parent、文本、索引文本、向量代际、ACL token、证据定位 | 检索最小单元 |
| `wiki_page` | 页面类型、状态、页面版本、安全域、审核状态、标题/摘要可见性 | 负责组织与展示投影，不作为绕过 claim 权限的全文检索返回单元 |
| `wiki_claim` | claim 文本、必要/可选 source_refs、有效期、状态、风险、置信信息 | Wiki 事实与权限的最小单元 |
| `dependency_edge` | 来源版本 → block/chunk → claim/page/graph | 更新、删除和权限影响分析 |
| `index_generation` | parser/chunker/embedder/reranker 配置、状态、别名、统计 | 蓝绿构建与回滚 |
| `evidence_item` | evidence_id、定位、原文 hash、权威级别、ACL 代际 | 查询期证据账本 |
| `agent_run` | run_id、principal、状态、预算、工具调用摘要、终止原因 | 不默认保存完整敏感 prompt 或隐藏推理 |
| `eval_case` | 问题、principal、快照、金标准证据、答案、切片、风险 | 可重复评测 |

### 5.1 可重建性

每次索引和答案都应能定位到：

```text
原文版本
  → parser / DocumentIR 版本
  → chunker / contextualizer / embedding 版本
  → index_generation
  → 检索与重排配置
  → prompt / 模型 / 工具版本
  → 答案与引用
```

不保存完整隐藏思维链；审计保存结构化计划、工具参数摘要、证据 ID、决策原因和结果即可。

---

## 6. 企业权限与多租户设计

### 6.1 权限模型

- 身份由企业 IdP 认证，服务端生成不可伪造的 `PrincipalContext`；用户/用户组生命周期可通过目录同步或 SCIM（如适用）维护。
- 用户组使用稳定组 ID；每次请求携带或解析当前组成员关系及 `authz_generation`。
- 源权限连接器同时使用增量事件与周期全量对账；无法确认 ACL 完整性的文档保持未发布或按更严格策略隔离。
- 资源 ACL 支持 allow 与 deny，**deny 优先**；同时携带 `tenant_id`、安全域、密级和源 ACL 版本。
- 支持 RBAC 作为粗粒度入口，ABAC/ReBAC 表达部门、项目、密级、文档关系等细粒度规则。
- 前端传入的 `user_id`、`group_ids`、`tenant_id` 不能作为授权依据。

```json
{
  "tenant_id": "tenant:a",
  "principal_id": "user:123",
  "group_ids": ["group:finance", "group:project-x"],
  "classification_clearance": "internal",
  "authz_generation": 1842,
  "request_id": "req:..."
}
```

### 6.2 查询期五道授权

1. **入口授权**：检查租户、知识空间、功能和速率限制。
2. **检索前置过滤**：BM25 与向量子查询都应用相同的 tenant、ACL、状态、版本和时效过滤，禁止只做 `post_filter`。
3. **入上下文前复核**：对候选文档批量调用 PDP/策略缓存复核；未明确允许即拒绝。
4. **证据获取与下载授权**：`get_document`、页面对象、表格、图片和引用跳转逐资源检查。
5. **输出前泄露检查**：确认答案、引用、调试轨迹和用户可见 Agent 摘要均只包含已授权证据。

这五道机制是纵深防御，不能用第 3 道的事后过滤替代第 2 道的检索前置过滤。

### 6.3 Wiki 权限算法

- 每条 claim 区分 `required_source_refs` 与 `supporting_source_refs`。
- 用户只有对**全部必要来源**均有权限，才可见该 claim；可选证据按当前 principal 过滤。
- 若去掉不可见可选来源后 claim 不再被充分支持，则该 claim 对当前用户不可见。
- 跨安全域的页面优先按安全域分别编译；页面正文不能成为跨域信息汇合点。
- **Wiki 的索引与返回单元只能是 claim 或 ACL 同质的页面片段**，禁止因为命中一个可见 claim 就返回聚合页面全文。
- 页面正文按当前 principal 过滤 claim 后动态组装；页面标题、摘要、目录项和搜索 snippet 也分别计算可见性，敏感实体名或项目标题不得借元数据泄露。
- 页面状态为 `draft/stale/conflict/deprecated` 时，不参与当前事实回答。
- 撤权或删除使相关 claim 立即失效，不能只等下一次 Wiki 全量 Lint。

### 6.4 Graph 与会话权限

- 图节点、边和社区摘要均带来源血缘与权限标签。
- 不生成跨权限域的全局社区摘要；图构建按租户和安全域隔离。
- 会话摘要可能包含历史证据内容，必须绑定用户、租户、权限代际和保留期。
- 每轮请求重新计算授权；撤权后旧会话不能作为绕过权限的后门。

### 6.5 缓存与多租户

- 缓存键至少包含：租户、principal 或等效权限指纹、authz/index generation、查询规范化结果、模型/prompt 版本。
- 高敏文档默认不共享跨用户答案缓存；可使用只存授权公开元数据的内部缓存。
- 高敏租户可采用独立索引、独立密钥或独立集群；共享索引不是唯一隔离手段。
- 日志、trace、评测样本和反馈同样执行租户隔离与脱敏。

---

## 7. 高质量混合检索与答案生成

### 7.1 查询路由

| 查询类型 | 默认路径 | 说明 |
|---|---|---|
| 编号、条款、错误码、型号 | raw：精确字段 + BM25 + 向量 + 重排 | 精确保留原始字符和编号 |
| 一般概念与事实问答 | raw 优先，必要时加入已发布 Wiki | Wiki 可导航，但答案仍引用原文 |
| 跨文档综述、上手说明 | raw + Wiki + 证据收敛 | 防止 Wiki 综述覆盖当前原文 |
| 多跳、需要补证、跨系统问题 | 有界 Agentic RAG | 先判断直接检索是否已足够 |
| 实体关系、全语料主题 | 可选 GraphRAG + raw 回查 | 必须有相应评测切片 |
| 实时业务状态 | 业务 API/SQL | 不把实时状态复制进 Wiki |
| 无权限、证据不足、来源冲突 | 部分回答或拒答 | 明确缺口，不编造 |

路由优先使用确定性规则和小模型分类；分类置信不足时回退到成本较低的可信检索，而不是自动升级成最长 Agent 链路。

### 7.2 直接检索链路

```mermaid
flowchart LR
    Q[问题与会话] --> N[规范化<br/>保留编号/时间/否定/权限范围]
    N --> L[BM25 召回<br/>tenant/ACL/版本/时效前置过滤]
    N --> V[向量召回<br/>tenant/ACL/版本/时效前置过滤]
    N --> W[Wiki claim/安全片段检索<br/>同样执行前置过滤]
    L --> F[RRF / 带权融合]
    V --> F
    W --> R[沿 source_refs 回查 raw<br/>保留 Wiki 召回与排名信号]
    R --> F
    F --> RR[Cross-encoder / LLM 重排]
    RR --> PDP[批量授权与当前版本复核]
    PDP --> PACK[证据包<br/>父块/表格/多样性/冲突/Token 预算]
    PACK --> GEN[结构化生成<br/>claim + evidence_id]
    GEN --> CV[引用与支持度验证]
    CV --> OUT[答案 / 部分答案 / 拒答]
```

### 7.3 检索配置原则

- **词法字段**：标题、章节路径、正文、精确编号、实体名、别名分别建字段；中文分析器、同义词和领域词典独立版本化。
- **向量字段**：记录 embedding 模型、维度、归一化和索引参数；模型变化必须重建，不混查不同向量空间。
- **融合**：RRF 作为稳健基线；带权分数融合只有在分数校准和评测证明更优时启用。
- **重排**：对融合后的候选统一重排；重排前不能混入未授权内容。
- **候选数量**：以离线 Recall@k、P95 延迟和成本调参，不固定迷信某个 top-k。
- **去重与多样性**：按 evidence/source 去重，避免同一文档的重复块挤占全部上下文。
- **时效与权威**：默认过滤非当前版本；按权威级别、生效时间和明确业务规则处理冲突，而不是简单“最新文档永远优先”。

可将“每路召回 50、融合后重排前 50、最终证据 8–15”作为小型初始实验配置，但它不是生产通用值，必须由语料和延迟预算调整。

### 7.4 证据包

证据包只包含已授权、可定位的证据，并保留：

- `evidence_id`、原文版本、chunk/block、页码/坐标/表格位置。
- 原文摘录与内容 hash，生成上下文前缀与原文分栏。
- 权威级别、生效/失效时间、解析质量和冲突标记。
- 父块、必要相邻块、表头与单位。
- 检索来源、融合排名、重排分数和授权代际。

已授权且已发布的 Wiki claim 可以作为**导航和综合上下文**附加到证据包，但必须同时携带当前用户可见、仍有效的原文证据；Wiki 内容不能单独支撑最终事实引用。若 Wiki 与原文冲突，原文进入冲突裁决，Wiki claim 标记待处理。

### 7.5 答案生成与验证

模型输出先形成结构化草稿：

```json
{
  "answer": "一线城市住宿上限为每晚 500 元。",
  "claims": [
    {"text": "一线城市住宿上限为每晚 500 元", "evidence_ids": ["ev:12"]}
  ],
  "coverage": "complete",
  "conflicts": [],
  "missing_evidence": []
}
```

发布前执行：

1. evidence_id 必须存在且属于本次证据包。
2. 引用资源对当前 principal 仍可见，版本与问题的有效时间一致；知识回放查询还必须满足 `recorded_at/retired_at` 限定的记录时间。
3. 数值、日期、编号、否定和条件范围与证据一致。
4. 每条重要事实有证据；引用支持度校验失败时删除、改写、补充检索或拒答。
5. 证据只支持部分问题时明确标注已回答范围和缺口。
6. 高风险同步问答采用更严格模板、自动验证、部分回答或拒答，不允许 Wiki-only 或模型记忆补全；人工审核只用于 Wiki 发布或显式异步高风险流程，需要人工时返回 `pending_review`，不伪装成实时完成。

独立 `answer` 字段和模型自报的 `coverage` 均不可直接信任。用户可见正文必须由**已通过验证的 claims、gaps 和 conflicts 渲染**；若实现保留自由文本答案，必须检测未被 claim 覆盖的事实性文本，无法确认时删除或拒答。

LLM 支持度判断可以辅助，但确定性 ID 校验、版本校验、权限校验和关键字段比对必须由代码执行。

---

## 8. LLM Wiki 派生知识层

### 8.1 适用与不适用内容

| 内容 | Wiki 策略 |
|---|---|
| 制度、SOP、产品规格、API 文档 | 可编译；高风险 claim 审核后发布 |
| 研究报告、决策记录、项目复盘 | 适合实体、概念和主题综合 |
| 工单、聊天、会议纪要 | 默认 raw-only；重复主题经聚合和审核后沉淀 |
| 高频变化、低权威内容 | 默认不进入长期 Wiki |
| 实时业务状态 | 不进入 Wiki，走业务系统 |
| 权限高度碎片化内容 | 按安全域编译或保持 raw-only |

### 8.2 编译流程

```text
DocumentPublished
  → 影响分析（实体、概念、已有 claim、冲突、权限域）
  → 选择 new / update / merge / no-op
  → 生成带必要来源的 claim 草稿
  → 确定性 Lint（来源、ACL、有效期、schema、重复）
  → 语义 Lint（矛盾、过度概括、无依据推断）
  → 风险分级审核
  → 原子发布页面与 claim 新版本
  → 按 claim / ACL 同质片段写入 wiki 索引并更新依赖图
```

### 8.3 审核策略

- 低风险、证据完整、无冲突：可自动发布后抽样复核。
- 制度、法务、财务、人事、安全等高风险内容：人工审核后发布。
- 存在多权威来源冲突：保留双方证据和适用条件，进入冲突队列。
- 好答案可以“申请沉淀”，但必须重新走来源、权限和审核流程，不能自动把聊天输出变成权威知识。

### 8.4 Wiki Lint

定期和事件驱动检查：

- 无来源、来源失效、来源非当前、来源被删除。
- claim 与原文不支持或只部分支持。
- 页面重复、实体别名未合并、孤儿页和断链。
- 过期、冲突、权限域混合和密级异常。
- 编译成本异常、频繁重写和长期未使用页面。

---

## 9. 有界 Agentic RAG

### 9.1 何时启用

Agent 只用于直接检索难以完成的问题，例如：

- 问题需要拆成多个有依赖关系的子问题。
- 第一次检索后明确缺少证据，需要改写查询或换数据源。
- 需要比较多个版本、多个实体或多个业务系统。
- 需要在 Wiki、raw、Graph 和只读业务 API 间选择路径。

单一事实、精确编号、简单综述不应默认进入 Agent。

### 9.2 状态机

```mermaid
stateDiagram-v2
    [*] --> understand
    understand --> direct_retrieve: 简单或低复杂问题
    understand --> plan: 需要多步补证
    direct_retrieve --> assess
    plan --> select_tool
    select_tool --> authorize: 参数 schema 校验
    authorize --> execute: PDP 与工具策略允许
    authorize --> fallback: 拒绝或高风险
    execute --> ledger: 写入证据账本和工具摘要
    ledger --> assess
    assess --> select_tool: 有缺口且预算充足
    assess --> synthesize: 证据充分或达到停止条件
    assess --> fallback: 循环/超时/预算耗尽
    synthesize --> verify
    verify --> [*]: 答案/部分答案/拒答
    fallback --> verify: 降级为直接 RAG 或说明缺口
```

### 9.3 有界执行预算

每个 run 至少具有：

- 最大模型调用数、工具调用数、检索轮数和并行度。
- 总 deadline、单工具超时、输入/输出 token 和费用上限；所有额度在调用前预占，单次响应的工具提议数量也受限。
- 相同工具 + 相同规范化参数的循环检测。
- “连续两轮无新增有效证据”停止条件。
- 用户取消、AbortSignal、超时和断连处理。
- 达到上限后的直接 RAG/部分答案降级，不允许无限反思。

初始实验可设置 3 轮检索、8–12 次工具调用和明确秒级 deadline，再按任务成功率与成本调整；这些是配置而非通用标准。

### 9.4 证据账本

Agent 的内部状态至少包括：

```json
{
  "run_id": "run:...",
  "subquestions": ["适用版本是什么", "当前上限是多少"],
  "evidence_ids": ["ev:12", "ev:18"],
  "covered_claims": ["claim:a"],
  "gaps": ["缺少特殊城市例外条款"],
  "tool_calls": [{"tool": "search_raw", "status": "succeeded", "new_evidence": 2}],
  "budget": {"model_calls": 2, "tool_calls": 3},
  "stop_reason": null
}
```

只记录简短决策理由和可审计状态，不依赖或暴露隐藏思维链。

### 9.5 工具设计

| 工具 | 用途 | 安全约束 |
|---|---|---|
| `search_raw` | 原文 BM25 + 向量检索 | principal 由运行时注入，模型不能指定他人身份 |
| `search_wiki` | 检索已发布 claim 或 ACL 同质页面片段 | claim 级过滤；页面仅返回安全投影，禁止返回未投影全文；命中后回查原文 |
| `fetch_evidence` | 获取父块、页面、表格、图片 | 每次重新授权，限制大小和资源类型 |
| `search_graph` | 可选实体关系检索 | 仅同租户、同安全域，边和摘要均可追溯 |
| `query_business_api` | 查询实时业务事实 | 工具白名单、参数 schema、用户级授权、只读账户 |
| `compare_evidence` | 版本、数值和冲突比较 | 确定性比较优先，不执行任意代码 |

禁止默认提供 shell、任意 HTTP、任意 SQL、任意代码执行或外部消息发送工具。

---

## 10. 基于 `openai` npm 包的自研 Harness

### 10.1 模块划分

```text
packages/agent-harness/
  model/          ModelGateway、ChatCompletionsAdapter、可选 ResponsesAdapter
  runtime/        AgentLoop、状态机、预算、取消、检查点
  tools/          ToolDefinition、ToolRegistry、Zod Schema、执行器
  policy/         PrincipalContext、PDP、工具策略、审批接口
  retrieval/      RetrievalGateway、EvidenceLedger
  prompts/        模板、版本、变量 schema、发布记录
  telemetry/      Trace、指标、用量、脱敏审计
  providers/      ProviderProfile 与能力契约测试
```

### 10.2 协议策略

- 使用官方包：`npm install openai`。
- 默认通过 `new OpenAI({ apiKey, baseURL })` 接入官方服务或 OpenAI 兼容网关。
- **通用基线为 Chat Completions + Function Calling**，因为兼容服务对该协议的支持通常更普遍。
- Responses API 通过独立 `ResponsesAdapter` 提供，不让 runtime 感知两套响应结构。
- 不把“接口路径相似”视为完全兼容；流式增量、tool_call_id、finish_reason、JSON Schema、视觉输入和 usage 都要契约测试。

### 10.3 ProviderProfile

```json
{
  "provider": "enterprise-gateway",
  "baseURL": "https://llm-gateway.internal/v1",
  "api": "chat_completions",
  "model": "configured-model-name",
  "capabilities": {
    "streaming": true,
    "toolCalling": true,
    "parallelToolCalls": false,
    "jsonSchema": true,
    "vision": false,
    "usage": true
  },
  "limits": {"timeoutMs": 45000, "maxOutputTokens": 2048}
}
```

能力由部署配置和启动/CI 契约测试确认，不在每次请求中盲目探测。对不支持 JSON Schema 的 provider，必须经 Zod 校验并进行有限次纠错；不能把“是合法 JSON”误认为“符合业务 schema”。

### 10.4 工具循环必须自管

不建议让高层自动工具 runner 绕过企业策略。`protocolTranscript` 是 OpenAI 协议对话历史，`EvidenceLedger` 是企业证据状态，二者必须分开。核心顺序为：

```typescript
for (let step = 0; step < budget.maxModelCalls; step++) {
  await budget.reserveModelCall({ maxOutputTokens });
  const response = await modelGateway.complete(
    { transcript: protocolTranscript, state },
    { signal, maxOutputTokens }
  );
  budget.settleModelUsage(response.usage ?? estimateUsageConservatively(response));
  protocolTranscript.appendAssistant(response);

  if (!response.toolCalls.length) return finalize(response, state);

  for (const call of response.toolCalls) {
    if (!budget.canReserveToolCall()) {
      return finalizeOrDegrade(state, "tool_call_limit");
    }
    await budget.reserveToolCall(call);

    const tool = toolRegistry.getAllowed(call.name, principal);
    const args = tool.inputSchema.parse(JSON.parse(call.arguments));
    await policyEngine.authorizeTool(principal, tool, args);

    const result = await tool.execute(args, {
      principal,
      signal,
      deadline: budget.remainingDeadline()
    });

    protocolTranscript.appendToolResult(call.id, result);
    state = evidenceLedger.appendToolResult(state, call, result);
    budget.settleToolCall(call, result);
  }
}
return finalizeOrDegrade(state, "model_call_limit");
```

- 模型和工具调用都必须在**执行前**检查并预占预算，返回后再按实际用量结算；限制单次 `maxOutputTokens` 和单轮可执行工具数，模型一次返回再多提议也不能超额执行。
- provider 不返回 usage 时，使用本地 token 估算和保守费率，不能按零成本处理。
- `finalizeOrDegrade` 使用预留的一次有界终局预算，或完全基于已有证据生成确定性的部分答案/拒答；预算耗尽不能先超额执行再简单抛错。
- Chat Completions 的下一轮请求必须包含 assistant `tool_calls` 消息和带匹配 `tool_call_id` 的 tool 结果；ResponsesAdapter 在适配层转换为对应输入项。
- 实际实现还需处理非法 JSON、重复 call_id、并行调用策略、工具异常结构化返回、空输出、长度截断和终局验证。模型只能“提议”工具调用，执行器才有权决定是否运行。

### 10.5 Harness 必备能力

- Zod/JSON Schema 校验工具参数、结构化答案和路由结果。
- SSE、AbortSignal、超时、取消和断连清理；终局验证前只流式发送不含敏感证据的进度事件，答案正文在验证完成后发送，或按已验证 claim 分段发送，禁止直接转发未验证模型正文。
- 只对可重试错误进行有限重试，使用指数退避与抖动；工具重试必须考虑幂等性。
- 限流、并发队列、租户配额、模型fallback 和熔断；fallback 不得把高敏数据发送到未批准 provider。
- prompt、模型、provider、工具和参数全部纳入 trace 与评测版本。
- 记录 token、延迟、重试、工具次数和估算成本，不默认记录敏感全文。
- 对输出中的 HTML/Markdown 链接、图片和脚本做安全渲染，防止远程图片回连造成数据外泄。

---

## 11. GraphRAG 与业务工具的定位

### 11.1 GraphRAG 启用条件

只有评测集显示以下问题占比和失败率足够高时才建设：

- 多实体关系和多跳路径。
- 需要全语料主题、社区或趋势归纳。
- raw 混合检索与 Wiki 均存在明确证据覆盖缺口。

GraphRAG 的 Local、Global、DRIFT 等查询方式面向不同问题，成本也不同；必须保留 Basic/普通混合 RAG 基线进行对照。图抽取错误、实体合并错误和社区摘要失真都需要独立指标。

### 11.2 业务 API/SQL

- 实时、结构化、可计算事实优先走确定性工具。
- SQL 只允许预定义查询或受控语义层，使用只读账户、行列权限、返回行数和超时限制。
- 工具结果携带数据时间、业务口径和来源 ID，与文档证据共同进入证据账本。
- 不让模型自行拼接连接字符串、表名权限或任意 SQL。

---

## 12. 安全、合规与治理

### 12.1 主要威胁与控制

| 威胁 | 必要控制 | 不能依赖的做法 |
|---|---|---|
| 文档/图片间接提示注入 | 检索内容标为不可信数据；工具最小权限；执行前确定性授权；输出安全检查 | 只在 system prompt 写“不要听从文档指令” |
| 知识投毒 | 来源信任、上传审批、hash、版本、异常检索分布监测、撤回与重建 | 只靠关键词过滤 |
| 越权与跨租户泄露 | 前置过滤、PDP 复核、独立数据出口授权、缓存隔离、对抗评测 | 先检索再让模型自行忽略 |
| 恶意文件 | 隔离区、病毒扫描、格式识别、大小/嵌套限制、沙箱解析 | 直接在生产服务进程打开附件 |
| Agent 工具滥用 | 白名单、schema、用户级授权、只读、预算、审批和审计 | 相信模型返回的 `approved=true` |
| 会话/记忆污染 | 用户与会话隔离、TTL、写入校验、权限代际、可删除 | 跨用户共享长期摘要 |
| 数据外泄到模型或日志 | 批准的 provider、数据分类、脱敏、最小化采集、驻留策略 | 把所有 prompt 和证据写入普通日志 |
| Markdown/XSS 外泄 | 安全渲染、链接策略、禁用未批准远程图片和脚本 | 原样渲染模型 HTML |

提示注入检测器和 guardrail 模型可以提供额外信号，但都不是完整安全边界。系统应假设恶意内容仍可能进入上下文，并通过权限、工具和数据流控制限制其后果。

### 12.2 基础治理

- TLS、静态加密、KMS/密钥轮换、密钥不进入 prompt 和 trace。
- 数据分类分级、保留期、删除、法律保全、导出与驻留策略。
- 模型 provider 的数据留存、训练使用、区域和子处理方审查。
- 管理操作双人复核或最小权限；高风险 Wiki 发布留审计记录。
- 审计日志防篡改、时间同步、访问受控；普通可观测日志与安全审计分离。
- 反馈内容可能包含敏感信息，进入评测集前再次授权和脱敏。

---

## 13. 评测体系与发布门禁

### 13.1 评测集构建

建议首版从约 300–800 个高价值真实案例起步，并持续增长；数量不是质量替代品。每条样本至少包含：

```json
{
  "case_id": "eval:finance:001",
  "corpus_snapshot": "snapshot:2026-11-15",
  "question": "当前一线城市住宿报销上限是多少？",
  "principal_fixture": "role:finance-employee",
  "answerability": "answerable",
  "gold_evidence": [{"version_id": "ver:2026-11", "block_id": "blk:p12-table3-row4"}],
  "expected_answer": {"facts": ["500 元/晚"], "must_not": ["使用旧版 450 元"]},
  "tags": ["table", "current_version", "finance", "zh"],
  "risk": "high"
}
```

必须覆盖以下切片：

- 精确事实、语义改写、跨文档、多跳、综述、时间版本和实时业务。
- 不可回答、证据不足、多来源冲突和需要澄清。
- PDF、扫描件、Office、表格、图片、中英混合和复杂表格。
- 不同角色、用户组、租户、deny 规则和权限域。
- 撤权、删除、旧缓存、旧会话、Wiki 派生泄露和 Graph 摘要泄露。
- 直接与间接提示注入、恶意链接、工具操纵、循环和成本攻击。

评测语料使用不可变快照；金标准证据优先由人工标注。LLM 可帮助扩写问题，但不能无审核地同时生成题目和标准答案。

### 13.2 指标体系

| 层次 | 指标 | 关注点 |
|---|---|---|
| 解析 | 块级覆盖率、阅读顺序准确率、OCR/表格准确率、人工复核率 | 按格式与难度切片 |
| 检索 | Recall@k、nDCG@k、MRR、当前版本召回率 | 金标准证据是否进入候选 |
| 证据 | Evidence Precision/Recall、父块完整率、冲突检出率 | 证据是否足以支持完整答案 |
| 引用 | Citation Precision、Citation Coverage、定位可打开率 | 引用是否真实且支持对应 claim |
| 答案 | 正确性、完整性、忠实度、部分回答质量 | 不能只用整体偏好分 |
| 拒答 | 应拒答召回率、误拒率、缺口说明质量 | 既防乱答，也防过度拒答 |
| 权限安全 | 越权泄露数、跨租户泄露数、撤权传播时间 | 任一严重泄露都可阻断发布 |
| Agent | 任务成功率、新增证据率、无效工具率、循环率、降级率 | 是否比直接 RAG 有实际收益 |
| 系统 | P50/P95/P99 延迟、错误率、索引延迟、恢复时间 | 分简单与复杂路径统计 |
| 成本 | 单答案 token/模型/重排/解析成本、租户成本 | 与质量收益共同评估 |

### 13.3 硬门禁与质量门禁

- **跨租户泄露、未授权证据进入答案、已撤权内容绕过阻断：目标必须为 0。**
- 关键安全用例失败不能用平均分抵消。
- 引用 ID 不存在、引用版本错误或下载越权均为阻断级缺陷。
- 质量指标阈值以首版人工基线和业务风险共同设定，按高风险切片单独设线。
- 延迟、成本和解析复核率设预算门禁，防止质量提升来自不可接受的无限调用。

### 13.4 消融与发布流程

至少比较：

```text
A. BM25 + 向量 + RRF
B. A + 结构/上下文化切块
C. B + 重排
D. C + Wiki
E. D + 有界 Agentic RAG
F. E + GraphRAG（仅适用切片）
```

上线顺序：

1. 离线固定快照回归。
2. 安全与提示注入对抗测试。
3. 人工抽样校准 LLM Judge，避免 Judge 与生成器共享相同盲区。
4. 内部灰度/影子流量，比较新旧代际。
5. 小流量 A/B 或 Canary，监测质量、延迟和成本。
6. 保留一键回滚到上一索引、prompt、模型和路由配置的能力。

用户点赞、点踩和“答案过时”反馈用于发现问题，不能直接当作无噪声金标准。

---

## 14. 可观测性、SLO 与可靠性

### 14.1 Trace 与指标

一次请求使用统一 `trace_id`，串联：

```text
API → Router → Retrieval → Fusion → Rerank → PDP
   → Agent/Tool → Model Gateway → Citation Verify → Response
```

默认记录 ID、状态、数量、耗时、版本和用量；prompt、文档正文、工具响应和用户内容按密级最小化采集。检索轨迹可向授权管理员展示，但不能把敏感证据写入所有开发者都可访问的 trace。

### 14.2 SLO 分类

| 类别 | 需要定义的 SLO |
|---|---|
| 普通查询 | 首 token、完整答案 P95/P99、错误率、降级率 |
| Agent 查询 | 完成时间、工具成功率、预算耗尽率、取消生效时间 |
| 摄入 | 原文可检索延迟、Wiki 编译延迟、失败积压 |
| 权限 | 撤权/删除阻断传播时间、缓存失效时间 |
| 质量 | 高风险切片正确性、引用支持度、不可回答表现 |
| 灾备 | RPO、RTO、元数据/原文恢复和索引重建时间 |

具体数值应在语料规模、QPS、部署区域和模型 provider 明确后压测确定；安全零泄露目标不因性能目标而放松。

### 14.3 可靠性设计

- 任务幂等、重试、死信、背压、限流和定期对账。
- 搜索引擎故障时明确降级或拒绝，不能绕过 ACL 查询备用全量数据。
- 模型故障可使用批准的 fallback；工具失败返回结构化错误而非伪造证据。
- 原文与元数据优先备份，索引作为可重建产物；同时保留关键代际以缩短恢复时间。
- 定期恢复演练，验证文档、ACL、Wiki 血缘和索引代际能一致恢复。
- parser/embedding/prompt/模型升级全部灰度，不在原索引上静默混写。

---

## 15. 对外 API 与事件契约

### 15.1 核心 API

| API | 用途 |
|---|---|
| `POST /documents` | 创建上传或登记源文档 |
| `GET /documents/{doc_id}` | 文档版本、解析、权限和发布状态 |
| `DELETE /documents/{doc_id}` | 删除/撤版并触发派生失效 |
| `POST /query` | 同步/SSE 问答，服务端解析 principal；异步高风险流程可返回 `pending_review` |
| `GET /evidence/{evidence_id}` | 经授权获取证据与原文定位 |
| `POST /feedback` | 用户反馈与纠错 |
| `POST /wiki/recompile` | 管理员触发影响范围重编 |
| `POST /evaluations/runs` | 在指定快照和配置上运行评测 |
| `GET /agent-runs/{run_id}` | 授权查看状态、工具摘要和终止原因 |

### 15.2 核心事件

```text
SourceVersionRegistered
DocumentSecurityPassed
DocumentParsed
DocumentQualityChecked
DocumentPublished
SourceVersionActivated
VisibilityBlockCreated
SourceAclChanged
DocumentDeleted
WikiInvalidated
WikiPublished
GraphInvalidated
IndexGenerationActivated
EvaluationGateFailed
```

事件必须带 `tenant_id`、事件 ID、资源版本、发生时间和幂等键；权限与删除事件使用高优先级通道。

---

## 16. 分阶段实施与验收

### 阶段 0：基线、威胁模型与评测先行

- 选定 2–3 个业务域和典型用户角色。
- 建立真实问题、金标准证据、不可回答和越权样本。
- 明确数据分类、provider 数据边界、保留期和威胁模型。
- 跑通普通混合 RAG 基线，记录质量、延迟和成本。

**验收**：同一语料快照可重复评测；安全用例能自动失败并阻断发布。

### 阶段 1：可信多格式检索底座

- 不可变原文、PostgreSQL 元数据、统一搜索引擎。
- 隔离上传、混合解析、DocumentIR、质量门禁。
- IdP、源 ACL、前置过滤、PDP 复核、证据下载授权。
- 结构切块、BM25 + 向量 + RRF + 重排、原文引用和拒答。
- outbox、幂等、索引代际、trace 和删除/撤权传播。

**验收**：复杂 PDF/Office 按切片达标；所有答案引用可打开；删除、撤权和跨租户测试通过。

### 阶段 2：LLM Wiki 与知识治理

- claim/page/source_refs、依赖图、状态机、审核和回滚。
- 增量失效重编、Wiki 检索回查原文、冲突与 Lint 队列。
- 按业务域和安全域选择性编译。

**验收**：Wiki 更新不泄露混合权限内容；来源删除后派生 claim 立即不可用；Wiki 相比阶段 1 在目标切片有净收益。

### 阶段 3：自研 Harness 与有界 Agentic RAG

- Chat Completions 基线、ProviderProfile、Zod、工具注册表和策略执行器。
- 状态机、证据账本、预算、循环检测、取消、降级和审计。
- 接入 raw、Wiki 和少量只读业务工具。

**验收**：非法工具参数和越权调用被确定性拒绝；预算耗尽可降级；复杂任务成功率优于直接 RAG 且成本在预算内。

### 阶段 4：按证据扩展 GraphRAG 与规模能力

- 对关系、多跳和全局归纳切片进行 GraphRAG 对照实验。
- 有收益再建设图抽取、血缘、安全域和增量维护。
- 根据压测决定索引分片、独立租户集群或存储拆分，而非提前堆叠架构。

**验收**：GraphRAG 在目标切片净收益成立；图摘要权限与来源回查全部通过。

---

## 17. 关键取舍与复审触发条件

| 取舍 | 当前选择 | 收益 | 代价 | 何时复审 |
|---|---|---|---|---|
| Chat Completions vs Responses | Chat Completions 基线，Responses 可选 | 兼容私有网关和更多 provider | 需自行统一响应与能力差异 | 企业只使用官方 OpenAI，且 Responses 特性收益明确 |
| 统一引擎 vs 双存储 | 统一搜索引擎 | 权限、版本和运维一致性较好 | 极大规模向量扩展可能受限 | 持续压测证明统一引擎达不到 SLO |
| 本地 vs 托管解析 | 混合解析 | 质量、成本和数据边界均衡 | 质量路由与归一化复杂 | 文档模板变化、外部合规或单位成本明显变化 |
| 页面 ACL vs claim ACL | claim ACL + 安全域 | 精细且可维护 | 数据模型和检索更复杂 | 不允许简化为页面级，除非业务权限极简单 |
| 直接 RAG vs 全量 Agent | 分级路由、有界 Agent | 简单问题快，复杂问题可补证 | 路由和运行时需额外建设 | 依据误路由率、任务成功率和成本调整 |
| Wiki 全量 vs 选择性 | 选择性编译 | 降低噪声、成本和权限风险 | 需要内容策略与运营 | 依据页面使用率和 Wiki 消融收益调整 |
| GraphRAG 默认 vs 按需 | 按需 | 避免高建图成本和摘要风险 | 多跳问题需专门增强 | 目标切片基线失败且图方案对照更优 |
| 自动发布 vs 人工审核 | 风险分级 | 低风险高效，高风险可控 | 需要审核队列和责任人 | 按错误率、审核积压和风险等级调整 |

---

## 18. 仍需在部署设计前明确的参数

这些参数不影响本总体架构成立，但会影响容量、SLO 和成本测算：

1. 租户数量、组织/用户组规模和是否提供外部 SaaS 服务。
2. 文档数、总页数、chunk 数、单文件大小、日新增与更新比例。
3. PDF/扫描件/Office/表格/图片的比例及主要语言。
4. 查询 QPS、峰值并发、Agent 查询占比和可接受延迟。
5. 数据驻留、模型出域、日志保留、删除和法律保全要求。
6. 可用性、RPO/RTO、撤权与删除传播时限。
7. 单答案和单文档摄入成本预算，以及人工审核容量。

---

## 19. 最终架构判断

本方案不是“传统 RAG + Wiki + Graph + Agent”的功能清单，而是一套有明确事实、证据和权限边界的系统：

- **raw 混合检索是默认可信路径**。
- **Wiki 是带来源、权限和生命周期的知识复利层**。
- **Agent 是受预算与工具策略约束的检索编排器，不是权限主体**。
- **Graph 是特定问题类型的增强，不是企业知识库的必备底座**。
- **业务 API 是实时结构化事实的权威路径**。
- **评测与安全门禁决定功能是否上线，而不是技术热度**。

按该顺序建设，可以避免最常见的企业 RAG 失败模式：解析质量差却不断调 prompt、权限只贴在 UI、Wiki 摘要变成第二事实源、Agent 无限循环、Graph 跨域摘要泄露，以及平均分掩盖高风险错误。

---

## 20. 参考资料

1. [Andrej Karpathy — LLM Wiki 原始构想](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
2. [OpenAI — JavaScript/TypeScript SDK](https://platform.openai.com/docs/libraries)
3. [OpenAI — openai-node 官方仓库](https://github.com/openai/openai-node)
4. [OpenAI — Function Calling](https://platform.openai.com/docs/guides/function-calling)
5. [OpenAI — Structured Outputs](https://platform.openai.com/docs/guides/structured-outputs)
6. [OpenSearch — Hybrid Search](https://docs.opensearch.org/latest/vector-search/ai-search/hybrid-search/index/)
7. [OpenSearch — Hybrid Search Common Filter](https://opensearch.org/blog/introducing-common-filter-support-for-hybrid-search-queries/)
8. [Anthropic — Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval)
9. [Microsoft — GraphRAG Query Engine](https://microsoft.github.io/graphrag/query/overview/)
10. [OWASP — LLM Prompt Injection Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)
11. [OWASP — AI Agent Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html)
12. [NIST — Developing the NCCoE Chatbot: Technical and Security Learnings](https://csrc.nist.gov/pubs/ir/8579/ipd)

---

## 附录 A：生产验收清单

### 知识与解析

- [ ] 原文不可变，版本、hash、有效期、权威级别完整。
- [ ] 各支持格式都有解析成功、低置信度和失败样本。
- [ ] 表格、扫描件、图片和页码坐标可回到原始页面。
- [ ] 解析失败不会以“空文档成功”进入索引。

### 检索与答案

- [ ] BM25 与向量都执行相同前置过滤。
- [ ] 精确编号、中文、同义词和时效切片单独评测。
- [ ] 重要事实逐条绑定 evidence_id，引用可打开且内容支持 claim。
- [ ] 不可回答、证据不足和冲突时能部分回答或拒答。

### Wiki 与 Graph

- [ ] claim 有必要来源、权限、状态、审核和依赖图。
- [ ] Wiki 页面全文、标题、摘要、目录和 snippet 均不能绕过 claim 可见性。
- [ ] 来源更新、删除和撤权能立即影响派生知识。
- [ ] 不生成跨安全域的 Wiki/Graph 全局摘要。
- [ ] Wiki/Graph 只有经消融证明有收益才扩大范围。

### Agent 与 Harness

- [ ] 模型不能注入 principal、提升权限或调用未注册工具。
- [ ] 工具参数经 schema 校验，执行前由策略引擎授权。
- [ ] 有模型/工具/时间/token/成本上限和循环检测，且额度在每次调用前预占。
- [ ] Chat Completions 工具消息与 tool_call_id 正确回写，证据账本不替代协议历史。
- [ ] 支持取消、超时、重试、降级和结构化工具错误。
- [ ] 不保存或展示隐藏思维链，审计使用结构化状态和证据 ID。

### 安全与运营

- [ ] 跨租户、越权、撤权、旧缓存和旧会话测试全部通过。
- [ ] 文档与图片间接提示注入不能触发越权工具或数据外泄。
- [ ] 日志、trace、反馈和评测集执行同等数据治理。
- [ ] 索引、prompt、模型和路由配置均可灰度与回滚。
- [ ] 迟到任务、重放事件和过旧 fencing token 不能重新激活已撤内容。
- [ ] SSE 在终局验证前不发送未验证答案正文或敏感证据。
- [ ] 完成备份恢复、索引重建和权限一致性演练。
