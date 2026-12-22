/**
 * Keycloak 管理接口客户端（产品化 P0-1，ADR-0006 §2）。
 *
 * 用专用机密客户端 kb-identity-mgmt 的服务账号（client_credentials，用户/组管理 + kc-admin-api）
 * 管理用户与组。Keycloak 是用户与组的唯一事实源，本客户端是 API 通往它的唯一通道。
 *
 * 权限纪律：
 * - 服务账号在 realm 内**读写不分公司**（实测能读到任意租户的用户、能写 kb_roles），
 *   所以租户归属与可写字段全部由调用方 identityService 复核和构造，本层不做判断也不放行；
 * - 不把 Keycloak 的 errorMessage 回传给上层——它可能回显调用方提交的值（姓名/邮箱）；
 *   只透出稳定的原因类别和字段名。
 *
 * 已实测的 Keycloak 行为（26.0.7 基线 / 26.8.4 复核；26.8.4 起 Admin REST 要求
 * 服务账号携带 kc-admin-api audience，realm 模板已补该默认 scope 及查询角色）：
 * - 建用户/组建返回 201 空体，id 在 Location 头；
 * - 用户 PUT 只带部分字段不会清掉其它字段和属性；组 PUT 必须带 name；
 * - 用户列表支持 q=属性:值 过滤并与 search 叠加；组成员端点的 q 被静默忽略，
 *   且只有 briefRepresentation=false 时成员才带 attributes——调用方需自行过滤；
 * - 会话注销是 POST /users/{id}/logout；DELETE 形式返回 404 且不注销任何会话。
 */
import { assertEgressAllowed, EgressDeniedError } from "@kb/policy";
import { loadEnvFile } from "./env.js";

export const IDENTITY_CLIENT_ID = "kb-identity-mgmt";

const REQUEST_TIMEOUT_MS = 10_000;
/** 提前换 token 的余量：缓存 token 剩余寿命低于此值即现签 */
const TOKEN_REFRESH_MARGIN_MS = 30_000;

export interface KeycloakAdminConfig {
  /** Keycloak 根地址（不含 /realms/...）；容器内为 http://keycloak:8080 */
  baseUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
}

export type KeycloakAdminFailure =
  | "unavailable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "invalid"
  | "rejected";

export class KeycloakAdminError extends Error {
  constructor(
    public readonly kind: KeycloakAdminFailure,
    public readonly status: number,
    message: string,
    /** Keycloak 指出的不合格字段名（仅 400 且响应带 field 时） */
    public readonly field?: string,
  ) {
    super(message);
    this.name = "KeycloakAdminError";
  }
}

/** 身份管理通道的就绪状态：未配置或出网被拒时为 error，身份管理端点整体 503 */
export type IdentityChannel =
  | { client: KeycloakAdminClient; error?: undefined }
  | { client?: undefined; error: string };

/**
 * 从环境解析身份管理通道。未配置密钥 → 通道关闭（不抛错：既有读写链路不依赖它）。
 * 管理接口地址同样受出网白名单约束——这条通道携带姓名/邮箱与服务账号密钥，
 * 指向未授权的公网主机时 fail closed。
 */
export function identityChannelFromEnv(): IdentityChannel {
  loadEnvFile();
  const secret = process.env["KEYCLOAK_IDENTITY_CLIENT_SECRET"];
  if (!secret) {
    return { error: "KEYCLOAK_IDENTITY_CLIENT_SECRET 未设置" };
  }
  const realm = process.env["KEYCLOAK_REALM"] ?? "kb-local";
  const baseUrl = (
    process.env["KEYCLOAK_ADMIN_URL"] ??
    process.env["KEYCLOAK_URL"] ??
    "http://localhost:8081"
  ).replace(/\/+$/, "");
  try {
    assertEgressAllowed(baseUrl);
  } catch (err) {
    if (err instanceof EgressDeniedError) {
      return { error: `身份管理接口地址未通过出网白名单：${err.host}` };
    }
    throw err;
  }
  return {
    client: new KeycloakAdminClient({
      baseUrl,
      realm,
      clientId: IDENTITY_CLIENT_ID,
      clientSecret: secret,
    }),
  };
}

/** Keycloak 用户表示（本模块用到的字段子集；attributes 的值恒为数组） */
export interface KcUser {
  id: string;
  username: string;
  enabled: boolean;
  firstName?: string;
  lastName?: string;
  email?: string;
  createdTimestamp?: number;
  attributes?: Record<string, string[]>;
}

/** Keycloak 顶层组表示（本模块用到的字段子集） */
export interface KcGroup {
  id: string;
  name: string;
  /** 顶层组固定为 /<name>；token 的 groups 声明即此路径 */
  path: string;
  attributes?: Record<string, string[]>;
}

interface HttpResult<T> {
  status: number;
  json: T | null;
  location: string | null;
}

async function parseJson(text: string): Promise<unknown> {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export class KeycloakAdminClient {
  private token: { value: string; expiresAt: number; iat: number } | null =
    null;

  constructor(private readonly cfg: KeycloakAdminConfig) {}

  private adminUrl(path: string): string {
    return `${this.cfg.baseUrl}/admin/realms/${this.cfg.realm}${path}`;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new KeycloakAdminError("unavailable", 0, "身份管理服务不可达");
    }
  }

  /**
   * 服务账号 token。force=true 跳过并替换缓存（缓存 token 失效后的自愈重试、
   * 读取签发时钟都需要现签一枚）。
   */
  private async serviceToken(
    force: boolean,
  ): Promise<{ value: string; iat: number }> {
    const cached = this.token;
    if (
      !force &&
      cached &&
      cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()
    ) {
      return { value: cached.value, iat: cached.iat };
    }
    const res = await this.send(
      `${this.cfg.baseUrl}/realms/${this.cfg.realm}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
        }),
      },
    );
    if (!res.ok) {
      // 400/401：密钥不对或 realm 已重导（服务账号不存在）——都是凭据问题
      throw new KeycloakAdminError(
        res.status === 400 || res.status === 401
          ? "unauthorized"
          : "unavailable",
        res.status,
        "身份管理服务账号换取令牌失败",
      );
    }
    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    const iat = issuedAtOf(json.access_token);
    if (iat === null) {
      throw new KeycloakAdminError(
        "unavailable",
        res.status,
        "身份管理服务返回的令牌缺少签发时刻",
      );
    }
    this.token = {
      value: json.access_token!,
      expiresAt: Date.now() + (json.expires_in ?? 60) * 1000,
      iat,
    };
    return { value: this.token.value, iat };
  }

  /**
   * 签发时钟读数（epoch 秒）：现签一枚服务账号 token，取其 iat。
   * 用途是身份变更栅栏（ADR-0006 §4）——栅栏必须与被检 token 的 iat 同源比对，
   * 所以不能取本机时钟。只解 payload 不验签：这枚 token 是刚从 Keycloak 取回的。
   */
  async issuerNow(): Promise<number> {
    return (await this.serviceToken(true)).iat;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<HttpResult<T>> {
    let force = false;
    for (;;) {
      const token = await this.serviceToken(force);
      const res = await this.send(this.adminUrl(path), {
        method,
        headers: {
          authorization: `Bearer ${token.value}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = (await parseJson(await res.text())) as T | null;
      if (res.status === 401 && !force) {
        // 缓存 token 已失效（如 realm 重导后服务账号重置）→ 现签一枚重试一次
        force = true;
        continue;
      }
      return {
        status: res.status,
        json,
        location: res.headers.get("location"),
      };
    }
  }

  /** 把 Keycloak 的非 2xx 响应转成错误（不回传 errorMessage） */
  private fail(status: number, json: unknown): KeycloakAdminError {
    const body = (json ?? {}) as { field?: unknown };
    const field =
      typeof body.field === "string" && /^[A-Za-z_]{1,64}$/.test(body.field)
        ? body.field
        : undefined;
    if (status === 400)
      return new KeycloakAdminError(
        "invalid",
        status,
        "Keycloak 拒绝了请求内容",
        field,
      );
    if (status === 401)
      return new KeycloakAdminError(
        "unauthorized",
        status,
        "身份管理服务账号未授权",
      );
    if (status === 403)
      return new KeycloakAdminError(
        "forbidden",
        status,
        "身份管理服务账号权限不足",
      );
    if (status === 404)
      return new KeycloakAdminError("not_found", status, "对象不存在");
    if (status === 409)
      return new KeycloakAdminError("conflict", status, "对象已存在");
    return new KeycloakAdminError(
      status >= 500 ? "unavailable" : "rejected",
      status,
      status >= 500 ? "身份管理服务内部错误" : "请求被 Keycloak 拒绝",
    );
  }

  private expect<T>(result: HttpResult<T>, ...okStatuses: number[]): T | null {
    if (!okStatuses.includes(result.status)) {
      throw this.fail(result.status, result.json);
    }
    return result.json;
  }

  /** 新建对象的 id：取 Location 头的最后一段 */
  private idFrom(result: HttpResult<unknown>): string {
    const id = result.location?.split("/").pop() ?? "";
    if (!id) {
      throw new KeycloakAdminError(
        "unavailable",
        result.status,
        "Keycloak 未返回新建对象的 id",
      );
    }
    return id;
  }

  // ---- 用户 ----

  /**
   * 按租户属性分页列用户（Keycloak 按用户名升序，分页稳定）。
   * q=kb_tenant:<tenant> 只是 Keycloak 侧的预过滤——归属仍须由调用方逐条复核。
   */
  async listUsersByTenant(
    tenantId: string,
    opts: { search?: string; first: number; max: number },
  ): Promise<KcUser[]> {
    const query = new URLSearchParams({
      q: `kb_tenant:${tenantId}`,
      briefRepresentation: "false",
      first: String(opts.first),
      max: String(opts.max),
    });
    if (opts.search) query.set("search", opts.search);
    return (
      this.expect(
        await this.request<KcUser[]>("GET", `/users?${query.toString()}`),
        200,
      ) ?? []
    );
  }

  async countUsersByTenant(
    tenantId: string,
    opts: { search?: string } = {},
  ): Promise<number> {
    const query = new URLSearchParams({ q: `kb_tenant:${tenantId}` });
    if (opts.search) query.set("search", opts.search);
    const count = this.expect(
      await this.request<number>("GET", `/users/count?${query.toString()}`),
      200,
    );
    return Number(count ?? 0);
  }

  /** 取单个用户；不存在返回 null。服务账号读得到任意租户的用户，归属由调用方复核 */
  async getUser(id: string): Promise<KcUser | null> {
    const result = await this.request<KcUser>(
      "GET",
      `/users/${encodeURIComponent(id)}`,
    );
    return result.status === 404 ? null : this.expect(result, 200);
  }

  /** 建用户；attributes 与 credentials 由调用方构造（本层不接受来自请求的任意属性） */
  async createUser(rep: {
    username: string;
    enabled: boolean;
    firstName: string;
    lastName: string;
    email: string;
    attributes: Record<string, string[]>;
    credentials: Array<{ type: "password"; value: string; temporary: boolean }>;
  }): Promise<string> {
    const result = await this.request<unknown>("POST", "/users", rep);
    this.expect(result, 201);
    return this.idFrom(result);
  }

  /** 部分更新：未给出的字段（含 attributes）保持不变 */
  async updateUser(
    id: string,
    rep: {
      firstName?: string;
      lastName?: string;
      email?: string;
      enabled?: boolean;
    },
  ): Promise<void> {
    const uid = encodeURIComponent(id);
    this.expect(await this.request("PUT", `/users/${uid}`, rep), 204);
  }

  /** 删除用户。仅用于建用户后半途失败时的补偿（控制台不提供硬删除，ADR-0006 §7） */
  async deleteUser(id: string): Promise<void> {
    this.expect(
      await this.request("DELETE", `/users/${encodeURIComponent(id)}`),
      204,
    );
  }

  async resetPassword(id: string, password: string): Promise<void> {
    this.expect(
      await this.request(
        "PUT",
        `/users/${encodeURIComponent(id)}/reset-password`,
        { type: "password", value: password, temporary: false },
      ),
      204,
    );
  }

  /** 使该用户全部会话失效（refresh token 作废）。必须是 POST：DELETE 形式不注销任何会话 */
  async logoutUser(id: string): Promise<void> {
    this.expect(
      await this.request("POST", `/users/${encodeURIComponent(id)}/logout`),
      204,
    );
  }

  /** 用户所属的组（含其它租户/无主的历史组，调用方按归属过滤） */
  async listUserGroups(id: string): Promise<KcGroup[]> {
    return (
      this.expect(
        await this.request<KcGroup[]>(
          "GET",
          `/users/${encodeURIComponent(id)}/groups`,
        ),
        200,
      ) ?? []
    );
  }

  async joinGroup(userId: string, groupId: string): Promise<void> {
    this.expect(
      await this.request(
        "PUT",
        `/users/${encodeURIComponent(userId)}/groups/${encodeURIComponent(groupId)}`,
      ),
      204,
    );
  }

  async leaveGroup(userId: string, groupId: string): Promise<void> {
    this.expect(
      await this.request(
        "DELETE",
        `/users/${encodeURIComponent(userId)}/groups/${encodeURIComponent(groupId)}`,
      ),
      204,
    );
  }

  // ---- 组 ----

  /** 全部顶层组（带属性）。组在 realm 内全局唯一，数量有限，一次取全 */
  async listGroups(): Promise<KcGroup[]> {
    return (
      this.expect(
        await this.request<KcGroup[]>(
          "GET",
          "/groups?briefRepresentation=false",
        ),
        200,
      ) ?? []
    );
  }

  async getGroup(id: string): Promise<KcGroup | null> {
    const result = await this.request<KcGroup>(
      "GET",
      `/groups/${encodeURIComponent(id)}`,
    );
    return result.status === 404 ? null : this.expect(result, 200);
  }

  async createGroup(rep: {
    name: string;
    attributes: Record<string, string[]>;
  }): Promise<string> {
    const result = await this.request<unknown>("POST", "/groups", rep);
    this.expect(result, 201);
    return this.idFrom(result);
  }

  /** 组 PUT 必须带 name（只带属性会被 400 拒绝） */
  async updateGroup(id: string, rep: { name: string }): Promise<void> {
    this.expect(
      await this.request("PUT", `/groups/${encodeURIComponent(id)}`, rep),
      204,
    );
  }

  async deleteGroup(id: string): Promise<void> {
    this.expect(
      await this.request("DELETE", `/groups/${encodeURIComponent(id)}`),
      204,
    );
  }

  /**
   * 组成员（按 id 升序分页稳定）。该端点会忽略 q 参数，返回全部成员——
   * 过滤只能由调用方做；每条自带 attributes，无需逐个再查。
   */
  async listGroupMembers(
    groupId: string,
    opts: { first: number; max: number },
  ): Promise<KcUser[]> {
    // 必须取完整表示：简略表示不带 attributes，调用方就无法按租户复核成员归属
    const query = new URLSearchParams({
      briefRepresentation: "false",
      first: String(opts.first),
      max: String(opts.max),
    });
    return (
      this.expect(
        await this.request<KcUser[]>(
          "GET",
          `/groups/${encodeURIComponent(groupId)}/members?${query.toString()}`,
        ),
        200,
      ) ?? []
    );
  }
}

/** 从 JWT 取 iat（epoch 秒）；缺失或非法返回 null。只解 payload，不验签 */
function issuedAtOf(token: string | undefined): number | null {
  if (!token) return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(part, "base64url").toString("utf8"),
    ) as { iat?: unknown };
    return typeof payload.iat === "number" && Number.isFinite(payload.iat)
      ? payload.iat
      : null;
  } catch {
    return null;
  }
}
