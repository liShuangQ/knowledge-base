-- 产品化 P0-3：文档列表的排序与翻页。
-- 列表缺省按「租户内更新时间倒序」取一页；没有这个索引时每一页都要把该租户全部文档排一遍序，
-- 万级文档时翻页延迟随文档数线性增长。带 doc_id 是为了排序键唯一（翻页不重不漏）。
CREATE INDEX IF NOT EXISTS idx_source_document_tenant_updated
  ON source_document (tenant_id, updated_at DESC, doc_id DESC);
