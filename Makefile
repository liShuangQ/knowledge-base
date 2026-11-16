# 企业级知识库 Makefile —— Step 0 骨架版
# 真实目标自 Step 1 起逐步提供；占位目标显式失败（fail closed），不伪造成功。

.DEFAULT_GOAL := help

.PHONY: help up down health migrate test lint typecheck

help: ## 显示可用目标
	@echo "企业级知识库（当前：Step 0 骨架；下列目标中未实现的为占位并显式失败）"
	@echo
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk -F'## ' '{sub(/:+[ \t]*$$/, "", $$1); printf "  %-12s %s\n", $$1, $$2}'

up: ## 启动本地依赖（Step 1 提供：Docker Compose）
	@echo "[占位] Step 1 提供：PostgreSQL / OpenSearch / MinIO"
	@exit 1

down: ## 停止本地依赖（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1

health: ## 依赖健康检查（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1

migrate: ## 数据库迁移（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1

test: ## 单元测试（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1

lint: ## 代码检查（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1

typecheck: ## 类型检查（Step 1 提供）
	@echo "[占位] Step 1 提供"
	@exit 1
