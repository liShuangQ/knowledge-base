# Runbook：本地开发

> 适用：Step 1 起的本地开发环境。CI 使用同一套 Makefile 目标（见 `.github/workflows/ci.yml`）。
> Step 2 起栈内包含 Keycloak（本地测试 IdP）。

## 前置条件

| 依赖 | 版本要求 | 说明 |
|---|---|---|
| Docker | 任何近期版本，需给 OpenSearch 分配 ≥2GB 内存 | Docker Desktop 默认资源通常足够 |
| Node.js | ≥ 26 | `node -v` |
| pnpm | 12.30.1（由 `packageManager` 字段锁定） | 显式安装（Docker/CI 用 `npm install -g pnpm@12.30.1`；Node 26 不再自带 Corepack） |
| Python | Worker 镜像使用 3.12 | 解析 Worker 依赖在镜像内精确锁定 |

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
| `admin` | `admin-local-dev` | tenant:a | — | `kb-admin` + `kb-platform` | 管理 API（租户/资源/ACL/代际）；**平台级操作**（索引重建、全局观测面、租户开通——ADR-0009） |
| `admin-b` | `adminb-local-dev` | tenant:b | — | `kb-admin` | 管理面跨租户负例对照；**无 kb-platform**（平台操作 403 负例） |
| `alice` | `alice-local-dev` | tenant:a | finance | — | 可见 finance 资源 |
| `bob` | `bob-local-dev` | tenant:a | hr | — | 不可见 finance 资源 |
| `carol` | `carol-local-dev` | tenant:a | finance + hr | — | 多组与 deny 优先验证 |
| `erin` | `erin-local-dev` | tenant:b | finance | — | 跨租户对照 |

> **ADR-0009（2026-12-13）**：`admin` 的 `kb_roles` 加入 `kb-platform`。realm 卷里若还是旧模板
> 签发的用户（属性里没有该角色），需 `make keycloak-reset` 重导后生效——本地一键可重建，
> 会丢卷内控制台身份变更（见下节）。

### realm 持久化与重置（ADR-0006）

- realm 数据落在命名卷 `kb_keycloak_data`。`--import-realm` **只在 realm 不存在时导入**：
  带卷重启的日志是 `Realm 'kb-local' already exists. Import skipped`，属正常。
- 模板是 `infra/keycloak/realm-kb-local.json.tpl`，由一次性容器 `keycloak-realm-render`
  在 Keycloak 启动前渲染。身份管理服务账号 `kb-identity-mgmt` 的密钥不入库：模板里是占位符，
  渲染时用 `.env` 的 `KEYCLOAK_IDENTITY_CLIENT_SECRET` 填入（`make env` 自动生成，须为小写十六进制）。
- **改了模板或该密钥后必须显式重导**：`make keycloak-reset`。它会删除数据卷，卷内的身份变更
  （管理台或控制台新建的用户/组、改过的组成员）全部丢失；任一步失败会立即报错中止，不会静默跳过。
- 在管理台/控制台做的身份变更不在业务备份范围内（见 `backup-restore.md` §4）。

### 控制台管人（产品化 P0-1，ADR-0006）

管理员（`admin` / `admin-b`）登录 Web 后，侧边栏「平台」组里有两个入口：

| 页面 | 路径 | 能做什么 |
|---|---|---|
| 身份与权限 | `/admin/identity` | 用户：搜索、新建、编辑资料、禁用/启用、重置密码。用户组：新建、改名、成员管理、删除 |
| 授权矩阵 | `/admin/access` | 文档 × 用户组（可加用户列）的规则一览；单元格即改即存，可勾选多篇批量应用 |

- **初始/重置密码只显示一次**（`Kb-` 开头 25 位），系统不保存，请当场转交。
- 经控制台**改组成员、禁用、重置密码、改组名**会当场生效：相关用户此前签发的登录凭证全部失效，
  会话被注销，需要重新登录。不需要手工 bump 代际，也不需要重启 Keycloak。
- **直接在 Keycloak 管理台里改**则没有这道即时生效的保证：旧 token 仍可用到过期（≤900 秒），
  且需要调用 `POST /admin/authz/bump` 提升代际才能让查询缓存失效。口径见 `security-incident.md` §6。
- 用户归属与可写字段全部由服务端决定：控制台建的用户恒属于当前租户，不能授予 `kb-admin`。
  角色仍由 realm 模板或 Keycloak 管理。
- 身份管理通道不可用时（`KEYCLOAK_IDENTITY_CLIENT_SECRET` 缺失或与 realm 不一致、Keycloak 不可达），
  这两个页面的管理操作返回 503，其它功能不受影响。

Web 登录走授权码 + PKCE（公共客户端 `kb-web`）：浏览器从 `/login` 跳转 Keycloak，
回调 `/api/auth/callback` 换 token 并签发 BFF 会话 Cookie。

自动化测试/API 调试仍可使用公共客户端 `kb-test` 的密码模式直接获取 token（受众为 `kb-api`）：

```bash
curl -s http://localhost:8081/realms/kb-local/protocol/openid-connect/token \
  -d grant_type=password -d client_id=kb-test -d username=alice -d password=alice-local-dev \
  | jq -r .access_token
```

授权模型：服务端从已验证 JWT 构造 `PrincipalContext`（租户/主体/组/角色/授权代际），
前端传入的 `user_id` / `tenant_id` / `group_ids` 头一律无效；ACL 决策由 `@kb/policy`
的 PDP 纯函数执行（deny 优先、未知资源 fail closed），不依赖模型或前端。

组成员在 Keycloak 中变化后，基于代际的缓存必须失效才能反映新权限：经控制台操作会自动完成；
直接改 Keycloak 时需调用 `POST /admin/authz/bump`（`group_id` 或 `principal_ids`）手动提升 `authz_generation`。

### 空间与空间级授权（产品化 P0-2，ADR-0007）

空间是租户下的第一级分区（扁平，不嵌套）。文档属于一个空间；**文档的有效规则 = 文档自己的规则 ∪ 所属空间的规则**，
任一级的拒绝都生效。每个租户有一个固定的「默认空间」（ID `default`），存量文档都在里面；默认空间不可改名、不可删除，
但可以配置授权。

| 页面 | 路径 | 能做什么 |
|---|---|---|
| 空间管理 | `/admin/spaces` | 新建空间、改名称/描述、删除空空间；在空间上配置授权（整体替换）；点文档数跳到按空间筛选的文档列表 |
| 授权矩阵 | `/admin/access` | 格子里是文档自己的规则；格子下方的「继承允许 / 继承拒绝」来自所属空间，只读；可按空间筛选 |
| 文档治理 | `/admin?doc=<docId>` | 把文档移到别的空间；文档自己的规则可编辑，继承的规则只读列出 |
| 上传 | `/upload` | 目标空间下拉（只列出当前身份可写的空间，留空落默认空间）；只对新建的文档生效，追加版本不改文档的空间归属 |
| 文档库 | `/documents` | 空间列与空间筛选；空间名只在文档本身可见时才带出 |

- **在空间上保存规则立即生效**：授权判定当场按新规则执行；空间内文档的检索索引异步更新——更新前新授予的权限
  可能暂时搜不到，撤销与拒绝立即生效（只会少暴露，不会多暴露）。
- **谁能上传到哪个空间**：管理员可传本租户任意空间；其他用户只能传默认空间，或对其有空间级 allow 且无 deny 的空间。
  往没有写权限的空间上传返回 403，且文档不会被创建；空间不存在返回 404。
- **移动文档只有管理员能做**（空间级 allow 不包含移动的权力）；按空间批量移动在路线图 P0-3。
- **矩阵与文档治理面板不会把继承的规则写回文档**：把格子设成「—」不会取消继承的规则，要改就去空间管理。
- **删过文档的空间暂时删不掉**：删除文档是软删除，文档行仍在。空间里只要有过文档，删除空间前要先在文档治理里
  把它们移回默认空间（删除按钮悬停提示「空间内仍有文档」）。这个口径会在 P0-3（回收站）里重新裁定。
- 相关测试：`apps/api/test/spaces.test.ts`（15 条，进 `make test`）；`make test-spaces-index`（索引 token 收敛 8 条，
  需要切换嵌入代际，所以是单独的目标）；E2E `tests/e2e/spaces.spec.ts`（4 条）。
- **写集成测试时注意**：`tenant:a` 的默认空间里有本地环境和 E2E 的全部文档。整体替换它的规则会对每篇文档发一条
  `acl.replaced`，被同一轮里后面的测试文件认领成重算任务，把 wiki 编译挤出处理批次（表现为 `make test` 失败、
  单独跑 wiki 套件却是绿的）。要验证默认空间，用文档很少的租户并先读后还原；测试入队的 job / outbox 行要在
  `afterAll` 清掉。

### 文档库：筛选、全文检索、批量操作、标签（产品化 P0-3）

`/documents`（文档库）对所有人可用：搜索位置可选「文件名 / 文档 ID」或「正文内容（全文检索）」；
可按状态、业务域、空间、类型、标签、更新日期筛选，按更新时间或文件名排序。分页对管理员与普通用户一致
（普通用户的列表先由 SQL 按有效规则缩小范围，再对当前页逐行过 PDP）。

- **全文检索**（`GET /documents/search`）与问答链路同一套安全结构：检索前置过滤、manifest 终审、逐篇 PDP 复核，
  管理员没有例外。按相关度最多取前 200 篇；全部关键词没有命中时自动放宽为任一关键词（响应里 `relaxed=true`）。
- **批量操作**（仅 `kb-admin`，文档库里勾选后出现批量条）：
  - `POST /admin/documents/move`：一次最多 200 篇，**全有或全无**——任何一篇不存在于本租户，一篇都不移。
  - `POST /admin/documents/delete`：一次最多 50 篇，逐篇走与单篇删除相同的闭环，一篇失败不影响其余篇，结果逐篇返回。
  - 两种操作都逐篇记审计，同一次操作共用一个 `request_id`。
- **标签与自定义元数据**：`PATCH /documents/:docId/metadata`（`kb-admin`）。标签整体替换（最多 20 个，每个 1–32 个字符）；
  自定义元数据是补丁（键为字母数字下划线点连字符，值为字符串，`null` 表示删除该键，合并后最多 20 对）。
  不参与授权裁决；审计只记条数。文档库可按标签精确筛选。
- **回收站已实现**（ADR-0008，2026-11-29）：删除立即生效不变；删除登记记下原文件位置、删除人与保留期到期时间
  （默认 30 天，按租户在运维页配置）。`/admin/recycle`（仅 kb-admin）列出登记并支持恢复——
  恢复 = 取回原文件落一个**新版本**重新走扫描、解析与发布（不翻转终态、不复用旧引用）。
  到期自动清除第一版未实现：过期条目仍可恢复，原文件照旧保留。相关测试：`make test-recycle`（4 条）、
  E2E `tests/e2e/recycle.spec.ts`（2 条）。

相关测试与目标：

| 命令 | 覆盖什么 |
|---|---|
| `apps/api/test/documents-list.test.ts`、`documents-batch.test.ts`、`documents-metadata.test.ts`（进 `make test`） | 列表与逐篇 PDP 等价、分页、筛选排序；批量移动与删除；标签与元数据 |
| `make test-documents-search` | 全文检索的三道门（真实 PG + OpenSearch，mock 嵌入代际，所以要单独跑） |
| `make perf-list` | 文档列表万级规模压测：在 `tenant:b` 造 1 万篇轻量文档 → 经应用实例请求列表 → 按前缀清理。阈值：管理员 P95 < 300ms、普通用户 P95 < 500ms，不足 4000 篇判不达标。测量前会先做 VACUUM ANALYZE + CHECKPOINT 稳态整理（否则秒级 I/O 毛刺会落进 P95，门禁不稳定） |

### Web 登录态（会话续期）

登录态是否有效以 API 是否仍接受当前 access token 为准。凭证失效时（过期，或被控制台改组/禁用），
页面会重定向到 `GET /api/auth/renew`：能续期就静默续期并回到原页面；续不上（会话已注销）就清登录态回登录页。
Keycloak 连不上时登录态保留，页面停在「登录服务暂时不可用」并给重试链接。
原因与结构：Next 16 的服务端组件渲染期间不能写 Cookie，续期/清理由 `/api/auth/renew` Route Handler 执行。

### E2E 留下的固定身份

`tests/e2e/identity.spec.ts` 使用固定名的 `e2e-identity-user`（tenant:a）和文档资源 `doc:e2e-identity`，
跨次运行复用、不累积；用户组 `e2e-identity-group` 每次运行结束即删除。`make keycloak-reset` 会把这个用户一并清掉，
下次运行 E2E 时自动重建。

`tests/e2e/spaces.spec.ts` 同样用固定名：用户 `e2e-spaces-user`（tenant:a，保留复用）、文档资源 `doc:e2e-spaces`；
用户组 `e2e-spaces-group` 与空间 `e2e-spaces-qa` 每次运行结束即删除，所以「新建空间」每轮都走真实界面。

`tests/e2e/documents.spec.ts` 使用固定名的空间 `e2e-docs-qa` 与两篇以 `aaa-` / `zzz-e2e-docs-<时间戳>.md` 命名的上传文档
（经 API 以 alice 身份上传，结束时删除）；空间每次运行结束即删除。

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
| 身份与权限页面保存时报 503 | 身份管理通道不可用：核对 `.env` 的 `KEYCLOAK_IDENTITY_CLIENT_SECRET` 与 realm 里的是否一致（改过密钥要 `make keycloak-reset`）；API 日志里搜 `identity admin channel failure` 看错误类别 |
| 页面停在「登录服务暂时不可用」 | Keycloak 连不上（不是登录态失效）。登录态已保留，等 Keycloak 恢复后点「重试」 |
| 集成测试偶发「OpenSearch 不可达（fail closed）: fetch failed」 | Node 先把 localhost 解析到 ::1，podman 端口转发在复用的 IPv6 连接上堆积重复响应头（undici Headers Overflow Error） | 已在 OpenSearch 客户端把 localhost 归一为 127.0.0.1 并对只读请求重试一次；若仍出现，检查 opensearch 容器是否被内存压垮（`docker inspect kb-opensearch-1 --format '{{.RestartCount}}'`） |
| API 容器反复重启 | `docker compose --env-file .env -f infra/compose/docker-compose.yml logs api`；多为依赖未就绪，等待后重试 |
| 迁移报「文件已被修改」 | 不要改历史迁移；写新迁移。确需重置本地库：`down -v` 后重来 |

## 安全注意

- `.env` 已被 `.gitignore`，任何真实密钥不得提交。
- OpenSearch 本地关闭了安全插件（`DISABLE_SECURITY_PLUGIN=true`）——**仅限本地开发**，生产部署必须启用 TLS 与认证。
- 日志默认脱敏（authorization/cookie 头），不要在代码中打印原文内容。
