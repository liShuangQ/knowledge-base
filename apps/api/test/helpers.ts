import type { FastifyInstance } from "fastify";
import { Client } from "pg";
import { buildApp } from "../src/app.js";
import { loadEnvFile } from "../src/lib/env.js";
import { runMigrations } from "../src/scripts/migrate-lib.js";

loadEnvFile();

// Step 9：测试一律强制确定性 mock 编译器（计划约定 CI 不依赖外部模型）——
// 即使 .env 配了真实 provider（容器内生效），集成测试也只验证状态机/权限/失效，
// 不验证模型质量；loadEnvFile 不覆盖已存在的键，此赋值对后续 loadEnvFile 调用稳定。
process.env["WIKI_COMPILER_MODE"] = "mock";
// Step 10：同理钉死问答生成 / Agent 网关 / 嵌入为 mock——.env 配真实 provider 后
// 测试仍必须离线确定性（真实模型会引入网络/延迟/非确定输出，破坏断言语义；
// 换嵌入模型还会改变管线指纹导致测试索引代际漂移）
process.env["GENERATION_PROVIDER"] = "mock";
process.env["AGENT_PROVIDER"] = "mock";
process.env["EMBEDDING_PROVIDER"] = "mock";

const dsn = process.env["DATABASE_URL"];
export const hasDatabase = Boolean(dsn);

/** 固定测试身份（与 infra/keycloak/realm-kb-local.json.tpl 一致） */
export const PASSWORDS = {
  admin: "admin-local-dev",
  "admin-b": "adminb-local-dev",
  alice: "alice-local-dev",
  bob: "bob-local-dev",
  carol: "carol-local-dev",
  erin: "erin-local-dev",
} as const;

export type TestUser = keyof typeof PASSWORDS;

/** 通过 kb-test 公共客户端的密码模式向本地 Keycloak 取真实 access token（固定测试身份） */
export async function fetchToken(username: TestUser): Promise<string> {
  return fetchTokenWithPassword(username, PASSWORDS[username]);
}

/** 同上，但接受任意用户名/密码——控制台新建的用户没有固定密码（产品化 P0-1） */
export async function fetchTokenWithPassword(
  username: string,
  password: string,
): Promise<string> {
  const res = await passwordGrant(username, password);
  if (!res.ok) {
    throw new Error(
      `获取 token 失败（${username}）: HTTP ${res.status} ${await res.text()}`,
    );
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token)
    throw new Error(`token 响应缺少 access_token（${username}）`);
  return json.access_token;
}

/** 不抛错的密码模式调用：用于断言「登录被拒」（禁用/改密后）并取回 refresh token */
export async function passwordGrant(
  username: string,
  password: string,
): Promise<Response> {
  const base = (process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(
    /\/$/,
    "",
  );
  const realm = process.env["KEYCLOAK_REALM"] ?? "kb-local";
  return fetch(`${base}/realms/${realm}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "kb-test",
      username,
      password,
    }),
    signal: AbortSignal.timeout(15_000),
  });
}

/** refresh 模式：用于断言会话注销后 refresh token 作废（400 invalid_grant） */
export async function refreshGrant(refreshToken: string): Promise<Response> {
  const base = (process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(
    /\/$/,
    "",
  );
  const realm = process.env["KEYCLOAK_REALM"] ?? "kb-local";
  return fetch(`${base}/realms/${realm}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: "kb-test",
      refresh_token: refreshToken,
    }),
    signal: AbortSignal.timeout(15_000),
  });
}

export function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** 迁移加 PG 咨询锁：并行测试文件同时初始化 schema 时不产生竞态 */
export async function migrateWithLock(): Promise<void> {
  const client = new Client({ connectionString: dsn });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727002)");
    await runMigrations(dsn!);
  } finally {
    await client.query("SELECT pg_advisory_unlock(727002)");
    await client.end();
  }
}

/** 构建连接真实 PG/Keycloak 的应用实例（集成测试用） */
export async function buildTestApp(): Promise<FastifyInstance> {
  await migrateWithLock();
  return buildApp();
}

/** 仅解码 payload 用于断言声明契约（不做验证——验证是被测代码的行为） */
export function decodeTokenPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("token 没有 payload 段");
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}
