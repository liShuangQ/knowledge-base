/**
 * 安全审计写入（Step 8）：授权相关事件落 security_audit_log（追加-only）。
 * 与普通请求日志（pino）分离：审计表可独立导出/保留/访问受控（§12.2）。
 *
 * 两种写入模式（2026-12-13 批次3 起口径）：
 * 1. **事务模式**（`writeSecurityAuditInTx`）：传入事务内客户端——审计与授权变更
 *    同事务提交或回滚，写失败即**变更失败**。所有「权限变更」类调用点必须用这个：
 *    「成功响应 = 审计已落」对失败路径也成立（此前 catch 吞错让 200 与审计缺失并存）。
 * 2. **独立模式**（`writeSecurityAudit`）：传入池——用于低风险观测类事件
 *    （access.denied 等），写失败只记错误日志，不阻断业务（原 Step 8 口径）。
 */
import type { Pool } from "pg";
import { metrics as tm } from "@kb/telemetry";
import type { Querier } from "../lib/queue.js";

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
  // ADR-0008 §4（批次4）：到期/手动清除——物理删除原文件与账本行。只记结果计数
  | "document.purged"
  // ADR-0009：平台级操作（索引重建入队等全局副作用，含 force 标记）
  | "platform.rebuild"
  // 产品化 P1-13：租户禁用/启用（平台级全局副作用；只记目标租户与状态）
  | "platform.tenant_status"
  // R7 补（2026-12-17）：质量复核裁决（approve/reject 决定版本能否进入
  // 索引与发布面——治理动作必须有审计；只记复核项 id 与决定，不记内容）
  | "quality.review.decided"
  // 对抗性审查 N1（2026-12-15）：评测中心治理动作。用例集是 CI 门禁
  // （eval-ci）的判定输入——无审计则可被无痕篡改。只记 id/名称摘要/条数/
  // sha 指纹与 provider 模式，用例内容一律不进审计。
  | "eval.caseset.created"
  | "eval.caseset.updated"
  | "eval.caseset.deleted"
  | "eval.run.started"
  // 质量运营：用户反馈分诊与纠正入库（只记反馈 id/动作/用例 id，不记内容）
  | "feedback.triaged"
  | "feedback.promoted";

export interface SecurityAuditEntry {
  tenant_id: string;
  principal_id: string;
  action: SecurityAuditAction;
  resource_id?: string | null;
  decision: "deny" | "changed" | "allow";
  /** 原因码（PDP deny reason / 简短治理说明），不得含内容原文。
   *  权限变更类动作应记「变更了谁」的摘要（如 +u:alice,-g:finance），不只是条数 */
  reason?: string | null;
  request_id?: string | null;
  /** 资源类型（缺省 document；Wiki 审核为 wiki_claim） */
  resource_type?: string;
}

/** 指标计数（两种模式共用；action 仅枚举值，无内容） */
function countMetrics(entry: SecurityAuditEntry): void {
  tm.securityAudit.inc({ action: entry.action, decision: entry.decision });
  // 撤权/删除/撤版三类传播单独计量（§14.2 撤权传播）
  if (
    entry.action === "acl.replaced" ||
    entry.action === "document.deleted" ||
    entry.action === "version.retired"
  ) {
    tm.revocations.inc({ kind: entry.action });
  }
}

const INSERT_SQL = `INSERT INTO security_audit_log
   (tenant_id, principal_id, action, resource_type, resource_id, decision, reason, request_id)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`;

function paramsOf(entry: SecurityAuditEntry): unknown[] {
  return [
    entry.tenant_id,
    entry.principal_id,
    entry.action,
    entry.resource_type ?? "document",
    entry.resource_id ?? null,
    entry.decision,
    (entry.reason ?? "").slice(0, 200) || null,
    entry.request_id ?? null,
  ];
}

/**
 * 事务模式（权限变更类专用）：审计与主变更同事务——写失败抛错，
 * 主变更随事务回滚。**不再吞错**：规则生效而审计缺失的状态从此不可能。
 */
export async function writeSecurityAuditInTx(
  client: Querier,
  entry: SecurityAuditEntry,
): Promise<void> {
  countMetrics(entry);
  await client.query(INSERT_SQL, paramsOf(entry));
}

/** 独立模式（观测类事件）：写失败只记错误日志，不阻断业务 */
export async function writeSecurityAudit(
  pool: Pool,
  entry: SecurityAuditEntry,
): Promise<void> {
  countMetrics(entry);
  try {
    await pool.query(INSERT_SQL, paramsOf(entry));
  } catch (err) {
    console.error(
      `[security-audit] 写入失败 action=${entry.action} tenant=${entry.tenant_id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 硬模式（权限变更类，规则在独立事务已提交后调用）：写审计失败**抛错**，
 * 调用方返回 5xx 而不是 200——「成功响应 = 审计已落」对失败路径成立。
 * 与事务模式的差别：主变更不会回滚（已提交），但客户端收到错误可重试
 * （各变更操作幂等），不会出现「规则生效而审计缺失且无人知晓」。
 */
export async function writeSecurityAuditHard(
  pool: Pool,
  entry: SecurityAuditEntry,
): Promise<void> {
  countMetrics(entry);
  await pool.query(INSERT_SQL, paramsOf(entry));
}
