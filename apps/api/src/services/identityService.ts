/**
 * 身份与组管理（产品化 P0-1，ADR-0006）。
 *
 * Keycloak 是用户与组的唯一事实源；本服务是控制台改写它的唯一入口，承担三件事：
 *
 * 1. **租户复核**：身份管理服务账号在 realm 内读写不分租户（实测能读到任意租户的
 *    用户）。所以每个对象从 Keycloak 取回后，都必须确认其 kb_tenant 等于调用方租户，
 *    才允许读取或变更；搜索/列表条件只当预过滤，不当授权依据。不匹配一律 404。
 * 2. **字段白名单**：写给 Keycloak 的表示全部由本服务构造——kb_tenant 恒取调用方租户，
 *    kb_roles 永不由控制台写入（服务账号技术上能写，ADR-0006 §7 约定本期不提供）。
 * 3. **即时生效**：改组/禁用/重置密码后，旧 access token 必须立刻失效（见 applyIdentityChanges）。
 *
 * 审计只记 id/动作/原因码；密码、姓名、邮箱不进审计与日志。
 */
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { normalizeGroupPath, type PgPolicyStore } from "@kb/policy";
import {
  KeycloakAdminError,
  type KcGroup,
  type KcUser,
  type KeycloakAdminClient,
} from "../lib/keycloakAdmin.js";
import { migrateGroupPrincipalInAcl } from "./aclService.js";
import { appendRevocation } from "./revocationJournal.js";
import { writeSecurityAuditHard } from "./securityAudit.js";

/** 面向管理员的错误：message 可直接回显（均为固定文案，不含用户数据） */
export class IdentityError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

export interface IdentityDeps {
  pool: Pool;
  store: PgPolicyStore;
  admin: KeycloakAdminClient;
  /** 收尾步骤失败时只记 id 与固定文案（栅栏已生效，不向调用方报错） */
  log?: { warn(obj: unknown, msg: string): void };
}

export interface IdentityEffect {
  /** 栅栏值（epoch 秒，Keycloak 签发时钟）：此前签发的 token 一律被拒 */
  token_not_before: number;
  /** 受影响的主体数（全部被要求重新登录） */
  principals: number;
  sessions_revoked: number;
  generation_bumped: number;
}

export interface UserView {
  id: string;
  /** ACL 规则里引用该用户的主体标识（principal_type=user） */
  principal_id: string;
  username: string;
  first_name: string;
  last_name: string;
  email: string;
  enabled: boolean;
  /** 所属的本租户组；其他租户/无主的历史组不在此列也不可管理 */
  group_ids: string[];
  group_names: string[];
  created_at: string | null;
}

export interface GroupView {
  id: string;
  /** ACL 规则里引用该组的主体标识（principal_type=group）：group:<组名> */
  principal_id: string;
  name: string;
  /** 组内成员总数（含其他租户的历史成员） */
  member_count: number;
}

/** Keycloak 用户名的字符集：字母/数字开头，3–64 位 */
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{2,63}$/;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/;
/** 组名会成为 token 组路径的一段与 ACL 主体标识：单段、不含斜杠和冒号，允许中文 */
const GROUP_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
const MAX_NAME_LENGTH = 100;
const PAGE_SIZE_CAP = 100;
/** Keycloak 成员/用户列表单页上限 */
const KC_PAGE = 200;

export function principalIdOfUser(keycloakUserId: string): string {
  return `user:${keycloakUserId}`;
}

/** 对象归属：kb_tenant 必须恰好一个值。缺失或多值视为无主，控制台不展示、不可管理 */
function tenantOfAttributes(
  attributes: Record<string, string[]> | undefined,
): string | null {
  const values = attributes?.["kb_tenant"];
  if (!values || values.length !== 1) return null;
  return typeof values[0] === "string" && values[0].length > 0
    ? values[0]
    : null;
}

const isOwn = (
  obj: { attributes?: Record<string, string[]> },
  tenantId: string,
): boolean => tenantOfAttributes(obj.attributes) === tenantId;

/** 姓名（姓/名）：去首尾空白后 1–MAX_NAME_LENGTH 个字符 */
function requiredName(value: string, label: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
    throw new IdentityError(
      400,
      `${label}长度须为 1–${MAX_NAME_LENGTH} 个字符`,
      field,
    );
  }
  return trimmed;
}

function requiredEmail(value: string): string {
  const trimmed = value.trim();
  if (!EMAIL_PATTERN.test(trimmed)) {
    throw new IdentityError(400, "邮箱格式不正确", "email");
  }
  return trimmed;
}

/** 取单个用户并复核归属；不存在或不属于调用方租户一律 404（不泄露存在性） */
async function requireOwnUser(
  deps: IdentityDeps,
  tenantId: string,
  id: string,
): Promise<KcUser> {
  const user = await deps.admin.getUser(id);
  if (!user || !isOwn(user, tenantId)) {
    throw new IdentityError(404, "用户不存在");
  }
  return user;
}

async function requireOwnGroup(
  deps: IdentityDeps,
  tenantId: string,
  id: string,
): Promise<KcGroup> {
  const group = await deps.admin.getGroup(id);
  if (!group || !isOwn(group, tenantId)) {
    throw new IdentityError(404, "组不存在");
  }
  return group;
}

/** 组的全部成员（成员端点忽略 q 参数，只能自己分页取全） */
async function listAllMembers(
  admin: KeycloakAdminClient,
  groupId: string,
): Promise<KcUser[]> {
  const out: KcUser[] = [];
  for (let first = 0; ; first += KC_PAGE) {
    const page = await admin.listGroupMembers(groupId, { first, max: KC_PAGE });
    out.push(...page);
    if (page.length < KC_PAGE) break;
  }
  return out;
}

async function ownGroups(
  deps: IdentityDeps,
  tenantId: string,
): Promise<KcGroup[]> {
  return (await deps.admin.listGroups()).filter((g) => isOwn(g, tenantId));
}

function toGroupView(group: KcGroup, memberCount: number): GroupView {
  return {
    id: group.id,
    principal_id: normalizeGroupPath(group.path) ?? `group:${group.name}`,
    name: group.name,
    member_count: memberCount,
  };
}

function toUserView(
  user: KcUser,
  groups: KcGroup[],
  memberGroupIds: string[],
): UserView {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const own = memberGroupIds.filter((id) => byId.has(id));
  return {
    id: user.id,
    principal_id: principalIdOfUser(user.id),
    username: user.username,
    first_name: user.firstName ?? "",
    last_name: user.lastName ?? "",
    email: user.email ?? "",
    enabled: user.enabled,
    group_ids: own,
    group_names: own.map((id) => byId.get(id)!.name),
    created_at: user.createdTimestamp
      ? new Date(user.createdTimestamp).toISOString()
      : null,
  };
}

/**
 * 身份变更收尾（ADR-0006 §4）。调用前提：**Keycloak 侧的变更已经生效**。
 *
 * 顺序：取签发时钟 → 落栅栏 → 注销会话 → 提升代际。前两步是硬保证，失败即抛错
 * （调用方收到错误后可重试，各变更操作幂等）；后两步失败只记日志——栅栏已经让旧 token
 * 不可用，会话注销只是让 refresh 也作废，代际提升只是让查询缓存立即失效。
 *
 * 栅栏为什么取 Keycloak 的时钟、且必须晚于变更完成时刻：被拒条件是
 * `iat < token_not_before`。用签发方时钟就不需要容差；若改用本机时钟加 5 秒容差，
 * 被撤权的人只要持续刷新 token，手里就总有一张落在容差窗口内、仍带旧组的 token。
 * +1 是因为 iat 只到秒：同一秒内「变更之前」签发的 token 也会被拒（它们本就该拒），
 * 代价是变更后那一秒内刚登录的人要再登录一次。
 */
async function applyIdentityChanges(
  deps: IdentityDeps,
  tenantId: string,
  userIds: string[],
): Promise<IdentityEffect> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) {
    return {
      token_not_before: 0,
      principals: 0,
      sessions_revoked: 0,
      generation_bumped: 0,
    };
  }
  const token_not_before = (await deps.admin.issuerNow()) + 1;
  const principalIds = ids.map(principalIdOfUser);
  for (const principal_id of principalIds) {
    await deps.store.setIdentityFence({
      tenant_id: tenantId,
      principal_id,
      token_not_before,
    });
    // ADR-0010：撤销台账——栅栏是库内状态，会被备份快照回滚；journal 让恢复后
    // 能重放（取 max，只升不降），被禁用/改组用户的旧 token 在恢复后仍失效
    await appendRevocation(deps.pool, {
      event_type: "identity.fenced",
      tenant_id: tenantId,
      principal_id,
      token_not_before,
      actor: `identity:${principal_id}`,
    });
  }

  let sessions_revoked = 0;
  await Promise.all(
    ids.map(async (userId) => {
      try {
        await deps.admin.logoutUser(userId);
        sessions_revoked += 1;
      } catch (err) {
        warn(deps, err, "identity change: session logout failed", {
          tenant_id: tenantId,
          user_id: userId,
        });
      }
    }),
  );

  let generation_bumped = 0;
  try {
    generation_bumped = await deps.store.bumpAuthzGeneration({
      tenant_id: tenantId,
      principal_ids: principalIds,
    });
  } catch (err) {
    warn(deps, err, "identity change: generation bump failed", {
      tenant_id: tenantId,
    });
  }
  return {
    token_not_before,
    principals: ids.length,
    sessions_revoked,
    generation_bumped,
  };
}

/** 只记错误类型与固定文案；KeycloakAdminError 的 message 不含用户数据 */
function warn(
  deps: IdentityDeps,
  err: unknown,
  message: string,
  ids: Record<string, string>,
): void {
  deps.log?.warn(
    {
      ...ids,
      error:
        err instanceof KeycloakAdminError
          ? `${err.kind}:${err.status}`
          : "unexpected",
    },
    message,
  );
}

/**
 * 生成初始/重置密码。固定前缀与后缀保证同时含大写、小写、数字、符号，
 * 以满足将来在 Keycloak 侧启用的任何口令复杂度策略；主体 20 位取自 CSPRNG。
 * 密码只在响应里出现一次，不落库、不进日志与审计。
 */
export function generatePassword(): string {
  return `Kb-${randomBytes(15).toString("base64url")}9a`;
}

async function audit(
  deps: IdentityDeps,
  entry: Parameters<typeof writeSecurityAuditHard>[1],
): Promise<void> {
  // 批次3：身份管理动作全部属权限变更类，硬模式（写失败即抛，不再吞错）
  await writeSecurityAuditHard(deps.pool, entry);
}

// ---------------------------------------------------------------------------
// 用户
// ---------------------------------------------------------------------------

export async function listUsers(
  deps: IdentityDeps,
  tenantId: string,
  opts: { search?: string; first?: number; max?: number } = {},
): Promise<{ items: UserView[]; total: number }> {
  const first = Math.max(opts.first ?? 0, 0);
  const max = Math.min(Math.max(opts.max ?? 20, 1), PAGE_SIZE_CAP);
  const search = opts.search?.trim() || undefined;
  const [users, total, groups] = await Promise.all([
    deps.admin.listUsersByTenant(tenantId, { search, first, max }),
    deps.admin.countUsersByTenant(tenantId, { search }),
    ownGroups(deps, tenantId),
  ]);
  // 服务端复核：q=kb_tenant 只是 Keycloak 侧预过滤，归属以逐条属性为准
  const page = users.filter((u) => isOwn(u, tenantId));
  const wanted = new Set(page.map((u) => u.id));
  const membership = new Map<string, string[]>();
  await Promise.all(
    groups.map(async (group) => {
      for (const member of await listAllMembers(deps.admin, group.id)) {
        if (!wanted.has(member.id) || !isOwn(member, tenantId)) continue;
        const list = membership.get(member.id);
        if (list) list.push(group.id);
        else membership.set(member.id, [group.id]);
      }
    }),
  );
  return {
    items: page.map((u) => toUserView(u, groups, membership.get(u.id) ?? [])),
    total,
  };
}

export async function getUser(
  deps: IdentityDeps,
  tenantId: string,
  id: string,
): Promise<UserView> {
  const [user, groups] = await Promise.all([
    requireOwnUser(deps, tenantId, id),
    ownGroups(deps, tenantId),
  ]);
  const ownGroupIds = new Set(groups.map((g) => g.id));
  const memberOf = (await deps.admin.listUserGroups(id))
    .filter((g) => ownGroupIds.has(g.id))
    .map((g) => g.id);
  return toUserView(user, groups, memberOf);
}

export interface CreateUserInput {
  username: string;
  first_name: string;
  last_name: string;
  email: string;
  group_ids?: string[];
}

export async function createUser(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  input: CreateUserInput,
  reqId: string,
): Promise<{ user: UserView; initial_password: string }> {
  const username = input.username.trim();
  if (!USERNAME_PATTERN.test(username)) {
    throw new IdentityError(
      400,
      "用户名须为 3–64 位，以字母或数字开头，仅含字母、数字及 . _ @ -",
      "username",
    );
  }
  const firstName = requiredName(input.first_name, "名", "first_name");
  const lastName = requiredName(input.last_name, "姓", "last_name");
  const email = requiredEmail(input.email);
  // 入组目标先复核再建人：任何一步失败都不留下半成品
  const groupIds = [...new Set(input.group_ids ?? [])];
  for (const id of groupIds) await requireOwnGroup(deps, actor.tenant_id, id);

  const initialPassword = generatePassword();
  // 姓、名、邮箱三者缺一则 Keycloak 拒绝密码登录（Account is not fully set up）
  const id = await deps.admin.createUser({
    username,
    enabled: true,
    firstName,
    lastName,
    email,
    // 字段白名单：只写租户归属与缺省密级，不写 kb_roles
    attributes: { kb_tenant: [actor.tenant_id], kb_clearance: ["internal"] },
    credentials: [
      { type: "password", value: initialPassword, temporary: false },
    ],
  });
  try {
    for (const groupId of groupIds) {
      await deps.admin.joinGroup(id, groupId);
    }
  } catch (err) {
    // 补偿：删掉刚建的用户，避免留下「建了却没入组」的半成品。补偿失败只能记日志
    try {
      await deps.admin.deleteUser(id);
    } catch (cleanupErr) {
      warn(deps, cleanupErr, "identity create: compensation failed", {
        tenant_id: actor.tenant_id,
        user_id: id,
      });
    }
    throw err;
  }
  const user = await getUser(deps, actor.tenant_id, id);
  await audit(deps, {
    tenant_id: actor.tenant_id,
    principal_id: actor.principal_id,
    action: "user.created",
    resource_type: "user",
    resource_id: id,
    decision: "changed",
    reason: `groups=${groupIds.length}`,
    request_id: reqId,
  });
  return { user, initial_password: initialPassword };
}

/** 改资料（姓/名/邮箱）。不改身份语义：不落栅栏 */
export async function updateUserProfile(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  patch: { first_name?: string; last_name?: string; email?: string },
  reqId: string,
): Promise<UserView> {
  await requireOwnUser(deps, actor.tenant_id, id);
  const rep: { firstName?: string; lastName?: string; email?: string } = {};
  if (patch.first_name !== undefined) {
    rep.firstName = requiredName(patch.first_name, "名", "first_name");
  }
  if (patch.last_name !== undefined) {
    rep.lastName = requiredName(patch.last_name, "姓", "last_name");
  }
  if (patch.email !== undefined) rep.email = requiredEmail(patch.email);
  if (Object.keys(rep).length > 0) await deps.admin.updateUser(id, rep);
  const user = await getUser(deps, actor.tenant_id, id);
  if (Object.keys(rep).length > 0) {
    await audit(deps, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: "user.updated",
      resource_type: "user",
      resource_id: id,
      decision: "changed",
      reason: `fields=${Object.keys(rep).length}`,
      request_id: reqId,
    });
  }
  return user;
}

/**
 * 禁用/启用。禁用总是落栅栏（即使之前已是禁用态）：上一次禁用若在落栅栏前失败，
 * 重试这一次就能把栅栏补上；对已禁用的用户多落一次栅栏没有副作用。
 * 启用不落栅栏——栅栏只拒绝「变更之前」的 token，用户正常重新登录即可。
 */
export async function setUserEnabled(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  enabled: boolean,
  reqId: string,
): Promise<{ user: UserView; effect: IdentityEffect | null }> {
  const userBefore = await requireOwnUser(deps, actor.tenant_id, id);
  if (userBefore.enabled !== enabled) {
    await deps.admin.updateUser(id, { enabled });
  }
  const effect = enabled
    ? null
    : await applyIdentityChanges(deps, actor.tenant_id, [id]);
  const user = await getUser(deps, actor.tenant_id, id);
  if (userBefore.enabled !== enabled) {
    await audit(deps, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: enabled ? "user.enabled" : "user.disabled",
      resource_type: "user",
      resource_id: id,
      decision: "changed",
      request_id: reqId,
    });
  }
  return { user, effect };
}

export async function resetPassword(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  reqId: string,
): Promise<{ password: string; effect: IdentityEffect }> {
  await requireOwnUser(deps, actor.tenant_id, id);
  const password = generatePassword();
  await deps.admin.resetPassword(id, password);
  const effect = await applyIdentityChanges(deps, actor.tenant_id, [id]);
  await audit(deps, {
    tenant_id: actor.tenant_id,
    principal_id: actor.principal_id,
    action: "user.password_reset",
    resource_type: "user",
    resource_id: id,
    decision: "changed",
    request_id: reqId,
  });
  return { password, effect };
}

// ---------------------------------------------------------------------------
// 组
// ---------------------------------------------------------------------------

export async function listGroups(
  deps: IdentityDeps,
  tenantId: string,
  opts: { search?: string } = {},
): Promise<GroupView[]> {
  const search = opts.search?.trim().toLowerCase() || undefined;
  const groups = (await ownGroups(deps, tenantId)).filter(
    (g) => !search || g.name.toLowerCase().includes(search),
  );
  const views = await Promise.all(
    groups.map(async (g) =>
      toGroupView(g, (await listAllMembers(deps.admin, g.id)).length),
    ),
  );
  return views.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getGroup(
  deps: IdentityDeps,
  tenantId: string,
  id: string,
): Promise<GroupView> {
  const group = await requireOwnGroup(deps, tenantId, id);
  return toGroupView(group, (await listAllMembers(deps.admin, id)).length);
}

/** 本租户成员（分页在过滤之后做，total 是本租户口径） */
export async function listGroupMembers(
  deps: IdentityDeps,
  tenantId: string,
  id: string,
  opts: { search?: string; first?: number; max?: number } = {},
): Promise<{ items: UserView[]; total: number }> {
  const group = await requireOwnGroup(deps, tenantId, id);
  const [groups, all] = await Promise.all([
    ownGroups(deps, tenantId),
    listAllMembers(deps.admin, id),
  ]);
  const search = opts.search?.trim().toLowerCase() || undefined;
  const first = Math.max(opts.first ?? 0, 0);
  const max = Math.min(Math.max(opts.max ?? 20, 1), PAGE_SIZE_CAP);
  const members = all.filter(
    (m) =>
      isOwn(m, tenantId) &&
      (!search ||
        m.username.toLowerCase().includes(search) ||
        `${m.firstName ?? ""} ${m.lastName ?? ""}`
          .toLowerCase()
          .includes(search)),
  );
  return {
    items: members
      .slice(first, first + max)
      .map((m) => toUserView(m, groups, [group.id])),
    total: members.length,
  };
}

export function validateGroupName(name: string): string {
  const trimmed = name.trim();
  if (!GROUP_NAME_PATTERN.test(trimmed)) {
    throw new IdentityError(
      400,
      "组名须为 1–64 位，以字母或数字开头，仅含文字、数字及 . _ -（不含斜杠、空格）",
      "name",
    );
  }
  return trimmed;
}

export async function createGroup(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  name: string,
  reqId: string,
): Promise<GroupView> {
  const validName = validateGroupName(name);
  const id = await deps.admin.createGroup({
    name: validName,
    // 组归属写在组属性上：没有该属性的组视为无主历史组，控制台不展示、不可管理
    attributes: { kb_tenant: [actor.tenant_id] },
  });
  await audit(deps, {
    tenant_id: actor.tenant_id,
    principal_id: actor.principal_id,
    action: "group.created",
    resource_type: "group",
    resource_id: id,
    decision: "changed",
    request_id: reqId,
  });
  return toGroupView(
    {
      id,
      name: validName,
      path: `/${validName}`,
      attributes: { kb_tenant: [actor.tenant_id] },
    },
    0,
  );
}

/**
 * 改组名 = 迁移 ACL 规则 + 改 Keycloak + 成员重新登录。
 *
 * 顺序是「先 PG 后 Keycloak」：Keycloak 是事实源，它还没变时管理员重试会重新走完整
 * 流程；反过来先改 Keycloak，PG 那步一旦失败，重试会看到「名字已经改了」而跳过迁移，
 * 规则就永远迁不过去。两步之间最坏情况是成员暂时失去访问（少暴露），不会多暴露——
 * 新标识 group:<新名> 在 Keycloak 改名完成前没有任何主体能匹配。
 */
export async function renameGroup(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  name: string,
  reqId: string,
): Promise<{ group: GroupView; effect: IdentityEffect; acl_docs: number }> {
  const group = await requireOwnGroup(deps, actor.tenant_id, id);
  const validName = validateGroupName(name);
  if (group.name === validName) {
    return {
      group: await getGroup(deps, actor.tenant_id, id),
      effect: nullEffect(),
      acl_docs: 0,
    };
  }
  // 组名在 realm 内全局唯一。先确认没有别的组占用这个名字，再去动 PG——
  // 否则规则迁到 group:<新名> 之后 Keycloak 才报 409，规则就卡在指向别人的名字上
  const taken = (await deps.admin.listGroups()).some(
    (g) => g.id !== id && g.name === validName,
  );
  if (taken) throw new IdentityError(409, "同名组已存在");
  const from = normalizeGroupPath(group.path)!;
  const to = normalizeGroupPath(`/${validName}`)!;
  const { affected_docs } = await migrateGroupPrincipalInAcl(
    deps.pool,
    actor.tenant_id,
    from,
    to,
  );
  try {
    await deps.admin.updateGroup(id, { name: validName });
  } catch (err) {
    // 预检查之后仍可能撞名（并发建组）：把规则迁回去，别让成员白白失去访问
    try {
      await migrateGroupPrincipalInAcl(deps.pool, actor.tenant_id, to, from);
    } catch (undoErr) {
      warn(deps, undoErr, "identity rename: acl migration rollback failed", {
        tenant_id: actor.tenant_id,
        group_id: id,
      });
    }
    throw err;
  }
  // 成员 token 里的组路径随之改变：全体本租户成员须重新登录
  const memberIds = (await listAllMembers(deps.admin, id))
    .filter((m) => isOwn(m, actor.tenant_id))
    .map((m) => m.id);
  const effect = await applyIdentityChanges(deps, actor.tenant_id, memberIds);
  if (affected_docs > 0) {
    // 文档级规则变了：与 replaceDocumentAcl 一致，提升租户代际使查询缓存失效
    await deps.store.bumpTenantAuthzGeneration(actor.tenant_id);
  }
  const view = await getGroup(deps, actor.tenant_id, id);
  await audit(deps, {
    tenant_id: actor.tenant_id,
    principal_id: actor.principal_id,
    action: "group.updated",
    resource_type: "group",
    resource_id: id,
    decision: "changed",
    reason: `renamed;acl_docs=${affected_docs}`,
    request_id: reqId,
  });
  return { group: view, effect, acl_docs: affected_docs };
}

function nullEffect(): IdentityEffect {
  return {
    token_not_before: 0,
    principals: 0,
    sessions_revoked: 0,
    generation_bumped: 0,
  };
}

/**
 * 删除空组：清掉引用它的 ACL 规则（否则留下无人能匹配的孤儿规则），再删 Keycloak 组。
 * 顺序同样是先 PG 后 Keycloak（理由见 renameGroup）。要求组内没有任何成员——
 * 其他租户的历史成员本控制台无权移出，所以按全量成员判定。
 */
export async function deleteGroup(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  reqId: string,
): Promise<{ acl_docs: number }> {
  const group = await requireOwnGroup(deps, actor.tenant_id, id);
  const members = await listAllMembers(deps.admin, id);
  if (members.length > 0) {
    throw new IdentityError(
      409,
      "组内仍有成员，请先全部移出后再删除（含其他租户的历史成员）",
    );
  }
  const { affected_docs } = await migrateGroupPrincipalInAcl(
    deps.pool,
    actor.tenant_id,
    normalizeGroupPath(group.path)!,
    null,
  );
  await deps.admin.deleteGroup(id);
  if (affected_docs > 0) {
    await deps.store.bumpTenantAuthzGeneration(actor.tenant_id);
  }
  await audit(deps, {
    tenant_id: actor.tenant_id,
    principal_id: actor.principal_id,
    action: "group.deleted",
    resource_type: "group",
    resource_id: id,
    decision: "changed",
    reason: `acl_docs=${affected_docs}`,
    request_id: reqId,
  });
  return { acl_docs: affected_docs };
}

/**
 * 整体替换组的本租户成员集合。目标成员必须全部属于调用方租户（先全部复核再变更）。
 * 其他租户/无主的历史成员不受影响（本控制台无权移出他们）。
 */
export async function setGroupMembers(
  deps: IdentityDeps,
  actor: { tenant_id: string; principal_id: string },
  id: string,
  targetUserIds: string[],
  reqId: string,
): Promise<{
  group: GroupView;
  added: number;
  removed: number;
  effect: IdentityEffect | null;
}> {
  const group = await requireOwnGroup(deps, actor.tenant_id, id);
  const targets = [...new Set(targetUserIds)];
  for (const userId of targets) {
    await requireOwnUser(deps, actor.tenant_id, userId);
  }
  const current = (await listAllMembers(deps.admin, id))
    .filter((m) => isOwn(m, actor.tenant_id))
    .map((m) => m.id);
  const currentSet = new Set(current);
  const targetSet = new Set(targets);
  const toAdd = targets.filter((userId) => !currentSet.has(userId));
  const toRemove = current.filter((userId) => !targetSet.has(userId));

  const changed: string[] = [];
  try {
    for (const userId of toRemove) {
      await deps.admin.leaveGroup(userId, id);
      changed.push(userId);
    }
    for (const userId of toAdd) {
      await deps.admin.joinGroup(userId, id);
      changed.push(userId);
    }
  } catch (err) {
    // 中途失败：已变更的那部分成员也要立即失效旧 token，再把错误抛给调用方重试
    if (changed.length > 0) {
      try {
        await applyIdentityChanges(deps, actor.tenant_id, changed);
      } catch (fenceErr) {
        warn(
          deps,
          fenceErr,
          "identity change: fence failed after partial update",
          {
            tenant_id: actor.tenant_id,
            group_id: id,
          },
        );
      }
    }
    throw err;
  }
  const effect =
    changed.length > 0
      ? await applyIdentityChanges(deps, actor.tenant_id, changed)
      : null;
  const view = toGroupView(
    group,
    (await listAllMembers(deps.admin, id)).length,
  );
  if (changed.length > 0) {
    await audit(deps, {
      tenant_id: actor.tenant_id,
      principal_id: actor.principal_id,
      action: "group.members_changed",
      resource_type: "group",
      resource_id: id,
      decision: "changed",
      // P0-4 地基：记「哪些用户进了/出了组」——「张三何时进的 HR 组」可从审计直接回答
      reason: `+${toAdd
        .map((u) => principalIdOfUser(u).slice(0, 24))
        .join(",")} -${toRemove
        .map((u) => principalIdOfUser(u).slice(0, 24))
        .join(",")}`.slice(0, 200),
      request_id: reqId,
    });
  }
  return {
    group: view,
    added: toAdd.length,
    removed: toRemove.length,
    effect,
  };
}

/** 控制台写操作共用的 Keycloak 错误映射：固定文案，不回传 Keycloak 的 errorMessage */
export function describeAdminFailure(err: unknown): string | null {
  if (!(err instanceof KeycloakAdminError)) return null;
  switch (err.kind) {
    case "conflict":
      return "名称或邮箱已被占用";
    case "invalid":
      return err.field
        ? `提交的内容不符合规则（字段：${err.field}）`
        : "提交的内容不符合规则";
    case "unauthorized":
    case "forbidden":
    case "unavailable":
    case "not_found":
    case "rejected":
      return null;
  }
  return null;
}
