# syntax=docker/dockerfile:1
# 多阶段构建：构建期安装全部依赖并编译；运行期仅带生产依赖与 dist

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
RUN npm install -g --allow-scripts=pnpm pnpm@12.30.1
WORKDIR /repo

# 先复制清单文件以利用层缓存
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/policy/package.json packages/policy/
COPY packages/retrieval/package.json packages/retrieval/
COPY packages/agent-harness/package.json packages/agent-harness/
# telemetry 是 @kb/api 的 workspace 依赖（telemetry.ts/agentService/queryService 等 import）：
# 必须一并复制并构建，否则 tsc 解析不到其 dist 类型（此前靠旧层缓存侥幸通过）
COPY packages/telemetry/package.json packages/telemetry/
RUN pnpm install --frozen-lockfile --filter @kb/api...

COPY packages/contracts packages/contracts
COPY packages/policy packages/policy
COPY packages/retrieval packages/retrieval
COPY packages/agent-harness packages/agent-harness
COPY packages/telemetry packages/telemetry
RUN pnpm --filter @kb/telemetry run build && pnpm --filter @kb/policy run build && pnpm --filter @kb/retrieval run build && pnpm --filter @kb/agent-harness run build
COPY apps/api apps/api
RUN pnpm --filter @kb/api exec tsc -p tsconfig.json
RUN pnpm --filter @kb/api --prod deploy /out

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
WORKDIR /app
ENV NODE_ENV=production
ENV API_PORT=8080
COPY --from=build /out ./
EXPOSE 8080
USER node
CMD ["node", "dist/server.js"]
