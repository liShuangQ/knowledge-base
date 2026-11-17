-- Step 10：自研 Harness 与有界 Agentic RAG（设计 §9/§10）。
-- 数据模型变更：query_run.route 增加 'agent'（Agent 多步查询的账本行）；
-- 其余 Agent 状态（预算/工具调用摘要）不落库——运行摘要只含 id/计数，
-- 通过响应 meta 与安全审计表留痕（硬规则 8：内容与内部状态不落库）。

DO $$
DECLARE
  cname TEXT;
BEGIN
  -- 找到 route 列上的 CHECK 约束（013 的内联约束自动命名为 query_run_route_check）
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'query_run'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%route%'
  LIMIT 1;
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE query_run DROP CONSTRAINT %I', cname);
  END IF;
END $$;

ALTER TABLE query_run
  ADD CONSTRAINT query_run_route_check
  CHECK (route IN ('exact', 'semantic', 'agent'));
