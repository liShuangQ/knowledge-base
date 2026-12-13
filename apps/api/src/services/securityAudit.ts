/**
 * 安全审计写入（Step 8）：授权相关事件落 security_audit_log（追加-only）。
 * 与普通请求日志（pino）分离：审计表可独立导出/保留/访问受控（§12.2）。
 * 写失败只记错误日志、绝不让主流程失败（审计可用性不阻断业务/治理路径）；
 * 但治理类写入在路由层 await（成功响应 = 审计已落，测试可断言）。
 */
import type { Pool } from "pg";
import { metrics as tm } from "@kb/telemetry";

export type SecurityAuditAction =
  | "access.denied"
  | "acl.replaced"
  | "document.deleted"
  | "version.retired"
  | "governance.updated"
  // Step 9：Wiki 审核决策（高风险 claim 人工批准/拒绝）
  | "wiki.review.decided"
  // Step 10：Agent 工具出口授权审计（执行/拒绝；只有工具名与原因码，无入参内容）
  | "agent.tool.executed"
  | "agent.tool.denied"
  // 产品化 P0-1（ADR-0006 §5）：身份与组管理。resource_type 为 user/group；
  // 只记主体 id/动作/对象 id/原因码——姓名、邮箱、密码一律不进审计
  | "user.created"
  | "user.updated"
  | "user.disabled"
  | "user.enabled"
  | "user.password_reset"
  | "group.created"
  | "group.updated"
  | "group.deleted"
  | "group.members_changed"
  // 产品化 P0-2（ADR-0007）：空间与空间级授权。resource_type 为 space / document；
  // 只记主体 id / 动作 / 对象 id / 原因码
  | "space.created"
  | "space.updated"
  | "space.deleted"
  | "space.acl.replaced"
  | "document.moved"
  // 产品化 P0-3：文档标签与自定义元数据。只记条数，不记标签与值
  | "document.metadata.updated"
  // 产品化 P0-3 / ADR-0008：回收站恢复。只记动作与对象
  | "document.restored"
  // ADR-0009：平台级操作（索引重建入队等全局副作用，含 force 标记）
  | "platform.rebuild";

export interface SecurityAuditEntry {
  tenant_id: string;
  principal_id: string;
  action: SecurityAuditAction;
  resource_id?: string | null;
  decision: "deny" | "changed" | "allow";
  /** 原因码（PDP deny reason / 简短治理说明），不得含内容原文 */
  reason?: string | null;
  request_id?: string | null;
  /** 资源类型（缺省 document；Wiki 审核为 wiki_claim） */
  resource_type?: string;
}

export async function writeSecurityAudit(
  pool: Pool,
  entry: SecurityAuditEntry,
): Promise<void> {
  // Step 12：审计事件计数（action 仅枚举值，无内容）
  tm.securityAudit.inc({ action: entry.action, decision: entry.decision });
  // 撤权/删除/撤版三类传播单独计量（§14.2 撤权传播）
  if (
    entry.action === "acl.replaced" ||
    entry.action === "document.deleted" ||
    entry.action === "version.retired"
  ) {
    tm.revocations.inc({ kind: entry.action });
  }
  try {
    await pool.query(
      `INSERT INTO security_audit_log
         (tenant_id, principal_id, action, resource_type, resource_id, decision, reason, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        entry.tenant_id,
        entry.principal_id,
        entry.action,
        entry.resource_type ?? "document",
        entry.resource_id ?? null,
        entry.decision,
        (entry.reason ?? "").slice(0, 200) || null,
        entry.request_id ?? null,
      ],
    );
  } catch (err) {
    // 审计写入失败不得阻断主流程；错误进普通日志（只有错误消息，无内容）
    console.error(
      `[security-audit] 写入失败 action=${entry.action} tenant=${entry.tenant_id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
