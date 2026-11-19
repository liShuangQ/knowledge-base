# Runbook：蓝绿索引重建、回滚与配置回退（Step 12）

> 适用场景：换嵌入模型/换切块器/检索管线升级后的索引重建；索引代际异常回滚；
> 生成/嵌入/Wiki/Agent 模型或 prompt 配置的回退。所有操作均在本地试点拓扑
> （docker compose 单机）上验证；生产多节点执行需额外考虑并发与停机窗口。

## 0. 一页速查

| 症状/目标 | 动作 | 命令 |
|---|---|---|
| 换了嵌入模型（指纹变化），播种/检索报「管线指纹已变更」 | 蓝绿重建 | `pnpm --filter @kb/api run reindex:env`（缺省读 .env；`--force` 强制） |
| 新索引代际质量异常，要回到上一代 | 激活上一代 | 见 §2（手动激活 retired 代际） |
| 生成模型/网关故障（查询全部 generation_unavailable 拒答） | 回退 provider | 见 §3（.env 回退 + 重启 api） |
| prompt/解析语义变更 | 递增版本号 | `GENERATION_PIPELINE_VERSION`（apps/api/src/services/generationVersion.ts） |
| 索引与 PG 漂移 | 对账 | `make reconcile` |

## 1. 蓝绿索引重建（无空窗）

架构事实（Step 5 冻结）：**OpenSearch 是 PG 的派生索引**。每个物理索引
`kb-chunks-gen-<fingerprint>-<seq>` 对应一行 `index_generation`；
活跃代际由 `active=active` 行决定；写入侧（indexVersion）与查询侧
（hybridSearch）都以「当前 active 代际」为目标。重建 = 新建代际 →
从 PG 全量重建 → 校验（文档数/chunk 数/ACL 抽样）→ 原子切换 active。

```bash
# 1) 变更嵌入/管线配置（.env 或代码）
# 2) 重建（rebuildGeneration：building→ready→active 无空窗；旧代际 retired）
pnpm --filter @kb/api run reindex:env          # 按 .env 当前配置
pnpm --filter @kb/api exec tsx src/scripts/reindex.ts --force   # 指纹相同也强制重建
# 3) 对账
make reconcile
```

回退语义：切换是代际级的；旧代际 retired 但**数据未删**。回滚 = 把
`index_generation` 的 active 指回旧代际（见 §2）。

已知护栏（不要绕过）：
- 指纹不一致时单文档 `indexVersion` 会 fail closed 拒绝写入旧向量空间——
  这是特性不是故障；必须走蓝绿重建；
- 重建期间迟到写任务以「重建时的 active 代际」为准，不会写进 retired 代际。

## 2. 索引代际回滚（激活上一代）

```sql
-- 1) 查看代际史
SELECT generation_id, fingerprint, status, created_at
FROM index_generation ORDER BY created_at DESC LIMIT 5;
-- 2) 指回旧代（单事务两行：新 active 置 retired，旧 retired 置 active）
BEGIN;
  UPDATE index_generation SET status='retired' WHERE status='active';
  UPDATE index_generation SET status='active' WHERE generation_id='<旧代际>';
COMMIT;
```

回滚后必须验证：

```bash
make reconcile          # 文档数/chunk 数/ACL 抽样/当前版本数
make eval-ci            # 检索链路 + 安全门禁（mock，分钟级）
```

注意：若回滚原因是「换嵌入模型」，回滚到旧指纹代际后，**必须同时**把
.env 的嵌入配置改回与旧代际一致的模型，否则新写入会被指纹门拒绝。

## 3. 模型 / prompt 配置回退

四类 provider 全部由 .env 驱动、启动时装配、缺配置 fail closed（不会静默降级
成 mock 充当真实结果）：

| 配置组 | 环境变量 | 失败表现 | 回退动作 |
|---|---|---|---|
| 问答生成 | `GENERATION_PROVIDER/BASE_URL/API_KEY/MODEL/TIMEOUT_MS` | 查询拒答 `generation_unavailable` | 改回上一个可用组合 → `docker compose up -d api` 重建容器 |
| 嵌入 | `EMBEDDING_PROVIDER/BASE_URL/API_KEY/MODEL/DIM`（+`TIMEOUT_MS/BATCH_SIZE` 慢网关参数） | 索引任务失败（fail closed 重试） | 改回旧模型 → 重启 api/worker → 若代际已是新指纹，按 §1 重建 |
| Wiki 编译 | `WIKI_COMPILER_MODE/URL/API_KEY/MODEL/TIMEOUT_MS` | 新 claim 停留 draft（不阻塞检索） | 改回可用模型；已 draft 的 claim 重新发布版本即可重编 |
| Agent 网关 | `AGENT_PROVIDER/BASE_URL/API_KEY/MODEL`（+预算参数） | Agent 启动即 fail closed | 改回可用网关 → 重启 api |

慢网关参数（Step 11 引入）：`EMBEDDING_TIMEOUT_MS`（默认 30s）、
`EMBEDDING_BATCH_SIZE`（默认 64）。内网共享推理层拥塞时批延迟可达分钟级，
先调这两个参数再考虑换模型。

prompt/解析语义变更纪律：改 `SYSTEM_PROMPT`/解析器行为必须递增
`GENERATION_PIPELINE_VERSION` 并重跑 `make eval-baseline`，报告版本号
随指标落档（docs/eval/baseline.md 头部）。

## 4. 查询缓存与配置回退的联动

安全查询缓存键含模型/重排/索引代际/授权代际——回退模型或重建索引后
旧缓存**自动失效**（键成分变化），无需手动清缓存；撤权/删除另有
authz_generation 与租户级失效广播兜底（Step 8）。

## 5. 演练要求

生产上线前至少演练一次：蓝绿重建期间并发查询无空窗（可用 `make perf-smoke`
压查询同时执行重建）、§2 回滚、§3 每类 provider 回退，并记录耗时。
