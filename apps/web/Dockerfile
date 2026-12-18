# syntax=docker/dockerfile:1
# 多阶段构建：Next.js standalone（无 web 专属 workspace 依赖，产物自包含）

FROM node:20-alpine@sha256:d63c387675b0ec5d7ef0c15b03691ac9f82803a8b30c87de3ce8a16960831cbc AS build
RUN corepack enable
WORKDIR /repo

# 先复制清单文件以利用层缓存
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @kb/web...

COPY apps/web apps/web
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @kb/web run build

FROM node:20-alpine@sha256:d63c387675b0ec5d7ef0c15b03691ac9f82803a8b30c87de3ce8a16960831cbc
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Next standalone 的 server.js 读取 PORT（容器内固定 3000，宿主映射由 compose 决定）
ENV PORT=3000
# standalone 结构：server.js 位于 apps/web/（workspace 布局镜像）
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
EXPOSE 3000
USER node
CMD ["node", "apps/web/server.js"]
