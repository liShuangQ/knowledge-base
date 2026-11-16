# Runbook：本地开发

> 适用：Step 1 起的本地开发环境。CI 使用同一套 Makefile 目标（见 `.github/workflows/ci.yml`）。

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
make up                   # 构建并启动 PostgreSQL / OpenSearch / RustFS / API
make health               # 等待并验证四个服务 + 中文分析器（首次拉镜像较慢）
make migrate              # 建首批表；重复执行输出「无待执行迁移」
make test                 # 单测 + 集成测试（需要先 make up）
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

端口冲突时改 `.env` 中对应 `*_PORT` 后 `make down && make up`。

## 常用操作

```bash
make ps                   # 容器状态（healthcheck 状态）
make logs                 # 跟随全部日志
docker compose --env-file .env -f infra/compose/docker-compose.yml down -v   # 危险：清空全部数据卷
pnpm --filter @kb/api run dev   # 本地热重载跑 API（调试用，勿与容器 API 同端口共存）
```

## 数据库迁移

- 迁移文件位于 `infra/migrations/NNN_*.sql`，**只新增、不修改**：已应用文件被改动时执行会被拒绝（校验和保护）。
- 每个文件在独立事务中应用；`schema_migrations` 表记录文件名与 sha256。
- 回滚策略（Step 1 基线）：编写新的前向迁移修正，不修改历史文件。

## 故障排查

| 症状 | 处理 |
|---|---|
| `make health` 一直 UNHEALTHY | `make ps` 看哪个容器不健康；`make logs` 查原因 |
| OpenSearch 起不来 / OOM | Docker Desktop 内存调大（≥4GB）；`OPENSEARCH_JAVA_OPTS` 已限 512m |
| 端口占用 | 改 `.env` 端口后重启；`lsof -nP -iTCP:<端口> -sTCP:LISTEN` 定位占用者 |
| smartcn 不可用 | compose 启动命令会自动安装 `analysis-smartcn`；查看 opensearch 容器日志确认安装成功 |
| rustfs 起不来（permission denied） | compose 内 `rustfs-perm` 服务负责把命名卷 chown 给 10001；若失败手动执行 `docker compose --env-file .env -f infra/compose/docker-compose.yml up rustfs-perm` |
| API 容器反复重启 | `docker compose --env-file .env -f infra/compose/docker-compose.yml logs api`；多为依赖未就绪，等待后重试 |
| 迁移报「文件已被修改」 | 不要改历史迁移；写新迁移。确需重置本地库：`down -v` 后重来 |

## 安全注意

- `.env` 已被 `.gitignore`，任何真实密钥不得提交。
- OpenSearch 本地关闭了安全插件（`DISABLE_SECURITY_PLUGIN=true`）——**仅限本地开发**，生产部署必须启用 TLS 与认证。
- 日志默认脱敏（authorization/cookie 头），不要在代码中打印原文内容。
