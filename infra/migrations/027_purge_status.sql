-- 批次4（ADR-0008 §4 补齐）：回收站到期/手动清除的登记态扩展。
-- purged：原文件与账本行已物理删除，登记骨架保留（回收站列表可见「已彻底删除」）。
-- source_document / index_tombstone / manifest 保留（墓碑防复活；FK 指向 source_document）。
ALTER TABLE document_deletion
  DROP CONSTRAINT IF EXISTS document_deletion_status_check;
ALTER TABLE document_deletion
  ADD CONSTRAINT document_deletion_status_check
  CHECK (status IN ('deleted','restored','purged'));

ALTER TABLE document_deletion
  ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS purged_by TEXT;

-- 到期清除的调度查询：删除态 + 已到期（时钟投递每小时扫一次）
CREATE INDEX IF NOT EXISTS idx_document_deletion_due
  ON document_deletion (due_at) WHERE status = 'deleted';
