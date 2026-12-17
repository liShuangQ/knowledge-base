-- 产品化 P0-5（G4 站内部分）：通知中心。
-- 模型：受众广播（audience）+ 按主体已读（notification_read）。
-- - 一条通知一次事件产生（由 outbox 消费器写入），不逐人复制行；
--   「谁该看到」由 audience 表达：role:kb-admin = 该租户全部管理员（token
--   claims 携带 kb_roles，读取侧按 audience 过滤，无需回查 Keycloak）。
-- - user:<principal> 定向受众用于「上传者发布结果」类事件（uploaded_by 可得）。
-- - 红线（P0-5 验收）：内容不携带原文/证据——只有类型化 title 与 doc_id 定位符。
-- - 已读状态独立表：广播通知逐人标记，未读数 = 可见通知 - 已读。
CREATE TABLE notification (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenant(tenant_id),
  audience        TEXT NOT NULL CHECK (audience IN ('role:kb-admin', 'user')),
  -- audience='user' 时指向 principal_id（user:<kc-uuid>）；role 受众为 NULL
  user_principal  TEXT,
  type            TEXT NOT NULL CHECK (type IN (
                    'quality_review_required',
                    'document_published',
                    'document_parse_failed')),
  title           TEXT NOT NULL,
  -- 定位符：点击跳转用（doc_id），绝不存内容/证据
  doc_id          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (audience <> 'user' OR user_principal IS NOT NULL)
);

-- 按租户+受众查询（收件箱列表与未读数）
CREATE INDEX idx_notification_inbox
  ON notification(tenant_id, created_at DESC)
  WHERE audience = 'role:kb-admin';
CREATE INDEX idx_notification_user
  ON notification(tenant_id, user_principal, created_at DESC)
  WHERE audience = 'user';

-- 按主体已读（唯一约束防重复标记）
CREATE TABLE notification_read (
  tenant_id       TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  notification_id BIGINT NOT NULL REFERENCES notification(id) ON DELETE CASCADE,
  read_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, notification_id)
);

-- 已读水位：一条通知由同一主体标记一次；广播未读数 =
-- 可见通知数 - notification_read 命中数（查询时 JOIN 计算，无反范式计数列）
