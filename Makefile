# 企业级知识库 Makefile —— Step 12：可观测性、压测、备份恢复与发布基线

COMPOSE := docker compose --env-file .env -f infra/compose/docker-compose.yml

.DEFAULT_GOAL := help

.PHONY: help env up down ps logs health migrate test test-unit test-security test-acl-matrix test-upload test-parse test-quality test-index test-visibility test-feedback test-documents-preview test-e2e test-injection test-revocation test-wiki test-wiki-acl test-wiki-invalidation test-harness test-agent-security test-agent-budget test-agent-e2e test-mcp eval-ci eval-security eval-baseline eval-quality eval-quality-mock test-quality-ops ci backup backup-restore-check perf-smoke security-check test-graph eval-graph reconcile lint typecheck fmt keycloak-reset test-spaces-index perf-list test-documents-search test-recycle test-purge

help: ## 显示可用目标
	@echo "企业级知识库（Step 10：自研 Harness 与有界 Agentic RAG）"
	@echo
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk -F'## ' '{sub(/:+[ \t]*$$/, "", $$1); printf "  %-16s %s\n", $$1, $$2}'

# H1 加固：compose 对必配密钥 fail closed（:?），缺的项在这里随机生成；
# .env 不入库，已有值一律不动
# H2 加固：TELEMETRY_METRICS_TOKEN——/metrics 已改 fail closed，无 token 拒绝访问
# 产品化 P0-1（ADR-0006）：KEYCLOAK_IDENTITY_CLIENT_SECRET——身份管理服务账号密钥，
# realm 模板渲染与 API 用同一个值（小写十六进制，渲染容器只接受该字符集）
env: ## 生成/补全根目录 .env（缺失的必配密钥自动随机生成；已设置的值不动）
	@for k in WEB_SESSION_SECRET TELEMETRY_METRICS_TOKEN KEYCLOAK_IDENTITY_CLIENT_SECRET; do \
	  grep -qE "^$$k=" .env 2>/dev/null || \
	    printf "%s=%s\n" "$$k" "$$(openssl rand -hex 32)" >> .env; \
	done; \
	echo ".env 就绪（缺失密钥已随机生成，已有值未改动）"

up: env ## 构建并后台启动 PG/OpenSearch/RustFS/Keycloak/ClamAV/解析Worker/API/Web（含数据卷）
	$(COMPOSE) up -d --build

down: ## 停止并移除容器（保留数据卷；清空数据用 docker compose down -v）
	$(COMPOSE) down

ps: ## 查看容器状态
	$(COMPOSE) ps

logs: ## 跟随查看全部日志
	$(COMPOSE) logs -f --tail=100

# 分三行、不吞错误：卷仍被占用时 docker volume rm 会失败，make 随即中止——
# 否则命令「成功」结束但 realm 仍是旧数据，使用者会误以为已重置
keycloak-reset: ## 删除 Keycloak 数据卷并按模板重导 realm（会丢失卷内全部身份变更：控制台建的用户/组）
	$(COMPOSE) rm -sf keycloak
	docker volume rm kb_keycloak_data
	$(COMPOSE) up -d keycloak

health: ## 等待并检查 PG/OpenSearch(smartcn)/RustFS/Keycloak/ClamAV/API 健康
	pnpm --filter @kb/api run health

migrate: ## 执行数据库迁移（幂等，重复执行返回 无待执行迁移）
	pnpm --filter @kb/api run migrate

test: ## 全部回归测试（需先 make up；测试期间暂停 api/worker 容器保证队列断言确定性）
# 真实嵌入接入后：测试强制 mock 指纹（helpers 钉死），与生产真实嵌入代际
# 在共享库上互斥 → 测试前切 mock 代际、测完按 .env 切回（指纹一致时 no-op）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm -r run test; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-security: ## Step 2：认证与主体边界测试（401/伪造头/角色边界；需先 make up）
	pnpm --filter @kb/api run test:security

test-acl-matrix: ## Step 2：ACL 策略矩阵测试（跨租户/deny优先/组继承/fail closed）
	pnpm --filter @kb/api run test:acl-matrix

test-upload: ## Step 3：上传/隔离扫描/任务队列测试（真实 ClamAV+RustFS；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run test:upload; rc=$$?; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-parse: ## Step 4：解析回归（容器内 pytest：全格式解析器/契约校验/IR 确定性；需先 make up）
	$(COMPOSE) run --rm ingestion-worker python -m pytest \
	  tests/test_detect.py tests/test_parsers_textlike.py tests/test_parsers_office.py \
	  tests/test_parsers_pdf_image.py tests/test_parsers_email_zip.py \
	  tests/test_ir_determinism.py tests/test_pipeline_contract.py \
	  tests/test_docling_adapter.py -q

test-quality: ## Step 4：质量门禁与 Worker 端到端（真实 PG/S3/clamd；需先 make up + make migrate）
	$(COMPOSE) run --rm ingestion-worker python -m pytest \
	  tests/test_quality_gates.py tests/test_worker_e2e.py -q

test-index: ## Step 5：切块/向量/OpenSearch 索引集成（真实 PG/OS；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:index; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-visibility: ## Step 5：可见性栅栏/代际切换/删除撤权（真实 PG/OS；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:visibility; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-retrieval: ## Step 6：混合检索/RRF/重排/pre-baseline 防退化（真实 PG/OS；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:retrieval; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-citation: ## Step 6：/query 证据包与引用可打开/版本正确（真实 PG/OS；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:citation; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-query-security: ## Step 6：查询安全矩阵（越权/跨租户/伪造头/撤权后引用失效；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:query-security; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

reconcile: ## Step 5：索引对账（文档数/chunk 数/ACL 抽样/当前版本数；漂移即非零退出）
	pnpm --filter @kb/api run reconcile

test-unit: ## 批次5：单元/PG 测试进合并门禁（86 用例 ~6s；纯 PG 无 KC/OS 依赖；需先 make up）
	pnpm --filter @kb/api run test:unit

lint: ## ESLint + Prettier 检查
	pnpm run lint

typecheck: ## TypeScript 类型检查（所有包）
	pnpm -r run typecheck

fmt: ## 用 Prettier 格式化（提交前谨慎使用）
	pnpm run format

test-feedback: ## Step 7：反馈提交/校验/级联失效（真实 PG/Keycloak；需先 make up + make migrate）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:feedback; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-e2e: ## Step 7：Playwright E2E 全流程（登录/上传/问答/证据/反馈/撤权/管理页；需先 make up）
	pnpm --filter @kb/web run test:e2e

test-spaces-index: ## 产品化 P0-2：空间规则的索引令牌收敛（真实 PG/OS；mock 嵌入代际；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:spaces-index; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-documents-preview: ## Step 7 复核反馈：文件名/搜索/解析预览/业务域过滤（真实 PG/OS；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:documents-preview; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-injection: ## Step 8：提示注入防线（正文/表格/alt/邮件/网页；检索/引用/答案/SSE 不被操纵；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:injection; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-revocation: ## Step 8：撤权/删除/缓存/会话/审计加固（真实 PG/OS/Keycloak；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:revocation; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-wiki: ## Step 9：Wiki 编译/审核/回查原文（真实 PG/OS/Keycloak；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:wiki; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-wiki-acl: ## Step 9：Wiki claim 级权限/页面投影/标题泄露（真实 PG/OS/Keycloak；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:wiki-acl; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-wiki-invalidation: ## Step 9：Wiki 来源更新/删除/撤权/撤版立即失效（真实 PG/OS/Keycloak；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:wiki-invalidation; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-harness: ## Step 10：自研 Harness 单元测试（预算/transcript/工具授权/降级；纯 mock 无外部依赖）
	pnpm --filter @kb/agent-harness run test

test-mcp: ## MCP Server 单元/协议测试（InMemoryTransport；无外部依赖）
	pnpm --filter @kb/mcp run test

test-agent-security: ## Step 10：Agent 安全（principal 注入/越权工具/注入防线/SSE；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:agent-security; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-agent-budget: ## Step 10：Agent 预算（大量提议/循环/耗尽降级；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:agent-budget; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-agent-e2e: ## Step 10：Agent 端到端（多步补证/引用可打开/SSE；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:agent-e2e; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-ci: ## Step 11：CI 评测回归（mock 全链路：泄露=0/注入=0/引用可打开/撤权删除闭环/检索防退化；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run eval -- --mode ci; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-security: ## Step 11：安全评测（越权/跨租户/撤权/删除/注入硬门禁；泄露即非零退出；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run eval -- --mode security; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-graph: ## Step 13：GraphRAG 图层集成（抽取幂等/归一/血缘/ACL 继承 fail closed/跳数上限/引用可打开）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:graph; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-graph: ## Step 13：GraphRAG 对照实验（真实 provider；rerank+graph 同数据集同跑；写 docs/eval/graph-experiment.md）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:env || true; \
	pnpm --filter @kb/api run eval -- --mode graph; rc=$$?; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-baseline: ## Step 11：真实质量基线（.env 真实 provider；消融 baseline/rerank/wiki/agent；写 docs/eval/baseline.md）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:env || true; \
	pnpm --filter @kb/api run eval -- --mode baseline; rc=$$?; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-quality: ## 质量运营业务集（真实 provider；20 篇原创制度 + 171 条用例；写 docs/eval/quality-ops.md）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:env || true; \
	pnpm --filter @kb/api run quality:ops -- eval --provider real; rc=$$?; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

eval-quality-mock: ## 质量运营业务集（mock 全链路；不报告语义质量；写 docs/eval/quality-ops-mock.md）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run quality:ops -- eval --provider mock; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-quality-ops: ## 质量运营集契约 + mock 全链路 + 元数据筛选/权威度重排（真实 PG/OS；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:quality-ops; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

ci: ## 合并门禁（eval-ci + eval-security + test-unit + test-mcp + lint + typecheck 全绿才允许合并）
	$(MAKE) eval-ci && $(MAKE) eval-security && $(MAKE) test-unit && $(MAKE) test-mcp && $(MAKE) lint && $(MAKE) typecheck

backup: ## Step 12：备份 PG(pg_dump)/RustFS(卷 tar)/OS(mapping) → backups/backup-<ts>（含 SHA256SUMS）
	./scripts/backup.sh

backup-restore-check: ## Step 12：恢复演练：先备份再对账 PG 逐表/RustFS 字节/OS mapping+chunk 重建（写 drill-report.md）
	./scripts/backup.sh && ./scripts/restore-drill.sh

test-recycle: ## 产品化 P0-3 / ADR-0008：回收站（删除登记 / 恢复重发布 / 保留期；真实 PG/OS/RustFS；mock 嵌入代际；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:recycle; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-purge: ## 批次4 / ADR-0008 §4：回收站清除（到期自动 / 手动 / 幂等 / 配额 / journal 回放；真实 PG/OS/RustFS；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:purge; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

test-documents-search: ## 产品化 P0-3：文档全文检索（三道门、放宽、撤权；真实 PG/OS；mock 嵌入代际；需先 make up）
	$(COMPOSE) stop api ingestion-worker >/dev/null 2>&1 || true; \
	pnpm --filter @kb/api run reindex:mock || true; \
	pnpm --filter @kb/api run test:documents-search; rc=$$?; \
	pnpm --filter @kb/api run reindex:env || true; \
	$(COMPOSE) start api ingestion-worker >/dev/null 2>&1 || true; exit $$rc

perf-list: ## 产品化 P0-3：文档列表万级规模压测（tenant:b 造 1 万篇 → 经应用实例请求列表 → 按前缀清理；超阈值非零退出）
	LOG_LEVEL=error pnpm --filter @kb/api run perf:list seed --count 10000; \
	LOG_LEVEL=error pnpm --filter @kb/api run perf:list run; rc=$$?; \
	LOG_LEVEL=error pnpm --filter @kb/api run perf:list cleanup; exit $$rc

perf-smoke: ## Step 12：k6 压测冒烟（缓存重放/唯一问题/上传/混合并发；真实数据写 docs/perf/perf-smoke.md）
	mkdir -p perf/out docs/perf && 	PERF_REPORT_DIR=perf/out k6 run perf/k6/smoke.js && 	node scripts/perf-report.mjs perf/out/k6-summary.json docs/perf

security-check: ## Step 12：依赖审计(pnpm audit --prod，high/critical 即失败)+镜像清单+配置扫描(trivy)
	./scripts/security-check.sh
