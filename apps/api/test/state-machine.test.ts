import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  assertTransition,
  IllegalTransitionError,
  isTerminal,
} from "../src/lib/stateMachine.js";
import { DOCUMENT_VERSION_STATUSES } from "@kb/contracts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");

describe("文档版本状态机（设计 §4.2）", () => {
  it("覆盖全部状态", () => {
    expect(Object.keys(ALLOWED_TRANSITIONS).sort()).toEqual(
      [...DOCUMENT_VERSION_STATUSES].sort(),
    );
  });

  it("关键转换与终态", () => {
    expect(ALLOWED_TRANSITIONS["scanning"]).toEqual(["rejected", "parsing"]);
    expect(ALLOWED_TRANSITIONS["failed"]).toEqual(["parsing"]);
    expect(isTerminal("rejected")).toBe(true);
    expect(isTerminal("superseded")).toBe(true);
    expect(isTerminal("tombstoned")).toBe(true);
    expect(isTerminal("published")).toBe(false);
  });

  it("failed 不能直接跳 published；uploaded 不能直接跳 published", () => {
    expect(() => assertTransition("failed", "published")).toThrow(
      IllegalTransitionError,
    );
    expect(() => assertTransition("uploaded", "published")).toThrow(
      IllegalTransitionError,
    );
    expect(() => assertTransition("scanning", "published")).toThrow(
      IllegalTransitionError,
    );
    expect(() => assertTransition("uploaded", "quarantined")).not.toThrow();
    expect(() => assertTransition("scanning", "parsing")).not.toThrow();
  });
});

describe("TS 状态机与数据库触发器一致（迁移 010）", () => {
  const sql = readFileSync(
    path.join(root, "infra/migrations/010_upload_governance.sql"),
    "utf8",
  );

  it("每条 TS 允许的转换都在触发器 SQL 中出现", () => {
    for (const [from, tos] of Object.entries(ALLOWED_TRANSITIONS)) {
      for (const to of tos) {
        // 形如 (OLD.status = '<from>' AND NEW.status = '<to>') 或 IN 列表；对齐空格用正则
        const direct = new RegExp(
          `OLD\\.status = '${from}'\\s+AND NEW\\.status = '${to}'`,
        ).test(sql);
        const inList = new RegExp(
          `OLD\\.status = '${from}'\\s+AND NEW\\.status IN \\([^)]*'${to}'`,
        ).test(sql);
        expect(direct || inList).toBe(true);
      }
    }
  });

  it("TS 终态在触发器中无出边", () => {
    for (const terminal of ["rejected", "superseded", "tombstoned"] as const) {
      expect(sql).not.toMatch(
        new RegExp(`OLD\\.status = '${terminal}'\\s+AND NEW\\.status`),
      );
    }
  });
});
