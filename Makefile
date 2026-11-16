# 企业级知识库 Makefile —— Step 1：基础设施 / 迁移 / API 骨架

COMPOSE := docker compose --env-file .env -f infra/compose/docker-compose.yml

.DEFAULT_GOAL := help

.PHONY: help up down ps logs health migrate test lint typecheck fmt

help: ## 显示可用目标
	@echo "企业级知识库（Step 1：基础设施 / 迁移 / API 骨架）"
	@echo
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk -F'## ' '{sub(/:+[ \t]*$$/, "", $$1); printf "  %-12s %s\n", $$1, $$2}'

up: ## 构建并后台启动 PG/OpenSearch/MinIO/API（含数据卷）
	$(COMPOSE) up -d --build

down: ## 停止并移除容器（保留数据卷；清空数据用 docker compose down -v）
	$(COMPOSE) down

ps: ## 查看容器状态
	$(COMPOSE) ps

logs: ## 跟随查看全部日志
	$(COMPOSE) logs -f --tail=100

health: ## 等待并检查 PG/OpenSearch(含中文分析器)/MinIO/API 健康
	pnpm --filter @kb/api run health

migrate: ## 执行数据库迁移（幂等，重复执行返回 无待执行迁移）
	pnpm --filter @kb/api run migrate

test: ## 全部测试（含集成测试，需要先 make up）
	pnpm -r run test

lint: ## ESLint + Prettier 检查
	pnpm run lint

typecheck: ## TypeScript 类型检查（所有包）
	pnpm -r run typecheck

fmt: ## 用 Prettier 格式化（提交前谨慎使用）
	pnpm run format
