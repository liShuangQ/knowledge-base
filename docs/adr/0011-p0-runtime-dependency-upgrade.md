# ADR-0011：P0 运行时与依赖主版本升级

- **状态**：已接受（2026-12-20，用户会话明确批准 P0 升级）
- **决策人**：项目负责人（会话明确指令：“那就去做吧……我就要新的 不落伍的。最后可以稳定运行的。”）
- **修订**：更新 ADR-0001 技术基线中的运行时与依赖主版本；**不更换技术选型**（Fastify / Next.js / PostgreSQL / OpenSearch / Python Worker 均保持不变）

## 背景

- Node.js 20 已于 2026-04-30 EOL，API/Web 镜像仍固定在 `node:20-alpine`；
- `pnpm audit --prod` 报 9 high（Fastify 4 相关 5 项、PostCSS 2 项、find-my-way、Zod 3）；
- Fastify 4.x 已无对应安全修复版本；
- Node 26 官方镜像不再自带 Corepack；
- Zod 4 改变了内部 schema 结构，仓库手写的 `zodToJsonSchema` 无法直接工作；
- OpenAI SDK 4 的 peer 只接受 Zod 3，Zod 4 需要 OpenAI SDK 7；
- Next.js 15.5.31 仍精确依赖 `postcss@8.4.31`，需要根级 override 或升级 Next 16。

## 决策

| 组件 | 升级后版本 | 说明 |
|---|---|---|
| Node.js | 26 LTS（`>=26.0.0`） | Docker 固定 `node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33`；CI 使用 Node 26 |
| pnpm | 9.15.0（保持） | Node 26 不再自带 Corepack；Docker/CI 显式 `npm install -g pnpm@9.15.0` |
| Fastify | `5.12.10` | `@fastify/multipart` 10.1.10、`@fastify/swagger` 9.10.0 配套升级 |
| Zod | `4.6.7` | `zodToJsonSchema` 改用 Zod 4 内置 `z.toJSONSchema`（draft-07）+ 输出归一化；`strictObject` 类型同步适配 |
| OpenAI SDK | `7.80.0` | 支持 `zod ^3.25 || ^4.0`，避免与 Zod 4 的 peer 冲突 |
| Next.js | `15.5.31` | 留在 15 大版本；根 `pnpm.overrides` 将 `postcss` 固定到 `8.5.35` |
| `@types/node` | `^26.6.12` | 与运行时版本对齐 |

**不纳入本次 P0**：Next.js 16、TypeScript 7、Vitest 5、ESLint 10、OpenSearch/Keycloak 升级；避免一次性升级面过大影响稳定性。

## 兼容性要点

1. **Node/Corepack**：`node:26-alpine` 实测无 Corepack；Dockerfile 与 `.github/workflows/ci.yml` 改为显式安装固定版本 pnpm。
2. **Fastify 5**：保留现有完整 JSON Schema；`/readyz` 的 503 响应补入 response schema；`setErrorHandler` 错误参数按 `FastifyError` 收窄；`date-time` 时区与 DELETE 空 body 行为按 Fastify 5 收紧。
3. **Zod 4**：`zodToJsonSchema` 去掉依赖 `_def.shape()` / `_def.type` / `_def.values` / `_def.value` 的 Zod 3 写法，改为官方 `z.toJSONSchema`，并去掉 `$schema`/`propertyNames`/`default`、把 `const` 归一为 `enum`，保持 OpenAI function calling 兼容与旧契约输出。
4. **PostCSS**：Next 15.5.31 仍依赖 `postcss@8.4.31`；通过根 `pnpm.overrides` 固定 `8.5.35`，不把 Next 16 混入本次升级。

## 验证

- `pnpm install --frozen-lockfile` 通过；
- `pnpm audit --prod`：0 critical / 0 high / 0 moderate / 0 low；
- `pnpm run lint`、`pnpm -r run typecheck` 通过；
- `make ci` 通过（eval-ci、eval-security、单测、lint、typecheck）；
- API/Web `node:26-alpine` 镜像构建通过，`make health` / `make migrate` 通过；
- 关键回归通过：上传/multipart、认证安全、ACL 矩阵、Agent 安全/预算/E2E、查询安全、注入、撤权、Harness、telemetry；
- `make test` 中既有共享库/随机编号相关偶发问题不属于本次升级引入（单文件隔离复跑通过）。

## 后果

- **正**：Node 运行时离开 EOL；依赖高危清零；Fastify/Zod/OpenAI/Next 处于当前维护主版本；不换栈、业务语义不变。
- **负/注意**：Next 16、TypeScript 7、Vitest 5 等主版本仍留在 P2；后续升级需单独评估。Node 26 后不能再依赖 Corepack，所有新环境必须显式提供 pnpm 9.15.0。
