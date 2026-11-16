import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** 从 cwd 向上寻找仓库根（以 pnpm-workspace.yaml 为标记） */
function findRepoRoot(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** 读取仓库根目录 .env（若存在）；已存在的环境变量优先，不覆盖。 */
export function loadEnvFile(): void {
  const root = findRepoRoot(process.cwd());
  if (!root) return;
  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/** 仓库根目录；找不到标记时退回 cwd（Docker 内不需要 .env，走环境变量注入）。 */
export function repoRootOrCwd(): string {
  return findRepoRoot(process.cwd()) ?? process.cwd();
}

/** 必需环境变量：缺失即抛错（fail closed，不用默认值掩盖配置缺失） */
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `缺少环境变量 ${name}（复制 .env.example 为 .env，或通过环境注入）`,
    );
  }
  return value;
}
