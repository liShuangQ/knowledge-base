"""kb_worker —— Python 解析 Worker（实施计划 Step 4）。

消费 PostgreSQL job 表的 parse_version 任务，把已扫描通过的原文解析为
DocumentIR v1，运行质量门禁并推进版本状态（parsing → quality_checked /
quality_review / failed）。发布与索引属 Step 5，本包绝不触碰。
"""
