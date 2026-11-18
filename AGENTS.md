# AGENTS.md — 本仓库 AI 执行协议（每次会话第一件事：读完本文件）

> 本仓库按「一个会话一个 Step」的节奏由 AI 编码代理施工。本文件是执行纪律的仓库侧锚点；
> 完整协议以实施计划 §0 为准，两者冲突时以实施计划为准。
> 遇到问题以第一性原理出发，找寻问题根源处理，不临时处理表象从而留下技术负债。

## 会话启动（按序执行，不得调换）

1. 读设计（已冻结）：`doc/企业级知识库系统_可信RAG-AgenticRAG与LLM-Wiki架构设计.md` 中与当前 Step 相关的章节，不重新设计架构。
2. 读计划：`doc/企业级知识库_可运行实施计划与AI任务包.md` 的 §0、§1、§2、§3、§4，以及当前 Step 的完整小节（含「不在本步做」）。
3. 运行 `python3 scripts/next_step.py`（只读），与 §1 进度总表核对；不一致时以 §1 表为准并修正脚本。
4. 按 §0.3 判定当前 Step，输出 §0.5 执行宣言。
5. 只实现该 Step，运行其「验收」下的全部命令，把真实输出留在会话中。
6. 按 §0.6 更新台账（§1 对应行 + Step 头部状态镜像 + 派生指针），提交 `step(N): <一句话>`。
7. 按 §4 固定交付格式汇报，然后停止；不得接着做下一个 Step。

## 硬规则（违反任一条，本步判定为失败）

1. **一次一个 Step**：不合并、不跳步、不预埋下一步骨架代码。
2. **不可绕过权限**：授权一律由服务端代码中的确定性 ACL/PDP 执行，不交给模型、prompt 或前端；
   未授权内容不得进入上下文、日志、trace、SSE 或缓存。
3. **§0.3 判定**：当前 Step 只能由计划 §0.3 的判定算法（或 `scripts/next_step.py`）得出；
   不得询问人工「做哪一步」，不得自行改判。
4. 不改验收条件、不降低门禁、不删除或跳过测试来换取通过。
5. 没有真实命令输出不得标 `[x]`；不得编造输出，也不得「推定通过」。
6. 不改「人工签收」列、不改依赖顺序、不改里程碑范围；签收只能由人工完成。
7. 缺凭据、真实语料、IdP/ACL 数据、产品决策 → 标 `[!]` 并停止，说明需要什么。
8. 原文、密钥、token、证据内容不得进入日志、trace、SSE 或提交。
9. 不引入与本 Step 无关的新技术栈或大型依赖。

## 台账与提交约定

- 唯一台账：实施计划 §1 进度总表（含各 Step 头部 `**状态**` 镜像）；禁止另建 `PROGRESS.md`、`state.json`、看板等第二套进度文件。
- 每步独立提交：`step(N): <一句话>`（子步 `step(4B): <一句话>`）；提交内容 = 本 Step 变更 + 本次台账更新 + `docs/html/` 对应文档的同步更新（见下节协议）。
- §1 备注列必须写：验收结果（通过/失败的关键行）、commit hash、限制项。
- 提交证据优先级：真实命令输出 > 提交记录 > 产物存在 > 文档声明。

## HTML 设计文档协议（docs/html，与代码同步维护）

`docs/html/` 是面向「零基础读者也能看懂、照着能复刻、进而能安全演进」的工程实录文档集：
`index.html`（总览）+ `step-0.html … step-10.html`（与实施计划 Step 同编号）+ `eli5-kb-pipeline.html`（科普版）。
样式与交互只依赖 `assets/docs.css` / `assets/docs.js`，纯静态、无外部依赖，`file://` 直接可读。

**什么时候必须动这里**（与本 Step 代码同一提交）：

1. 完成新 Step → 新增 `step-N.html`，并在 `index.html` 的 Step 地图、验收表补行补链接；
2. 新增/修改功能、修 bug 导致行为、参数、阈值、端口、镜像版本变化 → 回改对应 Step 页的「运转流程 / 参数与配置表 / 数据样例」；
3. 换镜像或换 tag → 同步 `index.html` 镜像表与对应页「镜像内部」；
4. 文档解释与代码冲突 → 以代码为准修正，并在该页页脚「事实来源」注明勘误日期。

**每篇七要素**（缺一不可）：

1. 为什么这么做：取舍与防的坑（含类比）；
2. 运转流程逐步拆解：每步「触发 → 做什么 → 数据/状态变成什么样 → 代码在哪（`path:line`）→ 失败会怎样」；主流程必须配 `.diagram[data-anim]` 动画（节点带中文 `data-note`，可暂停、可点选）；
3. 核心代码地图：`.filetree` 列出关键文件与一句话职责；
4. 参数与配置表：参数 / 默认值 / 在哪改（env 名或常量文件）/ 调整影响（改大改小分别会怎样）；
5. 数据长什么样：真实感 JSON / SQL / HTTP 样例（标注「示意，字段以 schema 为准」）；
6. 验收证据：真实命令输出，不编造数字；
7. 踩坑清单 + 「想复刻？照这个顺序做」。

**术语注释**：正文中的英文技术名词**首次出现必须加中文括注**，解释它是干什么的（不是直译单词）；
同页再次出现可不注；统一译法以 `index.html` 术语表与科普版「术语小词典」为准，新增通用术语要回填这两处。

**硬纪律**：数字 / 阈值 / 公式一律来自真实代码与命令输出，不得编造或“约等于”；不自造 JS、不引入外部库、不用 emoji 当图标；
topnav 保持 12 项全量导航；不把未完成的 Step 写成既成事实。

## 技术基线

已由 ADR-0001（`docs/adr/0001-stack-and-scope.md`）冻结。业务代码开始依赖后不得换栈；
任何变更必须新写 ADR 并经人工签收。

## 目录速览

```text
knowledge-base/
  AGENTS.md              # 本文件：AI 执行协议
  README.md
  Makefile               # Step 0 为帮助+占位；真实目标自 Step 1 起提供
  doc/                   # 设计文档与实施计划（进度台账在计划 §1）
  docs/
    adr/                 # 架构决策记录
    contracts/           # 契约单一事实源（DocumentIR 等）
    html/                # 工程实录文档（index + step-0~10 + eli5 科普版），按 AGENTS.md 协议同步维护
    runbooks/
  apps/
    api/                 # Fastify API（Step 1+）
    web/                 # Next.js（Step 7+）
    ingestion-worker/    # Python 解析 Worker（Step 4+）
  packages/
    contracts/           # 契约生成物（Step 1+）
    retrieval/           # OpenSearch/PG 检索适配（Step 5+）
    agent-harness/       # 自研 TS Harness（Step 10+）
    policy/              # Principal/ACL/PDP（Step 2+）
    telemetry/           # Trace/指标/脱敏（Step 12+）
  infra/
    compose/             # Docker Compose（Step 1+）
    opensearch/
    keycloak/            # Step 2+
    migrations/          # SQL 迁移（Step 1+）
  tests/
    fixtures/ security/ e2e/ eval/
  scripts/
    verify_step0.py      # Step 0 骨架自检
    next_step.py         # 只读判定当前 Step
```
