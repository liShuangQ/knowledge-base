# 数据出口授权审计矩阵（Step 8）

> 审计范围：Step 8 时点系统全部「数据出口」（检索、引用、下载、页面图、缓存、
> 会话、日志、SSE、调试接口）。Agent 工具出口在 Step 10 建立后单独补齐同等审计。
> 每行结论：**PDP 复核 / manifest 终审 / fail closed** 三要素的落地位置。

## 1. 出口矩阵

| # | 出口 | 入口授权 | PDP 复核 | manifest 版本终审 | fail closed | 位置 |
|---|---|---|---|---|---|---|
| 1 | `POST /query`（答案/证据包） | authenticate（租户/主体服务端解析） | 第 3 道批量 decideBatch（deny 优先、无匹配 allow 即拒） | 第 3 道 gateByManifest（blocked/无 manifest/非 current-fallback 全拒） | 无证据拒答、生成失败拒答、claim 校验失败删 claim | `services/queryService.ts` |
| 2 | `POST /query/stream`（SSE） | authenticate | 同上（与 /query 同一 runQuery 实现） | 同上 | 终局前仅阶段枚举；answer 只进 result 且经全部校验 | `routes/query.ts` |
| 3 | `GET /query/evidence/:id`（引用打开） | authenticate | 第 4 道逐条 decide | blocked/版本退出可见集 → 404 | 统一 404（不区分不存在/他人/已撤权） | `services/queryService.ts openEvidence` |
| 4 | `GET /documents`（列表） | authenticate | 普通用户逐文档 PDP（admin 豁免元数据，内容出口不豁免） | blocked 文档对普通用户隐藏 | deny 一律不进结果 | `routes/documents.ts` |
| 5 | `GET /documents/:docId`（详情） | authenticate | requireDocVisible（admin 豁免） | —（元数据） | deny → 404 | 同上 |
| 6 | `GET /documents/:docId/versions/:id` | authenticate | requireDocVisible | —（状态视图） | deny → 404 | 同上 |
| 7 | `GET /documents/:docId/preview`（解析内容预览，内容出口） | authenticate | requireDocVisible（deny/缺失 404） | blocked→404；普通用户仅 current/fallback；admin 可指定任意版本复核 | 无 manifest/无解析结果 404 | 同上 |
| 8 | `GET /resources/:docId/access`（访问检查） | authenticate | 即 PDP 本体 | — | deny → 403 且落审计 | `routes/access.ts` |
| 9 | 上传原文下载/预览（原始文件回传） | — | **未建立**（上传内容只进隔离区；设计上不回传原始文件，预览走 #7 DocumentIR） | — | 构造上不存在 | — |
| 10 | 页面图片渲染 | — | **未建立**（页面图出口尚未实现；实现时必须逐资源 PDP+manifest，同 #3 模式） | — | 未提供即不可访问 | 规划中（复用 #3 模式） |
| 11 | 安全查询缓存（进程内） | — | 键含 tenant+principal+权限指纹+authz_generation（键不同即不可命中） | index_generation 入键（蓝绿切换即失效） | 治理变更 invalidateTenant 显式失效；transient 失败不缓存 | `lib/secureCache.ts` |
| 12 | Web BFF 会话（httpOnly Cookie） | 登录（Keycloak 密码模式→HMAC 签名 Cookie） | 每次请求以 token 主体重新走 #1-#8；撤权后旧会话零返回（token 只证明身份，不含授权） | — | 401 统一引导登录；代理响应 no-store | `apps/web/src/lib/session.ts`、`app/api/proxy` |
| 13 | 普通日志（pino） | — | — | — | redact authorization/cookie；/query 日志只记 id/计数；错误 5xx 不回显内部消息 | `app.ts` |
| 14 | 安全审计日志（security_audit_log） | — | — | — | 追加-only（无 UPDATE/DELETE 路径）；只含 id/动作/原因码/request_id；kb-admin 可读 | `services/securityAudit.ts` |
| 15 | `GET /openapi.json`（调试接口） | — | — | — | **fail closed**：默认 404，`ENABLE_OPENAPI=1` 显式开启（仅开发 compose） | `app.ts` |
| 16 | `GET /healthz` 等 | 公开（无数据） | — | — | 只暴露组件健康布尔 | `routes/health.ts` |
| 17 | Agent 工具出口 | — | — | — | **未建立（Step 10 审计）**；本步不伪造 | 规划中 |

## 2. 撤权/删除的失效链（为什么"旧的东西"全都失效）

任何授权面变化（ACL 替换 / 删除 / 撤版 / 治理字段变更）：

1. **同步**：`bumpTenantAuthzGeneration`（principal 每请求从 DB 重读代际）+
   删除/撤版在同事务竖 `manifest.blocked` / 收缩可见版本集（栅栏先于响应返回）；
2. **同步**：`SecureQueryCache.invalidateTenant`（纵深防御；键含代际本已必 miss）；
3. **异步**：`acl.replaced`（priority=2）/ `apply_tombstone`（priority=1）任务重算
   索引 ACL token / 物理清理 chunk——认领序 `ORDER BY priority` 保证先于普通摄入
   （index_version=3 / scan_version=4）执行；
4. **兜底**：查询期三重终审（索引 token 预过滤 → manifest 终审 → PDP 批量复核）
   与证据打开逐条复核（#1/#3），异步任务失败不清除阻断。

## 3. 缓存安全论证（§6.5）

- 键成分：`v(键结构) | tenant | principal_id | sha256(roles+groups) |
  authz_generation | index_generation | normalizeQuery(问题) | domain | as_of |
  model | rerank | generation/retrieval pipeline version`。
- 推论：任一成分变化 ⇒ 键变 ⇒ 不可命中旧值。撤权（代际↑）、索引蓝绿（代际 id 变）、
  换模型/prompt 版本（版本串变）、权限指纹变化（角色/组变）均覆盖。
- 值为 JSON 字符串存储、get 深拷贝：调用方篡改不回写；命中重放原响应
  （含原 query_id，反馈按原 run 对账），不重复落 query_run/query_evidence。
- 高敏内容不做跨用户共享：principal_id + 权限指纹都在键内，天然用户私有。

## 4. SSE 安全论证

- 问题走 POST body（不进 URL/访问日志）；
- 终局验证前只发 `progress` 事件，data 仅有 `{stage}` 枚举（retrieving/gating/
  reranking/evidence/generating/verifying）——构造上无法携带内容；
- 答案只出现在 `result` 事件，与 POST /query 共用同一 runQuery（同五道授权、
  同注入防线、同引用校验），无旁路；
- 缓存命中时直接发 result（无进度帧）——重放语义，不产生新内容。

## 5. 注入防线（§12.1）

- 检索内容一律视为不可信数据；防线是**确定性删除**而非 prompt 劝阻；
- 作用面：claim 正文、模型自报 conflict 描述、模型自报缺口建议
  （`lib/injectionGuard.ts` 七类模式：中英覆盖指令/角色伪装前缀/套取系统提示/
  人设覆盖/模式切换/越权宣称）；
- 模式保守设计：允许漏报（引用校验与权限门兜底），不允许把正常业务句子误删
  （`injection-guard.test.ts` 零误报用例锁死）；
- 检测器不是完整安全边界（§12.1）：权限/工具/数据流控制限制后果。

## 6. 审计结论

- 既有出口全部服务端裁决，无前端隐藏/prompt 替代授权的反模式；
- 未建立出口（#9 #10 #17）构造上不可访问或未实现，已在矩阵标注建立时的强制模式；
- fail closed 验证：`make test-security`（认证边界）、`make test-acl-matrix`
  （策略矩阵）、`make test-query-security`（查询越权）、`make test-injection`
  （注入免疫）、`make test-revocation`（撤权/删除/缓存/会话/审计）。
