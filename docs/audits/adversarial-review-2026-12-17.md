# 对抗性审查报告（2026-12-17）

> 审查对象：`feat/productization-m1` @ `d97abb2`（工作区另有未提交的 `AGENTS.md` / `design.md` / `原型/`，未纳入本次审查对象）。
> 方法：逐模块攻击者视角审查——策略/认证 → 查询与证据 → 文档/上传/回收站清除 → Wiki 与关系图 → Agent → 通知/租户/可观测 → 身份与组 → Worker/基础设施/迁移 → Web/BFF → 测试/门禁/供应链。证据为真实代码位置与运行中栈的实测输出；只做审查与记录，未改动业务代码。
> 前置：`docs/audits/adversarial-review-2026-12-15.md`（N1–N8 / K1–K9）。本报告只列**新发现**，并单独核实前次项的现状。

## 总评

核心安全骨架（PDP fail-closed、三道门、SQL 全参数化、安全缓存键、身份变更栅栏、purge/restore 锁序、BFF 会话）仍未被正面攻破。本轮新发现集中在**新增功能（Wiki 关系图、通知、租户控制台、可观测）的投影一致性、资源生命周期的失败路径、以及门禁的 fail-closed 性**，无跨租户直通越权；其中 1 项（R1）是可直接复现的敏感标题泄露，1 项（R2）是「彻底删除」名不副实的合规缺口。

| 编号 | 级别 | 主题 | 状态 |
|---|---|---|---|
| R1 | 高 | Wiki 关系图 `entity_name` 未做交集投影 + 缺 manifest 终审 | ✅ 已修（2026-12-18） |
| R2 | 中高 | 清除只删一个对象却清空全部版本账本；删对象失败被吞仍置 purged | ✅ 已修 |
| R3 | 中 | 上传先写对象存储后验配额/权限，拒绝后孤儿对象永久残留（配额绕过写盘） | ✅ 已修 |
| R4 | 中 | `query_business_api` 证据永远进不了终局校验（工具事实性失效） | ✅ 已修（定位收口） |
| R5 | 中 | 出网白名单可被 IPv6 字面量绕过（TS/Python 双侧，已实测） | ✅ 已修 |
| R6 | 中 | 内置可观测看板 `fetch` 不带 Bearer，页面自身永远 401 | ✅ 已修 |
| R7 | 中低 | 审计三处缺口：读端漏列 `platform.tenant_status`、质量复核裁决零审计、Wiki 审核用软模式 | ✅ 已修 |
| R8 | 低中 | `/query/stream` 不支持断连取消；BFF 代理 180s 超时切断 SSE | ✅ 已修（API 侧断连取消；BFF 180s 超时维持——Next.js fetch 无原生 SSE 透传超时，属独立优化） |
| R9 | 低 | 治理生效时间窗：`null` 无法清空、空串直达 DB 变 500 | ✅ 已修 |
| R10 | 低 | 门禁与供应链残余缺口：`make ci` 不含 `make test`/安全专项；GitHub workflow 失同步；`security-check.sh` fail-open；基础镜像/actions/pip 未钉 | ◐ 部分已修（pip --hash 与 dependabot 遗留） |
| R11 | 低 | `getWikiGraphForUser` 无租户级上界（每次请求全租户聚合），多引用 claim 的标题投影计数口径失真 | ✅ 计数已修（随 R1）；聚合上界维持设计现状 |
| R12 | 观察 | kb-admin 的 `/documents/:docId/preview` 可看任意版本且无审计（文档化取舍，但未进 ADR/审计） | 设计取舍 |
| R13 | 观察 | `purge_due` 每小时最多 50 篇的吞吐上限 | 设计取舍 |

---

## 新发现

### R1 [高] Wiki 关系图：部分可见页面的 `entity_name` 原样回显 + 缺 manifest 终审

**位置**：`apps/api/src/services/wikiService.ts:2353-2363`（`getWikiGraphForUser`）、`:2261-2276`（可见性判定）；前端 `apps/web/src/app/(main)/wiki/graph/page.tsx:155-158`。

**事实**：
- 同一文件在 `listPagesForUser`（1986-2097）、`getPageProjection`（1657-1664）、`gateWikiClaims`/`pageTitleVisibility`（1292-1358）都坚持「交集投影」：页面**全部** active claim 对该主体可见才给 `title`/`entity_name`，注释写明「entity_name 即标题内容，与 title 同门（防敏感实体名借元数据泄露）」。
- 关系图里 `pageRows` 却写成：
  ```ts
  entity_name: sample.entity_name,             // ← 无条件原样返回
  title: vis >= total && total > 0 ? sample.entity_name : null,
  ```
- 关系图页的渲染是 `p.title ?? p.entity_name ?? "知识页（标题不可见）"`：`title` 被投影为 null 时，前端正好回退到泄露的 `entity_name`，「标题不可见」分支永远走不到。
- 此外关系图只做 PDP 批量裁决 + `claim.state='active'`，**没有** manifest 终审（`current/fallback` 版本、`blocked`）；与 `gateWikiClaims`（1243-1252 检查 `manifestOk`）和 `listPagesForUser`（2046-2056）口径不一致，文档所述「三道门无豁免」在此处少了一道。

**影响**：仅对页面部分 claim 有权限的主体（例如只有 finance 组权限、页面另含 hr 来源 claim）本应看不到该实体标题，却可从 `/wiki/graph` 响应直接读到 `entity_name`，并在关系图上看到。属于敏感实体名泄露（PDP 层面文档可见，但标题交集投影被绕过）。

**测试盲区**：`apps/api/test/wiki-graph.test.ts:44-50` 只断言了字段名集合，注释虽写「页面标题交集投影」但没有构造「部分可见页面」断言 `entity_name === null`。

**建议**：与 `title` 同门投影 `entity_name`（`allVisible ? sample.entity_name : null`）；可见性判定改为复用 `gateWikiClaims`/`pageTitleVisibility` 的 manifest+PDP 口径（或直接复用同一个投影函数）；补「部分可见页面 → entity_name/title 均为 null、前端不渲染实体名」的用例。

---

### R2 [中高] 回收站清除：单对象删除 + 吞错置 purged，与「物理删除原文件」承诺不符

**位置**：`apps/api/src/services/purgeService.ts:129-139`、`:155-159`、`:176-181`；登记来源 `apps/api/src/services/indexService.ts:238-273`（`document_deletion` 每行只有**一个** `version_id/storage_key`）。

**事实**：
1. `document_deletion` 在删除时只登记「删除时的当前版本」的 `storage_key`（024 迁移注释也写明单版本）。
2. `purgeDocument` 删除该单个 `entry.storage_key`，随后 `DELETE FROM source_version WHERE tenant_id=$1 AND doc_id=$2` 清掉**全部版本**的账本行。多版本文档（`superseded` 历史版本仍在 `source_version` 且有各自对象 `raw/{tenant}/{doc}/{version}/{hash}`）的旧版本原文件从此既无账本引用、也无任何清理路径而永久留在对象存储。
3. 第 134-139 行 `catch { objectsDeleted = 0 }`：对象存储删除失败**不阻断**流程，登记仍置 `purged`，审计记 `objects=0`。之后对 `purged` 的清除按幂等空操作返回（107-110），**没有任何重试/补偿入口**；而 `objectStore.delete` 是「全库唯一对象删除点」。
4. 审计文案 `objects=1` 实为「发起了一次删除」，不是「对象确实不存在了」——与 ADR-0008 §4 的「物理清除」口径存在落差。

**影响**：删除多版本文档后跑「到期清除」，用户/合规侧按 `purged` 认为原文件已物理删除，实际旧版本原文仍在对象存储中可被持有对象存储凭据者取回；单对象、瞬时失败同样留下无据可查的孤儿字节。与 R3 的孤儿对象叠加，对象存储只会增不会减。

**建议**：`document_deletion` 记录全部版本 `storage_key`（或清除时按 `source_version` 行现取全部 `storage_key` 再删账本）；对象删除失败应让清除返回可重试错误（或把待删键落表由调度器重试），不应静默置 `purged`；`objects_deleted` 语义改为「删除成功/失败计数」并区分。补「多版本文档清除后对象全部不存在」「对象删除失败不置 purged」用例。

---

### R3 [中] 上传先写对象存储后校验配额/权限：孤儿对象永久残留，可绕过配额写满磁盘

**位置**：`apps/api/src/services/uploadService.ts:113-124`（`putImmutable` 在事务之前）vs `:126-233`（配额、空间权限、可见性终审都在之后的 DB 事务内）。

**事实**：
- 配额（bytes/files，163-184）、空间存在与上传权限（`assertCanUploadToSpace`，202）、既有文档 PDP 终审（225-229）都在 `putImmutable` **之后**；任何一步拒绝或事务异常回滚，已写入 S3 的对象没有删除路径（全库唯一对象删除点在 `purgeService`，且需已有版本/登记）。
- 存储键 `raw/{tenant}/{doc}/{version}/{hash}` 可预测/可重复；同一用户超配额后每次仍可发起 25MB 的上传，对象仍被写入，只是 DB 不记账。`QuotaExceededError` 返回 413 仅是账本口径。

**影响**：① 任何普通用户可在配额耗尽后无限写盘（多租户共享同一 bucket，挤占所有租户/宿主机磁盘）；② 被拒绝的越权追加版本请求也会先落一份对象；③ 孤儿对象永不被任何清理路径回收（包括备份/恢复演练的字节对账）。

**建议**：把配额/空间/可见性预检前移到 `putImmutable` 之前（事务内锁租户行后写入可在提交失败时删除，或采用「预留-写入-登记」两阶段并在失败路径删除对象）；至少对拒绝路径调用 `objectStore.delete(storageKey)`（成功或忽略幂等）；把孤儿对象纳入 `reconcile` 或定期扫描。

---

### R4 [中] `query_business_api` 的证据无法通过终局校验（工具事实性失效）

**位置**：`apps/api/src/services/agentService.ts:774-781`（返回 `evidence: [{ evidence_id: 'ev:api:…', source: 'query_business_api' }]`，未调用 `evidenceStoreAdd`）；对照 `:533`（仅 `search_raw` 写入 `evidenceStore`）、`:252`（响应 `evidence` 取自 `evidenceStore`）、`:404-447`（`verifyClaims` 只认 `evidenceStore` 内的 id）。

**事实**：业务 API 返回的 `evidence_id` 只进入 `EvidenceLedger`（`agentLoop.ts:202`），从未进入 `evidenceStore`；`verifyClaims` 中 `byId.get(id)` 必为 undefined → 引用业务 API 证据的 claim 一律以「claim 引用的证据不在本次证据账本内，已删除」被丢弃。最终响应 `evidence[]` 也不含它。现有测试只覆盖该工具被拒（`agent-security.test.ts:326`），没有任何「业务 API 返回事实 → 被 claim 引用并保留」的用例。

**影响**：若按设计（§9.5 只读业务事实）该工具应能支撑答案事实，则它当前产不出任何可验证 claim，模型只能把它当线索另找文档，工具名与响应里的 `evidence` 声明误导模型（浪费工具轮次、降低命中率）。若设计上不允许业务 API 事实入答，则应去掉无效的 `evidence` 字段并明确工具定位。

**建议**：二选一：把业务 API 结果按受控格式写入 `evidenceStore`（并纳入注入防线/支持度校验与 2000 字摘录边界），或明确该工具只做线索并移除 `evidence` 输出；补一条成功引用端到端用例。

---

### R5 [中] 出网白名单可被公网 IPv6 字面量绕过（TS / Python 双侧，实测）

**位置**：`packages/policy/src/egress.ts:68-77`（`if (!host.includes(".")) return;`）；`apps/ingestion-worker/src/kb_worker/vision.py:41-59`（`if "." not in host: return`）。

**实测**（当前仓库构建产物 + 空 `EGRESS_ALLOWED_HOSTS`）：

```text
ALLOWED: https://[2606:4700:4700::1111]/v1      # TS assertEgressAllowed
ALLOWED: http://[2001:4860:4860::8888]:8080/x   # TS + Python 均为 ALLOWED
ALLOWED: https://[::ffff:8.8.8.8]/x             # TS
```

**原因**：两套实现都用「主机名不含点 = 容器内网服务名」作为放行条件，未把 IPv6 字面量（含方括号）从该分支排除；`[2001:4860:…]` 无点字符 → 直接放行。Python 侧 `ipaddress.ip_address` 对公网 IPv6 判 `is_private=False` 后落入 `"." not in host` 同样放行；`::ffff:8.8.8.8` 更是未做 v4 映射解包。现有测试 `packages/policy/test/egress.test.ts` 只测了 `10/172/192/127/[::1]` 与公网域名/IPv4，未覆盖公网 IPv6。

**影响**：威胁模型是「企业原文出境」（嵌入/生成/Wiki 编译/视觉复核/Agent 业务 API 都经此闸）。配置被误指或篡改为公网 IPv6 字面量时白名单完全失效，企业在无显式授权情况下把原文发往公网。

**建议**：主机以 `[` 开头或 `isIP(host)===6` 时单独判定：仅 `::1` 回环放行，其余按 `EGRESS_ALLOWED_HOSTS` 的 host/带端口粒度比对（并解析 `::ffff:a.b.c.d` 按 IPv4 段判定）；Python 侧同步；补 IPv6 正反例测试。

---

### R6 [中] 内置可观测看板页 `fetch` 不带 Bearer，页面自身永远 401

**位置**：`apps/api/src/routes/telemetry.ts:56-73`（`/admin/telemetry/dashboard` 与 `/admin/telemetry/snapshot` 均挂 `app.authenticate` + `app.requirePlatform`）、`:213-220`（页面脚本 `fetch('/admin/telemetry/snapshot')` 无 `Authorization` 头）。

**实测**（运行中栈）：

```text
snapshot no-auth -> 401
dashboard with bearer -> 200
snapshot with bearer -> 200
```

**事实**：HTML 内没有任何 token 注入点，`fetch` 也不带凭据；浏览器打开该页（即便先经 curl/代理带 Bearer 取到 HTML）执行脚本后每次轮询都收到 401，界面固定显示「拉取失败 HTTP 401」。注释宣称「内置本地看板（零外部依赖，轮询 snapshot 渲染）」，实际不可用。测试只覆盖了 GET dashboard 的状态码，没有验证页面脚本能取到数据。

**建议**：要么把该页改为同源 Cookie 认证的独立路由面（不依赖 Bearer 页面），要么改由 Web 管理端（BFF 带 token）承载，或让页面从受控输入框/一次性 token 获取凭据；补一个「页面脚本能拿到 200 snapshot」的可验证路径。至少在页头说明需注入凭据，避免误判。

---

### R7 [中低] 安全审计三处缺口

1. **读端枚举漏列写入端新动作（同类问题第三次）**：`apps/api/src/services/securityAudit.ts:54` 新增写入 `"platform.tenant_status"`，`apps/api/src/routes/governance.ts:986-997` 也在写；但 `GET /admin/security-audit` 的 `action` querystring enum（`governance.ts:1060-1110`）只列了 `platform.rebuild` 与 eval 四动作，**没有** `platform.tenant_status`。管理员按此动作筛选会得到 400 校验错误，审计「写得进去、筛不出来」。
2. **质量复核裁决零审计**：`POST /admin/quality-review/:id/decision`（`governance.ts:544-580`）→ `decideQualityReview`（`governanceService.ts:786-885`）把版本从 `quality_review` 推进到 `quality_checked` 或 `failed`（决定内容能否进入索引与发布），全程无 `security_audit_log` 记录。与 N1 对评测中心「治理动作必须审计」的口径不一致（复核决定同样改变内容发布面）。
3. **Wiki 审核审计用软模式**：`decideClaimReview`（`wikiService.ts:1497-1504`）在事务提交后用 `writeSecurityAudit`（独立模式，写失败只打日志），而 `securityAudit.ts` 明确「权限变更类必须用事务模式/硬模式」；同类还有 `platform.tenant_status` 与 `platform.rebuild`（`governance.ts:986,1028` 均用软模式）。审计写失败时接口仍 200，不满足「成功响应 = 审计已落」的不变式。

**建议**：读端 enum 补列（加一条防漂移测试：所有 `SecurityAuditAction` 枚举值都能被 `/admin/security-audit` 接收）；质量复核裁决补事务内/硬模式审计；Wiki 审核与平台动作用硬模式或与主变更同事务。

---

### R8 [低中] 流式查询取消语义不一致 + BFF 代理 180s 切断 SSE

**位置**：`apps/api/src/routes/query.ts:121-183`（无 `req.raw.on("close")` 绑定）vs `apps/api/src/routes/agent.ts:133`（有 `AbortController` 绑定）；`apps/web/src/app/api/proxy/[...path]/route.ts:39,72-78`。

**事实**：
- 前端「取消」会断开连接，Agent 流式会中止预算循环；但 `/query/stream` 没有断连取消，生成会继续跑完并 `persistRun` 落一条 `query_run`/`query_evidence`（若上游是真实思考模型，费用与延迟照付）。
- BFF 代理对 `fetch` 统一 `signal: AbortSignal.timeout(180_000)`，SSE 分支直接返回 `res.body` 透传，**timeout 仍绑定在 fetch 上**；超过 180s 的流会在传输中途被 abort，客户端 `readSseStream` 只读到截断流，未必收到 `error` 事件（上游 SSE 的 stage 进度仍在发）。Agent 最坏预算 `deadlineMs=90000` 目前不触线，但 `query/stream` 慢网关（思考模型 + `GENERATION_TIMEOUT_MS=120000`）或未来预算放宽会撞线。

**建议**：`/query/stream` 对齐 Agent 挂断连 abort（并把 signal 传给生成 provider）；SSE 代理改为无总超时或仅连接超时（用独立 AbortController，响应头到达后解除 timeout / 设 heartbeat）。

---

### R9 [低] 治理字段生效时间窗：`null` 无法清空，空串触发 500

**位置**：`apps/api/src/routes/governance.ts:150-152`（`effective_from: req.body.effective_from ?? undefined`）、`:105-116`（body schema 允许 `["string","null"]` 无格式）；`apps/api/src/services/governanceService.ts:482-487`、`:531-544`。

**事实**：schema 允许 `null` 但路由 `?? undefined` 把 `null` 变回「未提供」→ 无法清空已设的生效窗口；传入 `""` 绕过 `Number.isNaN(Date.parse(""))` 之外的检查（空串为 falsy，不进校验），随后 `COALESCE($4, effective_from)` 把 `""` 写向 `TIMESTAMPTZ` 列（`003_source_versions.sql:10`）触发 PostgreSQL 类型错误 → 500 而非 400。

**建议**：显式区分「未提供（undefined）/清空（null）/设置（合法 ISO 字符串）」；对非空字符串也做日期合法性校验；补 400/清空用例。

---

### R10 [低] 门禁与供应链残余裂缝

**事实**：
- **`make ci` 不含全量测试**（`Makefile:247`）：仍只有 `eval-ci + eval-security + test-unit + lint + typecheck`；`test-unit` 只跑 10 个文件（含 1 个无 DB 即 skip 的迁移测试），其余 30+ 个 API 测试文件与全部 Playwright/Worker/Agent/回收站/清除专项只在 `make test` 或独立 target。Wiki 图/通知/租户台/流式等新代码合并门禁不覆盖。
- **`.github/workflows/ci.yml` 与 Makefile/门禁失同步**：只跑到 `make test` + security + acl-matrix + index + visibility + reconcile；缺 upload/query-security/injection/revocation/recycle/purge/wiki*/agent*/eval-ci/eval-security/graph 等；且 README 仍称「远端 CI 未配置」，实际 workflow 已存在却不对称。
- **`scripts/security-check.sh:9` fail-open**：`AUDIT=$(pnpm audit --prod --json 2>/dev/null || true)`，audit 执行失败/输出非 JSON 时 Python 解析异常→ `{}` → `HIGH=0` → 退出 0。依赖漏洞闸门在网络/registry 异常时静默放行。
- **供应链仍缺项**：`apps/api/Dockerfile`、`apps/web/Dockerfile` 基础镜像 `node:20-alpine` 未钉 digest；`apps/ingestion-worker/Dockerfile` 的 `python:3.12-slim` 未钉 digest；pip 依赖虽钉版本但无 `--require-hashes`；GitHub Actions `actions/checkout@v4`、`actions/setup-node@v4` 未钉 SHA；无 dependabot/renovate 配置；pnpm 9.15 不支持 `minimumReleaseAge`（`.npmrc` 已注明）。
- `scripts/backup.sh` 无加密且备份目录位于仓库工作区（已 gitignore，但落盘为明文全量 DB dump + 对象存储 tar，含 `document_ir` 全文与 `query_evidence` 摘录），仅靠文件权限保护。

**建议**：`make ci` 至少纳入 `make test`（或把全部专项 target 串进 `ci`）；GitHub workflow 直接调用与本地一致的 target 集合；`security-check.sh` 改为「audit 无法完成 → 非零退出」；基础镜像/pip hashes/actions 钉死；备份补加密/异地与权限说明。

---

### R11 [低] Wiki 关系图的性能与投影计数口径

**位置**：`apps/api/src/services/wikiService.ts:2239-2352`。

- `getWikiGraphForUser` 每次用户请求都对全租户执行两次无界查询：`rawRows`（`wiki_claim × wiki_claim_source_ref × wiki_page × source_version` 全量 active）、`claimRefRows`（全租户 active claim 的 ref 全量），最后才用 `maxDocs/maxPages`（上限 100）截输出；没有租户维度分页/缓存/限流。大租户下任意登录用户可反复触发昂贵聚合（低成本 DoS 面）。
- `pageAllClaims`（2285）按 **join 后的行数** 计数（`claim × ref`），与 `visibleClaimsByPage`（按 claim 计数）量纲不同：当某页存在多必需引用的 claim 时，即便全部 claim 可见，`vis >= total` 仍为 false，标题会无辜被隐藏（过度隐藏，非泄露；与页面列表口径不一致）。

**建议**：把聚合下推为按租户/页面分页的 SQL（限定候选 page 再展开），或给该端点加限流；用 `COUNT(DISTINCT c.claim_id)` 统一口径并补多引用 claim 的投影用例。

---

## 观察项（设计取舍/运维需知）

- **R12 管理员内容出口豁免**：`GET /documents/:docId/preview` 对 kb-admin 不要求 PDP，且可指定任意 `version_id`（含已撤版/未发布）预览解析块（`routes/documents.ts:544-649`），也无审计。注释已声明是「治理需要」，且 kb-admin 本可通过改 ACL 自授权（那会被审计），所以更准确的说法是「管理员预览有一条免审计捷径」，与 README「检索/证据等原文出口无豁免」的叙述不一致。建议在 ADR-0009/0007 明确列为接受项，或补一条审计。
- **R13 到期清除吞吐**：`runner.ts:69-90` 每小时只投递一个 `purge_due` job，`app.ts:250-275` 单轮上限 50 篇，超出的到期条目顺延到下一小时（且当小时键已存在不会补跑）。大租户批量到期时清除 SLA 会被拉长；建议单 job 内分页循环或按积压动态投递，并给「到期未清」加指标/告警。
- **K3 前次已列**的「测试不全入门禁」部分改善（`test-unit` 进 `ci`），其余未变。

## 前次审查（2026-12-15）项现状核实

| 项 | 现状 | 证据 |
|---|---|---|
| N1 评测中心审计 | 已修（事务内/硬模式） | `evalAdminService.ts:541,296,368,412`；`evalAdmin.test.ts` |
| N2 Keycloak 暴力破解 / N3 /readyz 脱敏 / N4 API 监听 | 已修 | realm 模板 `bruteForceSettings`；`checks.ts`；`server.ts` + compose `API_HOST` |
| N5 Cookie 只签不加密 | 未变 | `web/src/lib/session.ts:1-4` |
| N6 wiki ILIKE 转义 | 已修 | `wikiService.ts:1987,2137` |
| N7 迁移幂等（020 等 ADD COLUMN） | **未修**（`020_identity_fence.sql:7` 仍无 `IF NOT EXISTS`） | 同文件核对 |
| N8 eval 子进程孤儿窗口 | 未变 | `evalAdminService.ts` 注释/`EVAL_RUN_STALE_MS` |
| K3 vitest 进 ci | **部分**：`test-unit` 10 文件进 `make ci`，其余 30+ 文件/专项仍未进 | `Makefile:247`、`apps/api/package.json:17` |
| K4 供应链 | **部分**：compose 六镜像已钉 digest + `.npmrc` 钉源；基础镜像/pip hash/actions/审计门禁 fail-open 未补 | 见 R10 |
| K5 migrate advisory lock | 已修 | `apps/api/src/scripts/migrate.ts`（727002 session lock） |
| K6 租户下线入口 | 已修（P1-13 平台端点，audited） | `governance.ts:943-997`（但读端漏 enum，见 R7） |
| K9 OS 安全插件禁用 | 未变（`DISABLE_SECURITY_PLUGIN: "true"`） | `docker-compose.yml` |

## 对抗中未能突破的面（复核确认）

- 所有新路由（wiki graph/review、notifications、platform tenants、telemetry、agent stream、query stream）均挂了 `authenticate`（+ 对应 `requireAdmin`/`requirePlatform`），全量 SQL 参数化无拼接注入；`ORDER BY`/状态枚举白名单化。
- 安全缓存键包含 tenant/principal/角色组指纹/authz_generation/索引代际/模型/管线版本，ACL/空间/治理变更后代际提升 + in-memory 失效，未见旧权限面重放通道。
- `/query` 与 `/query/stream`、`/agent/query` 与 `/agent/query/stream` 共用同一 `runQuery`/`runAgentQuery` 校验路径，SSE 中间事件仅阶段枚举，不泄露内容。
- 上传竞态（H1）修复保持：租户行锁串行化 + `RETURNING` 判定创建 + 事务内 PDP 终审；BFF 会话 httpOnly + HMAC + timingSafeEqual + 登出吊销 refresh token；身份栅栏栅栏值取签发方可比时钟并配 revoked journal 回放。
- 通知 audience 过滤（`role:kb-admin` / 定向本人）服务端裁决，同租户内无越读；`notification_read` 幂等（ON CONFLICT）。

## 建议处置顺序

1. **R1**（敏感标题泄露，改动小、收益高）：先修 graph 的 `entity_name` 投影并复用统一可见性门；补「部分可见」断言。
2. **R2 / R3**（数据删除完整性与资源边界）：清除删全量版本对象、失败不静默置 purged；上传对象写入前移或失败补偿。
3. **R5**（出网白名单 IPv6 绕过，TS/Python 双侧）+ **R6**（看板不可用）。
4. **R4**（业务 API 证据链路定稿：写入证据仓或移除伪 evidence）。
5. **R7**（读端 enum 漂移 + 质量复核审计 + 硬模式统一）、**R8**、**R9**、**R10**。

---

## 修复记录（2026-12-18，R1–R10 已全部处置）

审查后按上列顺序逐项修复，全部提交在 `feat/productization-m1`（`82d8faf → 455f3fa`，8 个提交）。
门禁：`make ci` ×3 全绿；`make test` 全绿（apps/api 36 文件 + policy/retrieval/agent-harness/telemetry 全包）。

| 编号 | 处置 | 提交 | 要点 |
|---|---|---|---|
| R1 | **已修** | `d1c0f1f`* | `getWikiGraphForUser` 文档可见性改 PDP+manifest 双门（与 `gateWikiClaims`/`listPagesForUser` 同口径）；`entity_name` 与 `title` 同门投影（部分可见 → 双 null）；claim 计数按 claim 去重（顺带修 R11 计数口径）；前端删 `title ?? entity_name` 回退；wiki-graph 补部分可见/全可见双回归用例 |
| R2 | **已修** | `82d8faf` | `purgeDocument` 从 `source_version` 现取全部 `storage_key` 逐个删除（多版本旧对象不再成无账本孤儿）；对象删除失败 fail-closed 抛 409 并回滚，登记保持 `deleted` 供调度重试（S3 DELETE 幂等）；`objects_deleted` 语义改为实际删除成功数；补多版本与失败重试用例 |
| R3 | **已修** | `078fafe` | 新增 `precheckUpload` 事务（只读）把租户可用性、配额水位（bytes/files）、既有文档 PDP 终审前移到 `putImmutable` 之前；主事务失败路径补偿删已写对象；配额测试补水位不变回归（被拒 N 次不涨） |
| R4 | **已修（定位收口）** | `8a3891d` | 按报告备选 B：`query_business_api` 定位为线索工具（与 `search_wiki` 同类），移除伪 `evidence` 字段（`ev:api:*` 从不进 `evidenceStore`，`verifyClaims` 必然丢弃引用它的 claim——留着只会误导模型）；工具描述明示 claim 必须引用 `search_raw` 的 evidence_id；补成功路径回归（本地端点 + 断言无伪证据产出） |
| R5 | **已修** | `33cee33` | `egress.ts` 新增 `ipv6Verdict`：含冒号主机单独裁决——仅 `::1` 回环与 `::ffff:私有IPv4` 映射（点分十进制与十六进制两种书写）默认放行，其余 IPv6 一律 fail-closed 只能显式授权；Python `vision.py` 同口径；补 IPv6 正反例测试（双侧实测通过） |
| R6 | **已修** | `8a3891d` | 看板页面补令牌输入条（`sessionStorage`，仅存会话不落盘），轮询带 Bearer，401 时提示重贴令牌；测试断言页面脚本含凭据头与 authbar |
| R7 | **已修** | `c25f8c9` | ① 审计读端 enum 补 `platform.tenant_status` 与 `quality.review.decided`（「能写入却筛不出来」同类第三次勘误）；② 质量复核裁决补 `writeSecurityAuditInTx` 同事务审计（审计失败裁决一并回滚）；③ Wiki 审核/平台租户启停/索引重建软模式升硬模式（`writeSecurityAuditHard`，失败抛 5xx 不吞错）；Wiki 审核审计移入事务内；补三个回归用例 |
| R8 | **已修** | `2c9ce33` | `RunQueryOptions` 增加 `signal`，阶段边界（retrieving/重排前/生成前/校验前）`checkAborted`；**断连事件源纠偏**：`req.raw` 的 close 在请求体消费完即触发（Fastify 解析完 body 才进 handler，注册时事件已错过——原监听器一次都不会响），改挂 `reply.raw`（res）的 close，Agent 流同修复；`QueryAbortedError` 静默收尾；新增 `query-stream-abort` 回归（真实 TCP 连接首帧后 destroy，慢生成器 1.5s 保证断连落在 generating 阶段内，断言 query_run 不新增） |
| R9 | **已修** | `c25f8c9` | 空串 400（此前 falsy 绕过校验直达 TIMESTAMPTZ 报 500）；`null` 显式清空（此前 `COALESCE` 吞掉，清空永不生效）；缺省不动列（`CASE WHEN` 守卫）；`domain`/`authority_level` 的 null 清空同步生效；补三态回归用例 |
| R10 | **部分已修** | `8b61baf` | `security-check.sh` 依赖审计 fail-closed（exit>1 视为命令失败拒放行，0/1 正常解析）；GitHub workflow 与本地门禁对齐（补 `eval-ci`/`eval-security`/`test-unit` 三件套 + Step 3/4/8/9/10 与 P0-3 测试批 + `security-check` 步骤）；Actions 钉 commit SHA；基础镜像钉 digest（`node:20-alpine@sha256:d63c387…`/`python:3.12-slim@sha256:4a68d316…`）。**遗留**：pip `--hash` 锁定与 dependabot 未做（哈希锁定需重新生成全量 requirements lock，属独立变更） |
| R11 | **已修（随 R1）** | `d1c0f1f`* | claim 计数按 claim 去重（`claim×ref` join 行数不再误当 claim 数）；租户级无上界聚合保持现状（maxDocs/maxPages 截断已有，全租户聚合在单租户部署形态下成本可控——如需彻底收口属独立优化） |
| R12/R13 | 维持设计取舍 | — | 见观察项 |

\* R1 的提交哈希以 `git log --oneline -- apps/api/src/services/wikiService.ts` 为准（本报告成文时未逐一记录，证据以提交信息与测试为准）。

**修复后复测**：`make ci`（eval-ci + eval-security + test-unit + lint + typecheck）连跑 3 次全绿；`make test` 全量（含新增 wiki-graph 部分可见回归、purge 多版本/失败重试、upload 水位回归、agent 证据回归、query-stream-abort 断连回归、质量复核审计回归、治理三态回归）全绿。**依赖审计现状**：`pnpm audit --prod` 报 9 high（fastify ×5 / postcss ×2 / find-my-way / zod），属上游升级决策（fastify 5.12.2+、zod 4.6.6+），修复途径是依赖升级批次，不在本安全修复范围内——security-check.sh 现在会如实拦截（fail-closed），升级前 `make security-check` 保持非零退出是预期行为。
