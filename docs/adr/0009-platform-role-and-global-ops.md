# ADR-0009：平台级角色与全局操作收口

- **状态**：已接受（用户 2026-12-13「全按你的推荐和意见去做」；本 ADR 记录该裁定与推荐依据）
- **决策依据**：2026-12-04 对抗性审查发现——两个「全局副作用」操作只有租户级 `kb-admin` 守卫：
  (A) `POST /admin/index/rebuild` 以 `tenant_id: "system"` 入队，`rebuildGeneration` 的 SQL
  不带租户条件，任一租户管理员传 `force:true` 即可把全部租户的正文重新嵌入（费用+出境）；
  (B) 评测中心 mock 运行把全局活跃代际切到 mock 指纹，恢复代码在 `runEvalSuite` 的
  try/finally 之外，评测失败即永久停在 mock 代际。
- **影响范围**：认证守卫、realm 模板、admin/telemetry/eval 路由、评测子进程、runbook

## 背景

代码事实（2026-12-04 核对）：

- 系统唯一的管理角色是 `kb-admin`，语义是**租户级**（身份管理、ACL、空间、文档治理、
  配额都按「本租户」收口）。但存在三类**副作用覆盖全部租户**的操作，却同样只要求
  `kb-admin`：
  1. 索引蓝绿重建（全局代际翻转，`activateGeneration` 更新全部 manifest 的
     `active_index_generation` 与 `fencing_token`）；
  2. mock 评测的代际切换（同样全局）；
  3. `/metrics` 与 `/admin/telemetry/*` 暴露全局指标与 trace（跨租户可见性）。
- `rebuildGeneration` 的实现是全局单代际（单活跃指针），**无法按租户限定**——
  「限定本租户重建」需要按租户代际化整个索引模型，属换栈级变更，不在本 ADR 范围。
- 评测语料播种在独立评测租户，代际同样全局；评测运行本身是评测中心的核心功能，
  应保留给各租户管理员。

## 决策

### 1. 新增 `kb-platform` 角色（平台级）

- 与 `kb-admin` 同机制：Keycloak 用户属性 `kb_roles` 的一个取值，服务端从已验证 token
  的 `kb_roles` claim 读取，不引入新的角色基础设施。
- `kb-platform` 蕴含 `kb-admin` 的全部能力（平台运营者也是租户管理员）；仅 `kb-admin`
  的用户拿不到它。
- 认证插件新增 `requirePlatform()` 守卫：`roles.includes("kb-platform")`。
- 本地 realm 模板给 `admin`（tenant:a）加上该角色，便于本地与 E2E 演练；
  `admin-b` 保持只有 `kb-admin`，作负例对照。**改模板需 `make keycloak-reset` 生效**。
- 界面准入：`kb-platform` 专属操作在 Web 上只对该角色可见。

### 2. 全局操作收口清单

| 端点/操作 | 现状 | 改为 |
|---|---|---|
| `POST /admin/index/rebuild` | kb-admin（任一租户） | **requirePlatform**（全局代际翻转是平台操作） |
| `GET /admin/telemetry/snapshot|dashboard|traces` | kb-admin（任一租户，看全局） | **requirePlatform**（全局观测面） |
| `GET /metrics` | 静态 token | 不变（Prometheus 抓取口径，与角色体系正交） |
| `POST /admin/eval/runs`（评测运行） | kb-admin | **保持 kb-admin**（核心功能），但修复代际互斥与恢复缺陷（§3） |
| `POST /admin/tenants`（租户开通） | kb-admin + assertOwnTenant | **requirePlatform**（批次 6 落地，本 ADR 一并裁定） |

### 3. 评测代际的健壮性（不改变「谁可运行」）

- `runChild.ts` 的代际恢复（`:213-220`）移入覆盖 `runEvalSuite` 的 try/finally——
  评测失败也**无条件恢复**原代际；
- mock 与 real 运行的入队已由 `pg_advisory_xact_lock('kb-eval-run-enqueue')` 串行化；
  子进程内代际对齐再取同一 advisory lock，防止与平台重建并发互踩；
- 恢复失败时把 `eval_run.error` 写明「代际恢复失败需人工对齐」，不静默。

### 4. 审计与文档

- 新增审计动作 `platform.rebuild`（索引重建入队）与 `tenant.created`（批次 6 落地时）；
  操作者若非平台角色被拒时沿用 `access.denied`。
- runbook 同步：`local-development.md` 补 `kb-platform` 角色与 reset 提示；
  `security-incident.md` 的勘误另由批次 2 处理。

## 后果

- **正**：单租户管理员无法再影响其它租户的索引代际、费用与观测面；评测失败不再
  卡死全局检索链路。
- **代价**：平台操作需要平台角色持有者（本地由 `admin` 兼任）；realm 模板变更需
  `make keycloak-reset`（会丢卷内身份变更，本地重建即可）。
- **风险与缓解**：角色授予仍由 realm/Keycloak 侧管理（不提供界面升降级，与 kb-admin
  同口径）；`kb-platform` 数量应极少，泄漏面可控。

## 验收口径

- tenant:b 的 `admin-b`（仅 kb-admin）调 `/admin/index/rebuild` → 403；
  `admin`（kb-platform）→ 202 入队。
- `admin-b` 读 `/admin/telemetry/*` → 403；`admin` → 200。
- mock 评测中途抛错（注入失败用例）→ eval_run 状态 error，且
  `getActiveGeneration().fingerprint` 恢复为 env 真实指纹。
- 既有 `make test` / `make ci` 全绿（lint 已于批次 0 转绿）。
