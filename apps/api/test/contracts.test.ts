import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  API_VERSION,
  DOCUMENT_VERSION_STATUSES,
  JOB_STATUSES,
} from "@kb/contracts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");

describe("契约包", () => {
  it("schema JSON 可解析，且 DocumentIR 与 docs/contracts 单一事实源一致", () => {
    const inPackage = JSON.parse(
      readFileSync(
        path.join(root, "packages/contracts/schemas/document-ir.schema.json"),
        "utf8",
      ),
    );
    const inDocs = JSON.parse(
      readFileSync(
        path.join(root, "docs/contracts/document-ir.schema.json"),
        "utf8",
      ),
    );
    expect(inPackage).toEqual(inDocs);
    for (const file of ["health.schema.json", "api-error.schema.json"]) {
      expect(() =>
        JSON.parse(
          readFileSync(
            path.join(root, "packages/contracts/schemas", file),
            "utf8",
          ),
        ),
      ).not.toThrow();
    }
  });

  it("常量与迁移 SQL 的 CHECK 约束一致（防止契约与 schema 漂移）", () => {
    const jobsSql = readFileSync(
      path.join(root, "infra/migrations/007_jobs.sql"),
      "utf8",
    );
    for (const status of JOB_STATUSES) {
      expect(jobsSql).toContain(`'${status}'`);
    }
    const versionsSql = readFileSync(
      path.join(root, "infra/migrations/003_source_versions.sql"),
      "utf8",
    );
    for (const status of DOCUMENT_VERSION_STATUSES) {
      expect(versionsSql).toContain(`'${status}'`);
    }
  });

  it("API_VERSION 为语义化版本", () => {
    expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
