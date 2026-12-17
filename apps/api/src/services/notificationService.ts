/**
 * 产品化 P0-5（G4 站内部分）：通知中心服务。
 * - 事件产生：outbox 消费器（version.quality_review_required /
 *   version.published / version.parse_failed）→ 广播给 role:kb-admin 或
 *   定向给上传者（user 受众，uploaded_by 可得时）。
 * - 读取：audience 过滤（token claims 的 kb_roles / principal_id 决定可见性，
 *   服务端裁决，无客户端参数可伪造受众）。
 * - 红线：title 是类型化模板文案 + 文件名/doc_id，绝不携带原文/证据。
 */
import type { Pool } from "pg";
import type { OutboxRecord, Querier } from "../lib/queue.js";

export interface NotificationItem {
  id: number;
  type: string;
  title: string;
  doc_id: string | null;
  created_at: string;
  read: boolean;
}

export interface InboxView {
  items: NotificationItem[];
  unread: number;
}

/** 受众可见判定：广播（kb-admin）或定向本人 */
function isVisible(
  n: { audience: string; user_principal: string | null },
  principal: { principal_id: string; roles: string[] },
): boolean {
  if (n.audience === "role:kb-admin") {
    return principal.roles.includes("kb-admin");
  }
  return n.user_principal === principal.principal_id;
}

/** 收件箱：最近 limit 条 + 未读数（一次查询取 recent，一次取 unread 计数） */
export async function listNotifications(
  pool: Pool,
  principal: { tenant_id: string; principal_id: string; roles: string[] },
  opts: { limit?: number } = {},
): Promise<InboxView> {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const isAdmin = principal.roles.includes("kb-admin");
  // 可见条件：role 广播（管理员）或定向本人。参数化防注入。
  const { rows } = await pool.query<{
    id: string;
    type: string;
    title: string;
    doc_id: string | null;
    created_at: Date;
    read_at: Date | null;
  }>(
    `SELECT n.id, n.type, n.title, n.doc_id, n.created_at, r.read_at
       FROM notification n
       LEFT JOIN notification_read r
         ON r.tenant_id = n.tenant_id
        AND r.notification_id = n.id
        AND r.principal_id = $2
      WHERE n.tenant_id = $1
        AND (($3 AND n.audience = 'role:kb-admin')
             OR n.user_principal = $2)
      ORDER BY n.created_at DESC
      LIMIT $4`,
    [principal.tenant_id, principal.principal_id, isAdmin, limit],
  );
  const unreadRow = await pool
    .query<{ n: string }>(
      `SELECT COUNT(*) AS n
         FROM notification n
         LEFT JOIN notification_read r
           ON r.tenant_id = n.tenant_id
          AND r.notification_id = n.id
          AND r.principal_id = $2
        WHERE n.tenant_id = $1
          AND r.read_at IS NULL
          AND (($3 AND n.audience = 'role:kb-admin')
               OR n.user_principal = $2)`,
      [principal.tenant_id, principal.principal_id, isAdmin],
    )
    .catch(() => null);
  const unread = unreadRow
    ? Number(unreadRow.rows[0]?.n ?? 0)
    : rows.filter((r) => !r.read_at).length;
  return {
    items: rows.map((r) => ({
      id: Number(r.id),
      type: r.type,
      title: r.title,
      doc_id: r.doc_id,
      created_at: new Date(r.created_at).toISOString(),
      read: r.read_at !== null,
    })),
    unread,
  };
}

/** 标记已读（幂等；越权防护：通知必须在本租户且对该主体可见） */
export async function markRead(
  pool: Pool,
  principal: { tenant_id: string; principal_id: string; roles: string[] },
  notificationId: number,
): Promise<boolean> {
  const { rows } = await pool.query<{
    audience: string;
    user_principal: string | null;
  }>(
    `SELECT audience, user_principal FROM notification
      WHERE tenant_id = $1 AND id = $2`,
    [principal.tenant_id, notificationId],
  );
  const n = rows[0];
  if (!n || !isVisible(n, principal)) return false;
  await pool.query(
    `INSERT INTO notification_read (tenant_id, principal_id, notification_id)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [principal.tenant_id, principal.principal_id, notificationId],
  );
  return true;
}

/** 全部标记已读（当前可见的未读一次清零） */
export async function markAllRead(
  pool: Pool,
  principal: { tenant_id: string; principal_id: string; roles: string[] },
): Promise<number> {
  const isAdmin = principal.roles.includes("kb-admin");
  const { rows } = await pool.query<{ id: string }>(
    `SELECT n.id FROM notification n
      LEFT JOIN notification_read r
        ON r.tenant_id = n.tenant_id
       AND r.notification_id = n.id
       AND r.principal_id = $2
     WHERE n.tenant_id = $1
       AND r.notification_id IS NULL
       AND (($3 AND n.audience = 'role:kb-admin')
            OR n.user_principal = $2)`,
    [principal.tenant_id, principal.principal_id, isAdmin],
  );
  for (const row of rows) {
    await pool.query(
      `INSERT INTO notification_read (tenant_id, principal_id, notification_id)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [principal.tenant_id, principal.principal_id, Number(row.id)],
    );
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// outbox 消费器（事件 → 通知）
// ---------------------------------------------------------------------------

/** 查版本行拿文件名/上传者（title 文案与定向受众用） */
async function versionInfo(
  querier: Querier,
  tenantId: string,
  docId: string,
  versionId: string,
): Promise<{
  original_filename: string | null;
  uploaded_by: string | null;
} | null> {
  const { rows } = await querier.query<{
    original_filename: string | null;
    uploaded_by: string | null;
  }>(
    `SELECT original_filename, uploaded_by FROM source_version
      WHERE tenant_id = $1 AND doc_id = $2 AND version_id = $3`,
    [tenantId, docId, versionId],
  );
  return rows[0] ?? null;
}

function titleFor(type: string, docLabel: string): string {
  switch (type) {
    case "quality_review_required":
      return `待复核：${docLabel}`;
    case "document_published":
      return `已发布：${docLabel}`;
    case "document_parse_failed":
      return `解析失败：${docLabel}`;
    default:
      return `文档事件：${docLabel}`;
  }
}

/**
 * 聚合计限（防积压回放灌爆收件箱）：同 type + 同受众（广播或同一 user）
 * 只保留最近 KEEP 条，插入新通知后清掉更旧的。
 * 真实依据：outbox 新消费者上线会一次性消化历史积压事件（实测 62 条
 * parse_failed 一次灌入）；同理用户批量上传坏文件也不该收 30 条独立通知。
 */
const KEEP_PER_TYPE = 5;

async function trimOldNotifications(
  pool: Pool,
  tenantId: string,
  type: string,
  audience: string,
  userPrincipal: string | null,
): Promise<void> {
  await pool.query(
    `DELETE FROM notification n
      WHERE n.tenant_id = $1 AND n.type = $2
        AND n.audience = $3
        AND ($4::text IS NULL AND n.user_principal IS NULL
             OR n.user_principal = $4)
        AND n.id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC, id DESC) AS rn
            FROM notification
            WHERE tenant_id = $1 AND type = $2 AND audience = $3
              AND ($4::text IS NULL AND user_principal IS NULL
                   OR user_principal = $4)
          ) ranked WHERE ranked.rn > $5
        )`,
    [tenantId, type, audience, userPrincipal, KEEP_PER_TYPE],
  );
}

/** 插入通知 + 聚合计限（同事务外也可：通知非关键数据，容许瞬态超额） */
async function insertNotification(
  pool: Pool,
  input: {
    tenant_id: string;
    audience: "role:kb-admin" | "user";
    user_principal: string | null;
    type: string;
    title: string;
    doc_id: string;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO notification (tenant_id, audience, user_principal, type, title, doc_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      input.tenant_id,
      input.audience,
      input.user_principal,
      input.type,
      input.title,
      input.doc_id,
    ],
  );
  await trimOldNotifications(
    pool,
    input.tenant_id,
    input.type,
    input.audience,
    input.user_principal,
  ).catch(() => undefined);
}

/** 复核待办 → 广播管理员（role:kb-admin） */
export async function handleQualityReviewRequiredForNotify(
  pool: Pool,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string | undefined>;
  if (!p["doc_id"] || !p["version_id"]) return;
  const v = await versionInfo(
    pool,
    event.tenant_id,
    p["doc_id"],
    p["version_id"],
  );
  const docLabel = v?.original_filename ?? p["doc_id"];
  await insertNotification(pool, {
    tenant_id: event.tenant_id,
    audience: "role:kb-admin",
    user_principal: null,
    type: "quality_review_required",
    title: titleFor("quality_review_required", docLabel),
    doc_id: p["doc_id"],
  });
}

/** 发布完成 → 定向上传者（uploaded_by 可得且非空时）；失败也只记日志不阻塞分发 */
export async function handleVersionPublishedForNotify(
  pool: Pool,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string | undefined>;
  if (!p["doc_id"] || !p["version_id"]) return;
  const v = await versionInfo(
    pool,
    event.tenant_id,
    p["doc_id"],
    p["version_id"],
  );
  const uploadedBy = v?.uploaded_by;
  if (!uploadedBy) return; // 无上传者信息：跳过（不广播——发布成功对非上传者价值低）
  const docLabel = v?.original_filename ?? p["doc_id"];
  await insertNotification(pool, {
    tenant_id: event.tenant_id,
    audience: "user",
    user_principal: uploadedBy,
    type: "document_published",
    title: titleFor("document_published", docLabel),
    doc_id: p["doc_id"],
  });
}

/** 解析失败 → 定向上传者 */
export async function handleVersionParseFailedForNotify(
  pool: Pool,
  event: OutboxRecord,
): Promise<void> {
  const p = event.payload as Record<string, string | undefined>;
  if (!p["doc_id"] || !p["version_id"]) return;
  const v = await versionInfo(
    pool,
    event.tenant_id,
    p["doc_id"],
    p["version_id"],
  );
  const uploadedBy = v?.uploaded_by;
  if (!uploadedBy) return;
  const docLabel = v?.original_filename ?? p["doc_id"];
  await insertNotification(pool, {
    tenant_id: event.tenant_id,
    audience: "user",
    user_principal: uploadedBy,
    type: "document_parse_failed",
    title: titleFor("document_parse_failed", docLabel),
    doc_id: p["doc_id"],
  });
}
