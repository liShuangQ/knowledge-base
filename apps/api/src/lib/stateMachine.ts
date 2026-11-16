/**
 * 文档版本状态机（设计 §4.2）。
 * TS 侧校验与 infra/migrations/010 的数据库触发器维护同一转换集：
 * test/state-machine.test.ts 会把本映射与迁移 SQL 做一致性断言，防止两侧漂移。
 * 终态：rejected / superseded / tombstoned。
 */
import type { DocumentVersionStatus } from "@kb/contracts";

export const ALLOWED_TRANSITIONS: Readonly<
  Record<DocumentVersionStatus, readonly DocumentVersionStatus[]>
> = {
  uploaded: ["quarantined"],
  quarantined: ["scanning"],
  scanning: ["rejected", "parsing"],
  parsing: ["quality_review", "quality_checked", "failed"],
  quality_review: ["quality_checked", "failed"],
  quality_checked: ["indexing"],
  indexing: ["published", "failed"],
  published: ["superseded", "blocked"],
  blocked: ["indexing", "tombstoned"],
  failed: ["parsing"],
  rejected: [],
  superseded: [],
  tombstoned: [],
};

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: DocumentVersionStatus,
    public readonly to: DocumentVersionStatus,
  ) {
    super(`非法状态转换: ${from} -> ${to}（设计 §4.2）`);
  }
}

export function isTerminal(status: DocumentVersionStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0;
}

export function assertTransition(
  from: DocumentVersionStatus,
  to: DocumentVersionStatus,
): void {
  if (from === to) return;
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new IllegalTransitionError(from, to);
  }
}
