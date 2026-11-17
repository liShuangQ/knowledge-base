# syntax=docker/dockerfile:1
# 多阶段构建：构建期安装全部依赖并编译；运行期仅带生产依赖与 dist

FROM node:20-alpine AS build
RUN corepack enable
WORKDIR /repo

# 先复制清单文件以利用层缓存
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/policy/package.json packages/policy/
COPY packages/retrieval/package.json packages/retrieval/
COPY packages/agent-harness/package.json packages/agent-harness/
RUN pnpm install --frozen-lockfile --filter @kb/api...

COPY packages/contracts packages/contracts
COPY packages/policy packages/policy
COPY packages/retrieval packages/retrieval
COPY packages/agent-harness packages/agent-harness
RUN pnpm --filter @kb/policy run build && pnpm --filter @kb/retrieval run build && pnpm --filter @kb/agent-harness run build
COPY apps/api apps/api
RUN pnpm --filter @kb/api exec tsc -p tsconfig.json
RUN pnpm --filter @kb/api --prod deploy /out

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV API_PORT=8080
COPY --from=build /out ./
EXPOSE 8080
USER node
CMD ["node", "dist/server.js"]
