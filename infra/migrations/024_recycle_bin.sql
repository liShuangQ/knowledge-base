-- 产品化 P0-3 / ADR-0008：回收站的删除登记（软删除 + 保留期 + 恢复）。
-- 删除闭环本身不变（阻断栅栏 + 版本终态化 + 整文档墓碑，内容立即不可见）；本表只补三件事：
-- 删除登记（谁、何时、为什么、原文件在哪）、保留期到期时间、恢复记录。
-- 到期清除（硬删除）第一版不实现：原文件与账本行照旧保留，行为与引入本表之前一致。
ALTER TABLE tenant
  ADD COLUMN IF NOT EXISTS recycle_retention_days INT NOT NULL DEFAULT 30
    CHECK (recycle_retention_days >= 1);

CREATE TABLE IF NOT EXISTS document_deletion (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  doc_id           TEXT NOT NULL,
  version_id       TEXT NOT NULL,              -- 删除时的当前版本（恢复时读它的原文件）
  storage_key      TEXT NOT NULL,              -- 原文所在对象键（不可变写入，恢复时按它取回）
  content_hash     TEXT NOT NULL,
  original_filename TEXT,
  size_bytes       BIGINT NOT NULL DEFAULT 0,
  deleted_by       TEXT NOT NULL,
  reason           TEXT,
  deleted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  due_at           TIMESTAMPTZ NOT NULL,       -- deleted_at + 删除当时的租户保留期；之后改保留期不回溯
  status           TEXT NOT NULL DEFAULT 'deleted'
                   CHECK (status IN ('deleted','restored')),
  restored_at      TIMESTAMPTZ,
  restored_by      TEXT,
  FOREIGN KEY (tenant_id, doc_id)
    REFERENCES source_document(tenant_id, doc_id) ON DELETE CASCADE
);

-- 一篇文档同时至多有一条「回收站中」的登记（恢复之后再次删除会产生新的一条；历史 restored 行保留）
CREATE UNIQUE INDEX IF NOT EXISTS uq_document_deletion_active
  ON document_deletion (tenant_id, doc_id) WHERE status = 'deleted';
CREATE INDEX IF NOT EXISTS idx_document_deletion_list
  ON document_deletion (tenant_id, status, deleted_at DESC);
