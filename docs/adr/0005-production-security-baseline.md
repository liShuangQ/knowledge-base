# ADR-0005：生产化安全基线（草案）

- **状态**：待人工签收（2026-11-23 由 H2 安全加固批次提出；签收前各条目不作为执行依据）
- **决策依据**：2026-11-21/22 对抗性安全审查（无 P0；P1×4 已在 H1 修复并实测验证；本 ADR 收敛 H1/H2 遗留的「本地开发默认值 vs 生产要求」差距）
- **影响范围**：infra/compose、Keycloak realm、Web 登录链路、OpenSearch 部署形态、密钥管理

## 背景

MVP 阶段（Step 0-13）按「本地可运行」交付：compose 关闭了 OpenSearch security
plugin、全部数据面端口绑定 0.0.0.0、凭据有仓库内默认值、Web 登录走 ROPC
（密码模式 + `kb-test` 测试公共客户端）。这些默认值在本地开发语境成立，但
**仓库默认值 ≠ 生产配置**——H1 已修掉其中可直接利用的部分（端口回环、
`WEB_SESSION_SECRET`/`TELEMETRY_METRICS_TOKEN` fail closed、管理面租户收口、
上传竞态），其余需要一条明确的生产基线来翻转。

## 决策（生产部署必须满足）

### 1. 网络面

| 项 | 本地默认（现状） | 生产要求 |
|---|---|---|
| 宿主端口发布 | 8 服务全部 `127.0.0.1:`（H1 已改） | 数据面（PG/OpenSearch/RustFS/ClamAV）**不发布**宿主端口；API/Web 经 TLS 反向代理暴露 |
| OpenSearch | `DISABLE_SECURITY_PLUGIN: "true"`，共享索引靠查询期 ACL filter | 启用 security plugin + TLS + 内部服务账号；索引层不再匿名可达 |
| API 明文 | HTTP :8080 | 仅经 TLS 网关（Keycloak `sslRequired` 同步收紧为 all） |

### 2. 凭据与密钥

- 全部 `${VAR}` 无默认值（`:?` fail closed），由部署方注入；仓库不再携带任何
  可用默认凭据（H1 后仅剩 PG/RustFS/Keycloak 本地默认，属本地开发专用）；
- `.env` 永不入库（现状已是）；生产 secret 走部署平台的 secret 机制。

### 3. 认证链路（ROPC → 授权码 + PKCE 迁移计划）

现状：Web 登录表单 → BFF 以 `grant_type=password`（ROPC，Resource Owner
Password Credentials，密码模式）向 Keycloak `kb-test` 公共客户端换 token。
该模式**结构性绕过** MFA/SSO/联邦登录，且 OAuth 2.1 已废弃该 grant。

迁移计划（独立批次实施，不在本 ADR 内完成）：

1. realm 注册 `kb-web` 公共客户端：`standardFlowEnabled=true`、
   `directAccessGrantsEnabled=false`、PKCE S256 强制（`pkceCodeChallengeMethod`）；
2. Web 登录改 302 到 Keycloak 授权端点（`/auth?...&code_challenge`），新增
   callback 路由以 code+verifier 换 token；会话 Cookie 机制不变（BFF 持 token）；
3. 登出走 `end_session_endpoint`；`kb-test` 客户端仅保留给自动化测试，
   生产 realm 模板移除；
4. e2e 同步改真实跳转登录。

### 4. 可观测出口

- `/metrics`：H2 已改 fail closed（无 token 401）；生产由 Prometheus 配
  `TELEMETRY_METRICS_TOKEN` 抓取，token 走 secret 注入；
- `ENABLE_OPENAPI`：本地默认 1，**生产默认 0**（路由拓扑不对外暴露）；
  compose 生产 override 中显式置 0。

### 5. 撤销时效

- `accessTokenLifespan=900s` 保留；生产可按风险偏好降到 ≤300s；
- 关键资源（高密级文档）访问走 token introspection（API 每请求向 Keycloak
  校验 token 活性）——在 PDP 之外增加「token 已被 revoke」这条即时失效路径；
  实现代价：每请求多一次内网校验（可缓存至 token 剩余寿命的 1/10）。

### 6. 执行载体

生产 compose 以 override 文件（`docker-compose.prod.yml`）落地以上差异，
不回改本地开发默认；两者共用基础 compose。此文件在本 ADR 签收后创建。

## 已完成（本 ADR 的前置，H1/H2 批次）

- H1：端口回环绑定、`WEB_SESSION_SECRET` fail closed、管理面租户收口
  （assertOwnTenant）、上传竞态（事务内 PDP 终审 + 条件授权）；
- H2：`/metrics` fail closed、harness 工具授权声明强制化、worker 解析
  资源限额、出网白名单（EGRESS_ALLOWED_HOSTS）与 provider 错误脱敏、
  普通用户列表分页、撤销窗口口径（`docs/runbooks/security-incident.md` §6）。

## 后果

- 正面：生产部署有了可勾选的安全基线；本地开发体验不变；
- 代价：ROPC→PKCE 迁移是一次真实的登录链路改造（realm + Web + e2e）；
- 风险：introspection 路径增加 Keycloak 依赖（其不可用时关键资源访问降级
  策略需在实施时明确——倾向 fail closed）。

## 待人工裁决项

1. 是否接受 3（PKCE 迁移）作为产品化路线图的必选里程碑；
2. 5 中 introspection 的适用范围（全部请求 vs 仅高密级域）；
3. 生产 override 的部署目标形态（单机 compose vs K8s，超出本 ADR 时另立）。
