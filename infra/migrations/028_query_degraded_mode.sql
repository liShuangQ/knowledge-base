-- P1-8（产品化批次6）：查询生成降级兜底。
-- mode 扩枚举 'degraded'：生成服务不可用但有证据时回退确定性证据摘录
-- （响应带 degraded 标记与说明行；不进安全缓存；评测/反馈口径单列）。
-- refusal_reason 的 'generation_unavailable' 保留：降级后仍拒答（摘录也
-- 未能产出可验证 claims）时记录真实原因，不再用于「生成失败即整体拒答」。
ALTER TABLE query_run DROP CONSTRAINT query_run_mode_check;
ALTER TABLE query_run ADD CONSTRAINT query_run_mode_check
  CHECK (mode IN ('answer','partial','refusal','degraded'));
