# Runbook：本地开发

> 适用：Step 1 起的本地开发环境。CI 使用同一套 Makefile 目标（见 `.github/workflows/ci.yml`）。
> Step 2 起栈内包含 Keycloak（本地测试 IdP）。

## 前置条件

| 依赖 | 版本要求 | 说明 |
|---|---|---|
| Docker | 任何近期版本，需给 OpenSearch 分配 ≥2GB 内存 | Docker Desktop 默认资源通常足够 |
| Node.js | ≥ 20（本机验证过 26.x） | `node -v` |
| pnpm | 9.15.0（由 `packageManager` 字段锁定） | `corepack enable` 自动提供 |
| Python | ≥ 3.9（仅 `scripts/next_step.py` 等工具脚本） | Step 4 起解析 Worker 另有要求 |

## 快速开始

```bash
cp .env.example .env      # 首次：生成本地环境变量（端口/密码均为本地默认值）
pnpm install              # 安装依赖（锁定版本）
make up                   # 构建并启动 PostgreSQL / OpenSearch / RustFS / Keycloak / API
make health               # 等待并验证五个服务 + 中文分析器（首次拉镜像较慢）
make migrate              # 建首批表；重复执行输出「无待执行迁移」
make test                 # 单测 + 集成测试（需要先 make up）
make test-security        # Step 2：认证与主体边界（401 / 伪造头 / 角色边界）
make test-acl-matrix      # Step 2：ACL 策略矩阵（跨租户 / deny 优先 / fail closed）
make lint                 # ESLint + Prettier 检查
make typecheck            # TypeScript 类型检查
make down                 # 停止（保留数据卷）
```

## 端口与入口

| 服务 | 地址 | 说明 |
|---|---|---|
| API | http://localhost:8080 | `/healthz` 存活；`/readyz` 依赖就绪；`/openapi.json` 契约 |
| PostgreSQL | localhost:55432 | 库 `knowledge_base`，用户 `kb` |
| OpenSearch | http://localhost:19200 | 单节点，安全插件已关（仅本地）；含 `smartcn` 中文分析器 |
| RustFS | http://localhost:9000（S3 API）/ http://localhost:9001（控制台，`kb-rustfs` / `kb-local-dev-rustfs`） | 对象存储（S3 兼容，ADR-0002） |
| Keycloak | http://localhost:8081（管理台 `/admin`，`admin` / `kb-local-dev-keycloak`） | 测试 realm `kb-local`；首次启动时导入 realm 模板渲染出的文件，之后数据保存在命名卷 `kb_keycloak_data` |

端口冲突时改 `.env` 中对应 `*_PORT` 后 `make down && make up`。

## 常用操作

```bash
make ps                   # 容器状态（healthcheck 状态）
make logs                 # 跟随全部日志
make keycloak-reset       # 危险：删 Keycloak 数据卷并按模板重导 realm（见「realm 持久化与重置」）
docker compose --env-file .env -f infra/compose/docker-compose.yml down -v   # 危险：清空全部数据卷（含 Keycloak 身份卷）
pnpm --filter @kb/api run dev   # 本地热重载跑 API（调试用，勿与容器 API 同端口共存）
```

## 数据库迁移

- 迁移文件位于 `infra/migrations/NNN_*.sql`，**只新增、不修改**：已应用文件被改动时执行会被拒绝（校验和保护）。
- 每个文件在独立事务中应用；`schema_migrations` 表记录文件名与 sha256。
- 回滚策略（Step 1 基线）：编写新的前向迁移修正，不修改历史文件。

## 身份与权限（Step 2 起）

本地 Keycloak realm `kb-local` 内置以下测试身份（来自 realm 模板，首次启动时导入）：

| 用户 | 密码 | 租户 | 组 | 角色 | 用途 |
|---|---|---|---|---|---|
| `admin` | `admin-local-dev` | tenant:a | — | `kb-admin` | 管理 API（租户/资源/ACL/代际） |
| `admin-b` | `adminb-local-dev` | tenant:b | — | `kb-admin` | 管理面跨租户负例对照 |
| `alice` | `alice-local-dev` | tenant:a | finance | — | 可见 finance 资源 |
| `bob` | `bob-local-dev` | tenant:a | hr | — | 不可见 finance 资源 |
| `carol` | `carol-local-dev` | tenant:a | finance + hr | — | 多组与 deny 优先验证 |
| `erin` | `erin-local-dev` | tenant:b | finance | — | 跨租户对照 |

### realm 持久化与重置（ADR-0006）

- realm 数据落在命名卷 `kb_keycloak_data`。`--import-realm` **只在 realm 不存在时导入**：
  带卷重启的日志是 `Realm 'kb-local' already exists. Import skipped`，属正常。
- 模板是 `infra/keycloak/realm-kb-local.json.tpl`，由一次性容器 `keycloak-realm-render`
  在 Keycloak 启动前渲染。身份管理服务账号 `kb-identity-mgmt` 的密钥不入库：模板里是占位符，
  渲染时用 `.env` 的 `KEYCLOAK_IDENTITY_CLIENT_SECRET` 填入（`make env` 自动生成，须为小写十六进制）。
- **改了模板或该密钥后必须显式重导**：`make keycloak-reset`。它会删除数据卷，卷内的身份变更
  （管理台或控制台新建的用户/组、改过的组成员）全部丢失；任一步失败会立即报错中止，不会静默跳过。
- 在管理台/控制台做的身份变更不在业务备份范围内（见 `backup-restore.md` §4）。

获取 token（密码模式，公共客户端 `kb-test`，token 受众为 `kb-api`）：

```bash
curl -s http://localhost:8081/realms/kb-local/protocol/openid-connect/token \
  -d grant_type=password -d client_id=kb-test -d username=alice -d password=alice-local-dev \
  | jq -r .access_token
```

授权模型：服务端从已验证 JWT 构造 `PrincipalContext`（租户/主体/组/角色/授权代际），
前端传入的 `user_id` / `tenant_id` / `group_ids` 头一律无效；ACL 决策由 `@kb/policy`
的 PDP 纯函数执行（deny 优先、未知资源 fail closed），不依赖模型或前端。

组成员在 Keycloak 中变化后，需调用 `POST /admin/authz/bump`（`group_id` 或
`principal_ids`）提升 `authz_generation`，使基于代际的缓存失效。

## 故障排查

| 症状 | 处理 |
|---|---|
| `make health` 一直 UNHEALTHY | `make ps` 看哪个容器不健康；`make logs` 查原因 |
| OpenSearch 起不来 / OOM | Docker Desktop 内存调大（≥4GB）；`OPENSEARCH_JAVA_OPTS` 已限 512m |
| 端口占用 | 改 `.env` 端口后重启；`lsof -nP -iTCP:<端口> -sTCP:LISTEN` 定位占用者 |
| smartcn 不可用 | compose 启动命令会自动安装 `analysis-smartcn`；查看 opensearch 容器日志确认安装成功 |
| rustfs 起不来（permission denied） | compose 内 `rustfs-perm` 服务负责把命名卷 chown 给 10001；若失败手动执行 `docker compose --env-file .env -f infra/compose/docker-compose.yml up rustfs-perm` |
| Keycloak realm 未导入 / 404 | 先看渲染容器是否成功：`docker compose ... ps -a` 中 `keycloak-realm-render` 应为 `Exited (0)`，`logs keycloak-realm-render` 应有一行 `realm template rendered`；再看 `logs keycloak` 的导入日志 |
| 改了 realm 模板但不生效 | 数据卷里已有 realm 时启动日志是 `Import skipped`，不会重导；执行 `make keycloak-reset`（会丢失卷内身份变更） |
| API 容器反复重启 | `docker compose --env-file .env -f infra/compose/docker-compose.yml logs api`；多为依赖未就绪，等待后重试 |
| 迁移报「文件已被修改」 | 不要改历史迁移；写新迁移。确需重置本地库：`down -v` 后重来 |

## 安全注意

- `.env` 已被 `.gitignore`，任何真实密钥不得提交。
- OpenSearch 本地关闭了安全插件（`DISABLE_SECURITY_PLUGIN=true`）——**仅限本地开发**，生产部署必须启用 TLS 与认证。
- 日志默认脱敏（authorization/cookie 头），不要在代码中打印原文内容。
