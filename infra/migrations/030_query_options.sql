-- 查询策略与 Wiki 辅助开关落账：支持按检索策略/知识层复盘查询质量与成本。
-- 既有记录默认 auto（BM25+kNN 混合）与 include_wiki=true，保持历史口径。
ALTER TABLE query_run
  ADD COLUMN IF NOT EXISTS retrieval_strategy TEXT NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS include_wiki BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE query_run
  DROP CONSTRAINT IF EXISTS query_run_retrieval_strategy_check;
ALTER TABLE query_run
  ADD CONSTRAINT query_run_retrieval_strategy_check
  CHECK (retrieval_strategy IN ('auto', 'keyword', 'semantic'));
