# 对抗性审查报告（2026-12-15）

> 审查对象：`feat/productization-m1` @ `e8d0532`（领先 main 50+ 提交）。
> 方法：攻击者视角系统扫描——安全、数据完整性、并发、测试盲区、运维基线。
> 已知风险清单（记忆/ADR）之外的新发现单独标注。证据均为真实代码位置。

## 总评

核心安全骨架扎实：SQL 全参数化、三道门完整、BFF 会话设计正确、
purge/restore 事务模式统一、审计硬模式落地。发现的问题集中在
**审计覆盖的完整性**与**边缘信息面**，无一处可直接利用的越权。

## 新发现（已知风险清单之外）

### N1 [中] 评测中心零安全审计 **——已修复（450d4b1）**

`evalAdminService.ts` / `adminEval.ts` 全文无 `writeSecurityAudit` 调用。
对比：ACL 变更、身份变更、恢复/清除、Wiki 审核均有审计（含硬模式）。
评测用例集的增删改直接改变 CI 门禁的判定输入（`eval-ci` 依赖用例集），
属于应审计的治理动作。攻击路径：无痕篡改评测用例 → 门禁形同虚设。
**位置**：`apps/api/src/services/evalAdminService.ts`（全文 610 行无审计）。
**修复（450d4b1）**：create/update/delete 硬模式、startRun 事务内审计；
新增 4 个动作枚举（eval.caseset.created/updated/deleted、eval.run.started）；
读取端四维筛选 enum 同步列全（批次3 勘误教训：写入端加了读取端漏列 =
筛不出来）；reason 只记名称/条数/sha 指纹/provider 模式，用例内容不进
审计；测试补审计闭环断言（含按 resource_id 精确定位——不带 resource_id
定位会踩「前面的用例写过同动作审计行」的坑）。

### N2 [中] Keycloak realm 未开暴力破解检测 **——已修复（2026-12-16）**

`infra/keycloak/realm-kb-local.json.tpl`（378 行）无 `bruteForceSettings`
配置，Keycloak 默认关闭。登录端点可无限尝试密码，配合默认本地密码
（admin-local-dev）在暴露场景下放大。生产前必须显式配置。
**修复**：模板补全 10 字段（bruteForceProtected/bruteForceStrategy=MULTIPLE/
permanentLockout=false/failureFactor=10/maxFailureWaitSeconds=900 等）——
字段名经本机 Keycloak 26.0.7 Admin API 实测（PUT 204 验证通过，当前运行
实例已同步生效）。测试影响评估：security.test/e2e 各仅 1 次错误密码，
远低于 failureFactor=10，无锁风险。**注意**：模板改动需 `make
keycloak-reset` 重导才对全新部署生效（既有卷内 realm 已通过 Admin API
直接更新）。

### N3 [中] /readyz 未鉴权回显依赖错误细节 **——已修复（2026-12-16）**

`health.ts:108` 把 `err.message` 原样放进响应（`checks.ts:33`）。
`ECONNREFUSED <host:port>` 类错误会向**未认证调用者**暴露内部拓扑
（数据库/OS/Keycloak 的主机与端口）。信息收集的起点。
**修复**：`checks.ts` 的 `timed()` 失败路径改为 `classifyError()` 归类
（timeout/connection/http_error/unknown），`error` 字段回分类码、新增
`detail` 字段承载原文仅进 `req.log.warn`；契约 `DependencyHealth.error`
注释同步语义；测试补「原文含 127.0.0.1:1 不出现在对外字段」断言。
**注意**：此行为变化影响依赖 /readyz 错误文本做告警判定的外部脚本——
需改按分类码判定。

### N4 [中] API 监听 0.0.0.0 无网络层防护 **——已修复（2026-12-16）**

`server.ts:24`。容器内合理（compose 网络互通），但 compose 映射端口已
绑定 127.0.0.1（H1 加固），API 自身仍全网卡监听。本地直跑 + 办公网 =
API 暴露给局域网（无 IP 白名单、无速率限制）。生产部署需反向代理收敛。
**修复**：`server.ts` 绑定地址改为 `API_HOST` 可配、**本地直跑缺省
127.0.0.1**；compose 显式注入 `API_HOST=0.0.0.0`（容器网互通不变）；
`.env.example` 补注释。生产部署仍建议前置反向代理做 TLS/限流。

### N5 [低] 会话 Cookie 只签不加密

`session.ts:1-4` 注释自认设计取舍。refresh_token 以 base64 明文存在于
Cookie 值中（HMAC 防篡改、httpOnly 防 JS）。本地开发可接受；生产建议
AES-GCM 加密（Cookie 泄露 = refresh token 泄露，生命周期长于 access token）。
已声明的设计决策，非漏洞——但生产清单应有此条。

### N6 [低] LIKE 通配符转义口径不一致 **——已修复（2026-12-16）**

`recycleService.ts:79` / `governanceService.ts:117` 转义了 `%`/`_`；
`wikiService.ts:1987, 2136` 的 `ILIKE` 未转义。用户输入 `%` 可匹配任意
串（DoS 放大器 + 意外宽匹配），无注入。低危，但同类搜索三处两种口径。
**修复**：wikiService 两处 `q` 构造补同款转义（`[\\%_]` → `\\` 前缀），
四处 ILIKE 口径全部统一；`recycleService.ts:262` 的 `LIKE` pattern 为
内部构造（content_hash 切片），无用户输入，不动。

### N7 [低] 迁移幂等性缺口不止 020

`ADD COLUMN` 无 `IF NOT EXISTS`：020（已知）+ **010/011/014**（新记录）。
仅在「重放迁移历史」场景有风险（migrations 表随备份恢复则不重放）。

### N8 [低] eval 子进程孤儿窗口

`spawnEvalChild` `stdio: "ignore"` + `unref`：崩溃静默，靠 2h stale
兜底（代码注释已声明取舍）。可接受，但「运行触发成功」与「实际执行」
之间最长 2h 盲区，产品层应展示 stale 语义。

## 已知风险的核实与补充

- **K1 被遗忘权**：确认未实现（`[!]` 口径不变，人工裁定项）。
- **K2 purge Web UI 按钮**：确认未加（API 已落，`recycleService` 可查
  purged 三态；产品决策留给后续）。
- **K3 vitest 不在 ci**：确认。`make ci` = eval-ci + eval-security + lint +
  typecheck；42 个测试文件 221 用例只在 `make test`。
- **K4 供应链**：确认零防护（无 .npmrc/minimumReleaseAge/dependabot）。
- **K5 迁移无 advisory lock**：确认 `migrate.ts` 入口裸跑。
- **K6 租户下线入口**：确认无产品路径。
- **K7 配额口径**：恢复已对称收口（`recycleService.ts:202-242` 检查双配额）。
- **K8 OS 索引堆积**：历史问题，12-14 已清，机制仍在（多轮蓝绿建新代际）。
- **K9 OS 安全插件禁用**（compose 新记录）：`DISABLE_SECURITY_PLUGIN: "true"`
  仅本地可接受，生产部署清单应有「开启 OS TLS+认证」条目。

## 做得对的（对抗中未能突破的面）

- SQL 参数化 100%（动态拼接处全为白名单片段）。
- 三道门完整（前置过滤 + manifest 终审 + 逐篇 PDP），admin 无豁免。
- purge 事务先锁 source_document（e8d0532 死锁修复已验证）。
- restore 对象取不到 fail-closed 409。
- BFF httpOnly + HMAC + timingSafeEqual；登出吊销 refresh token。
- 对象删除全库唯一入口（purgeService），注释与代码一致。
- ZIP 炸弹防护分层（声明校验 + 增量读中断 + 加密条目拒收）。
- 审计硬模式（事务/硬/独立三档）语义清晰。
- Keycloak 密钥不入模板，渲染脚本校验十六进制格式。

## 优先级建议

1. ~~N1 评测审计~~ **已修复（450d4b1）**
2. ~~N2/N3/N4 生产基线包~~ **已修复（2026-12-16）**
3. ~~N6 一行修复~~ **已修复（2026-12-16）**
4. N5（Cookie 加密）/N7（迁移幂等补 IF NOT EXISTS）/N8（eval stale 语义展示）
   记入部署清单与后续批次
5. **部署清单新增**（来自本次修复的注意事项）：
   - realm 模板变更需 `make keycloak-reset` 重导（已运行实例经 Admin API 同步）
   - `/readyz` error 字段语义变为分类码——外部告警脚本需改判据
   - API 绑定地址：本地直跑缺省回环（API_HOST 可覆盖）；生产前置反向代理
