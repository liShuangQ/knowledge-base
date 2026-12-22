/**
 * 知识库 HTTP 客户端（MCP 与 API 之间的薄适配层）。
 * - 复用现有用户身份：优先 KB_ACCESS_TOKEN；也可用 KB_USERNAME/KB_PASSWORD
 *   走 Keycloak 密码模式获取并在 401 时刷新（仅本地/受控环境建议）。
 * - 所有授权、PDP、引用校验、限流都在 API 侧执行；MCP 不绕过后端安全边界。
 */

export class KbApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "KbApiError";
  }
}

export interface KbClientOptions {
  apiUrl: string;
  accessToken?: string;
  keycloakUrl?: string;
  keycloakRealm?: string;
  username?: string;
  password?: string;
  fetchImpl?: typeof fetch;
}

export interface KbQueryInput {
  question: string;
  as_of?: string;
  domain?: string;
  space_id?: string;
  tags?: string[];
  source_type?: string;
  authority_level?: "normal" | "official" | "authoritative";
  strategy?: "auto" | "keyword" | "semantic";
  include_wiki?: boolean;
}

export interface KbFeedbackInput {
  query_id: string;
  answer_hash: string;
  evidence_ids?: string[];
  feedback_type: "helpful" | "not_helpful" | "outdated";
  question_summary?: string;
}

export interface KbTriageInput {
  action: "resolve" | "dismiss" | "promote_to_eval";
  note?: string;
  case?: Record<string, unknown>;
}

export interface KbNoteInput {
  title: string;
  content: string;
  doc_id?: string;
  space_id?: string;
}

function safeFilename(title: string): string {
  const stem = title
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return `${stem || "note"}.md`;
}

export class KbClient {
  private readonly apiUrl: string;
  private readonly fetchImpl: typeof fetch;
  private token?: string;

  constructor(private readonly opts: KbClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.token = opts.accessToken;
  }

  private async fetchToken(): Promise<string> {
    const { username, password, keycloakUrl, keycloakRealm } = this.opts;
    if (!username || !password) {
      throw new KbApiError(
        401,
        "缺少有效凭证：请设置 KB_ACCESS_TOKEN，或设置 KB_USERNAME/KB_PASSWORD（本地 Keycloak）",
      );
    }
    const base = (keycloakUrl ?? "http://localhost:8081").replace(/\/$/, "");
    const realm = keycloakRealm ?? "kb-local";
    const res = await this.fetchImpl(
      `${base}/realms/${realm}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          client_id: "kb-test",
          username,
          password,
        }),
      },
    );
    const text = await res.text();
    if (!res.ok) {
      throw new KbApiError(
        res.status,
        `获取用户 token 失败（HTTP ${res.status}）`,
      );
    }
    const json = JSON.parse(text) as { access_token?: string };
    if (!json.access_token) {
      throw new KbApiError(500, "Keycloak token 响应缺少 access_token");
    }
    this.token = json.access_token;
    return this.token;
  }

  private async getToken(force = false): Promise<string> {
    if (!force && this.token) return this.token;
    if (!force && this.opts.accessToken) {
      this.token = this.opts.accessToken;
      return this.token;
    }
    return this.fetchToken();
  }

  private async request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    retryOn401 = true,
  ): Promise<T> {
    const token = await this.getToken();
    const res = await this.fetchImpl(`${this.apiUrl}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (
      res.status === 401 &&
      retryOn401 &&
      this.opts.username &&
      this.opts.password
    ) {
      await this.getToken(true);
      return this.request<T>(method, pathname, body, false);
    }
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message =
        (data as { error?: { message?: string } } | undefined)?.error
          ?.message ?? `知识库 API 返回 HTTP ${res.status}`;
      throw new KbApiError(res.status, message, data);
    }
    return data as T;
  }

  async me(): Promise<Record<string, unknown>> {
    return this.request("GET", "/me");
  }

  async listSpaces(): Promise<Record<string, unknown>> {
    return this.request("GET", "/spaces");
  }

  async ask(input: KbQueryInput): Promise<Record<string, unknown>> {
    return this.request("POST", "/query", input);
  }

  async searchDocuments(input: {
    q: string;
    space_id?: string;
    domain?: string;
    tag?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ q: input.q });
    if (input.space_id) qs.set("space_id", input.space_id);
    if (input.domain) qs.set("domain", input.domain);
    if (input.tag) qs.set("tag", input.tag);
    if (input.limit) qs.set("limit", String(input.limit));
    return this.request("GET", `/documents/search?${qs.toString()}`);
  }

  async submitFeedback(
    input: KbFeedbackInput,
  ): Promise<Record<string, unknown>> {
    return this.request("POST", "/feedback", input);
  }

  async triageFeedback(
    feedbackId: string,
    input: KbTriageInput,
  ): Promise<Record<string, unknown>> {
    return this.request(
      "POST",
      `/admin/feedback/${encodeURIComponent(feedbackId)}/triage`,
      input,
    );
  }

  /**
   * 个人知识笔记：以 Markdown 上传到知识库（默认空间/指定空间）。
   * 上传服务会自动给创建者授予 owner allow，因此默认就是“仅自己可见”的个人知识；
   * 若指定了可见空间，则按空间权限继承。
   */
  async addNote(input: KbNoteInput): Promise<Record<string, unknown>> {
    const token = await this.getToken();
    const fd = new FormData();
    if (input.doc_id) fd.set("doc_id", input.doc_id);
    if (input.space_id) fd.set("space_id", input.space_id);
    fd.set(
      "file",
      new Blob([input.content], { type: "text/markdown" }),
      safeFilename(input.title),
    );
    const res = await this.fetchImpl(`${this.apiUrl}/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: fd,
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message =
        (data as { error?: { message?: string } } | undefined)?.error
          ?.message ?? `上传笔记失败（HTTP ${res.status}）`;
      throw new KbApiError(res.status, message, data);
    }
    return data as Record<string, unknown>;
  }
}
