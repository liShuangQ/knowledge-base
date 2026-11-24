# ADR-0006：身份事实源与管理通道（Keycloak 直管）

- **状态**：已接受（人工裁定，2026-11-24，会话中确认；路线图 D1）
- **决策依据**：路线图 G2/G3（用户管理、组管理与授权界面缺失）与 D1「建议默认：Keycloak 直管」；
  ADR-0001「身份：本地 Keycloak（生产替换企业 OIDC）」
- **影响范围**：Keycloak realm 配置与部署形态、API 认证插件与授权代际、新增身份管理 API 与管理台页面

## 背景

代码事实（2026-11-24 核对）：

- 服务端主体上下文**只**由已验证 JWT 的声明构造：`sub`、`kb_tenant`、`kb_roles`、`groups`。
  PG 中没有用户表/组表，只有 `principal_authz_state`（最近一次认证观察到的组关系 + 授权代际）。
- 组只存在于 Keycloak；ACL 规则以 `group:<路径>` 字符串引用组。API 中没有任何 Keycloak 管理接口调用。
- Keycloak 以 `start-dev --import-realm` 运行且无数据卷，容器重建即重导——在 Keycloak 控制台做的
  任何改动都会丢。
- 组是 realm 级全局的：fixture 里 `/finance` 同时含 tenant:a 与 tenant:b 的用户，组没有租户归属。

对 Keycloak 26.0.7 的实测结论（一次性容器 + 本地 realm，2026-11-24；测后已清理）：

| # | 结论 | 影响 |
|---|---|---|
| 1 | 仅 `realm-management/manage-users` 一个角色的服务账号即可完成：列/建/改/删用户、重置密码、踢会话、列/建/改/删组、组成员增删 | 管理通道可以做到最小权限，不需要 `manage-realm` |
| 2 | realm 导入文件可以直接声明该服务账号及其角色映射；但客户端必须 `fullScopeAllowed=true` 且默认含 `roles` scope，否则角色不进 token，调用返回 403 | 服务账号写进 realm 模板，不需要引导脚本和管理员凭据 |
| 3 | 加数据卷后 `--import-realm` 只在 realm 不存在时导入（日志 `Realm already exists. Import skipped`） | realm 可持久化；但模板变更不会自动生效 |
| 4 | `kb_tenant` 等自定义属性未在用户配置中声明时，管理接口建用户会**静默丢弃**这些属性，签出的 token 没有 `kb_tenant` | 这是「用户只能靠导入文件」的根因；必须在 realm 里声明为托管属性 |
| 5 | 用户的姓、名、邮箱三者齐全才能走密码登录，缺任一项报 `Account is not fully set up` | 建用户接口必须把这三项设为必填 |
| 6 | 建用户的请求体里带 `groups` 不生效，组成员必须单独调接口 | 建用户与入组分两步 |
| 7 | 组成员变更后，旧 access token 仍带旧组直到过期（≤900s）；refresh 后才带新组；踢会话后 refresh 失效；用户被禁用后登录与 refresh 均被拒 | 组变更的即时生效需要服务端自己补一道栅栏 |

## 决策

### 1. 事实源

**Keycloak 是用户与组的唯一事实源。** 不新建 PG 用户表/组表。PG 侧只保留 `principal_authz_state`，
它是认证链路的派生数据（组关系快照、授权代际、身份变更栅栏），不是事实源，也不允许被当作授权依据——
授权依据始终是已验证 token 的声明加 `source_acl` 规则。

理由：ADR-0001 的演进路径是「生产替换企业 IdP」。如果自建 PG 用户表，接入企业 IdP 联邦（SSO/SCIM）后
这套表即闲置，且要长期承担与 Keycloak 的双写漂移。

### 2. 管理通道

API 内置 Keycloak 管理接口客户端（`apps/api/src/lib/keycloakAdmin.ts`），使用专用机密客户端
`kb-identity-mgmt` 的服务账号（`client_credentials`），权限只有 `manage-users`。

- 所有身份管理端点都要求 `kb-admin`，租户一律取自调用方主体，**请求里没有 tenant 参数**。
- 服务账号密钥不进仓库：realm 模板里是占位符，由一次性渲染容器用 `KEYCLOAK_IDENTITY_CLIENT_SECRET`
  渲染后再导入；`.env` 缺该值时 compose fail closed（`make env` 自动生成）。
- 管理通道不可用时身份管理端点整体 fail closed（503），不影响既有读写链路。

### 3. 租户归属

- **用户归属** = 用户属性 `kb_tenant`（单值）。
- **组归属** = 组属性 `kb_tenant`（单值）。没有该属性的组视为「无主历史组」：控制台不展示、不可管理，
  避免接管不是本系统创建的组。
- 归属属性、`kb_roles`、`kb_clearance` 在 realm 用户配置中声明为**托管属性**，仅管理侧可读写，
  并带格式校验（与 `buildPrincipalFromClaims` 的租户格式校验一致）。
- 管理端对每个对象都做服务端复核：从 Keycloak 取回后，必须确认其 `kb_tenant` 等于调用方租户才允许
  读取或变更。不能只依赖搜索条件。

**v1 的已知限制**：组是扁平的，Keycloak 顶层组名在 realm 内全局唯一，所以多个租户共用一个 realm 时
组名全局唯一（重名返回 409，不透露归属）。租户内独立的组名空间需要改成层级组，会改变既有 ACL 主体 ID
与评测语料，留到多租户 SaaS 形态确认后另立 ADR。

### 4. 身份变更的生效时机

经控制台发起的**组成员变更、禁用、重置密码**即时生效，由三件事共同保证：

1. **身份变更栅栏**：`principal_authz_state.token_not_before` 记录变更时刻；认证插件拒绝签发时间早于
   该时刻的 token（容差 5s，与 token 校验的时钟容差一致）。用户必须重新登录，拿到带新组关系的新 token。
2. **会话注销**：调用 Keycloak 使该用户全部会话失效，refresh token 作废，窗口不会被续期。
3. **授权代际提升**：沿用现有 `bumpAuthzGeneration`，使该主体的查询缓存立即失效。

写入顺序是先落栅栏再改 Keycloak：Keycloak 变更失败则回滚栅栏并报错；会话注销或代际提升失败只记日志
（栅栏已保证旧 token 不可用）。

禁用用户不需要额外的 PG 标记：栅栏挡住旧 token，Keycloak 自身拒绝其登录与刷新（实测结论 7）。
用户重新启用后正常登录即可。

**不在控制台内发生的变更**（有人直接在 Keycloak 改组或禁用）没有栅栏，沿用 token 生命周期窗口
（≤900s），口径见 `docs/runbooks/security-incident.md` §6「撤销生效窗口口径」。

### 5. 审计

每个管理动作写 `security_audit_log`（追加-only）：`user.created` / `user.updated` /
`user.disabled` / `user.enabled` / `user.password_reset` / `group.created` / `group.deleted`。
只记主体 ID、动作、对象 ID 与原因码；密码、姓名、邮箱一律不进审计与日志。

### 6. realm 持久化

Keycloak 增加命名卷 `keycloak_data`。首次启动导入模板，之后不再重导。模板变更需要显式执行
`make keycloak-reset`（删卷重导，会丢失控制台内做的全部身份变更），写入本地开发 runbook。

### 7. 本期不做

- MFA / 密码策略界面（在 Keycloak 配置层解决）；
- 授予或收回 `kb-admin` 角色的界面（角色仍由 realm 模板或 Keycloak 管理）；
- 用户硬删除（只做禁用；硬删除要处理文档归属与 ACL 引用，另立）；
- 临时密码首登改密（依赖授权码 + PKCE 迁移后由 Keycloak 登录页承接）；
- 邮件通道（重置密码由管理员线下转交）；
- SCIM / 企业 IdP 联邦（路线图 P2）。

## 后果

- **正**：单一事实源，无双写漂移；管理通道最小权限；身份变更即时生效且可审计；
  realm 可持久化，控制台做的改动不再丢失。
- **代价**：API 多一条对 Keycloak 管理接口的运行时依赖（仅身份管理端点使用）；
  realm 模板从「每次重导」变为「首启导入」，开发时需要知道 reset 命令。
- **风险与缓解**：
  - 控制台外变更不受栅栏约束 → 文档明确窗口口径；需要即时生效时统一走控制台。
  - 多租户共用 realm 时组名冲突 → v1 以 409 显式拒绝，不做静默改名。
  - 禁用/改组会使用户被登出 → 属预期行为，界面提示「该用户需重新登录」。

## 验收口径

- 全流程演练「建组 → 拉人 → 授权 → 验证可见面变化 → 撤权 → 验证传播」；
- 管理面跨租户负例：tenant:a 的管理员不能列出、读取或变更 tenant:b 的用户与组；
- 栅栏单测：变更前的 token 被拒，变更后重新登录的 token 通过；
- 既有 `acl-matrix`、`security`、`revocation` 回归不受影响。
