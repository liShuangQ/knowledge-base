/**
 * OpenSearch 原生 HTTP 客户端（无 SDK 依赖；DISABLE_SECURITY_PLUGIN 本地单节点）。
 * 只封装 Step 5/6 需要的原语：索引管理、别名、bulk、update/delete_by_query、
 * count、refresh、search。所有错误显式抛 OpenSearchError（fail closed）。
 */

export class OpenSearchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface OsDoc {
  _id: string;
  [field: string]: unknown;
}

export interface SearchHit {
  _id: string;
  _score: number | null;
  _source: Record<string, unknown>;
}

export class OpenSearchClient {
  private readonly base: string;

  constructor(node: string | undefined) {
    if (!node) throw new OpenSearchError("OPENSEARCH_NODE 未配置");
    // localhost → 127.0.0.1：本机 Node 会先解析到 ::1，而 podman 的端口转发在复用的
    // IPv6 连接上会堆积重复响应头，undici 抛 Headers Overflow Error（表现为偶发
    // 「fetch failed」，OS 本体零异常）。与 web healthcheck 改 127.0.0.1 同一根源。
    this.base = node.replace(/\/$/, "").replace("//localhost:", "//127.0.0.1:");
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    expectStatuses: number[] = [200],
    contentType = "application/json",
  ): Promise<Record<string, unknown>> {
    // 只读请求可安全重试一次：本机 compose 下 podman 的端口转发会悄悄断开空闲的 keep-alive
    // 连接，undici 复用旧 socket 时偶发 ECONNRESET（OS 本体零异常，curl 同请求毫秒级）。
    // 实测会让集成测试在 OS count / search 上整文件失败。写请求不重试：bulk / index 不幂等，
    // 盲目重放会写脏数据。
    const retryable =
      method === "GET" ||
      method === "HEAD" ||
      path.includes("/_count") ||
      path.includes("/_search") ||
      path.includes("/_mget");
    let lastNetworkError: unknown;
    for (let attempt = 0; attempt < (retryable ? 2 : 1); attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 300));
      }
      let res: Response;
      try {
        res = await fetch(`${this.base}${path}`, {
          method,
          headers: body === undefined ? {} : { "content-type": contentType },
          // 字符串体（NDJSON bulk）原样发送；对象体序列化为 JSON
          body:
            body === undefined
              ? undefined
              : typeof body === "string"
                ? body
                : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        lastNetworkError = err;
        continue; // 网络级失败：可重试的请求再试一次，否则走统一报错
      }
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        json = { raw: text };
      }
      if (!expectStatuses.includes(res.status)) {
        throw new OpenSearchError(
          `OpenSearch ${method} ${path} → ${res.status}: ${JSON.stringify(json).slice(0, 200)}`,
          res.status,
          json,
        );
      }
      return json;
    }
    throw new OpenSearchError(
      `OpenSearch 不可达（fail closed）: ${lastNetworkError instanceof Error ? lastNetworkError.message : String(lastNetworkError)}`,
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.request("GET", "/", undefined, [200]);
      return true;
    } catch {
      return false;
    }
  }

  async indexExists(name: string): Promise<boolean> {
    try {
      await this.request(
        "HEAD",
        `/${encodeURIComponent(name)}`,
        undefined,
        [200],
      );
      return true;
    } catch (err) {
      if (err instanceof OpenSearchError && err.status === 404) return false;
      throw err;
    }
  }

  async createIndex(
    name: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await this.request("PUT", `/${encodeURIComponent(name)}`, body, [200]);
  }

  async deleteIndex(name: string): Promise<boolean> {
    try {
      await this.request(
        "DELETE",
        `/${encodeURIComponent(name)}`,
        undefined,
        [200],
      );
      return true;
    } catch (err) {
      if (err instanceof OpenSearchError && err.status === 404) return false;
      throw err;
    }
  }

  /** 幂等挂别名（重复挂载静默成功） */
  async aliasAdd(alias: string, index: string): Promise<void> {
    await this.request(
      "POST",
      "/_aliases",
      { actions: [{ add: { index, alias } }] },
      [200],
    );
  }

  /** 摘别名 */
  async aliasRemove(alias: string, index: string): Promise<void> {
    await this.request(
      "POST",
      "/_aliases",
      { actions: [{ remove: { index, alias } }] },
      [200, 404],
    );
  }

  /** 读别名当前指向的物理索引列表 */
  async aliasIndices(alias: string): Promise<string[]> {
    try {
      const res = await this.request(
        "GET",
        `/_alias/${encodeURIComponent(alias)}`,
        undefined,
        [200],
      );
      return Object.keys(res);
    } catch (err) {
      if (err instanceof OpenSearchError && err.status === 404) return [];
      throw err;
    }
  }

  async refresh(index: string): Promise<void> {
    await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_refresh`,
      undefined,
      [200],
    );
  }

  /** bulk（NDJSON：action\nsource\n 交替）；返回带错误的项数（0 = 全成功） */
  async bulk(operations: string[]): Promise<number> {
    if (operations.length === 0) return 0;
    const res = await this.request(
      "POST",
      "/_bulk",
      operations.join("\n") + "\n",
      [200],
      "application/x-ndjson",
    );
    const items = (res["items"] as { index?: { error?: unknown } }[]) ?? [];
    let errors = 0;
    for (const it of items) {
      if (it.index?.error) errors += 1;
    }
    if (errors > 0) {
      throw new OpenSearchError(`bulk 有 ${errors} 项失败`, 200, res);
    }
    return 0;
  }

  async count(index: string, query?: Record<string, unknown>): Promise<number> {
    const res = await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_count`,
      query ? { query } : {},
      [200],
    );
    return Number(res["count"] ?? 0);
  }

  async search(
    index: string,
    body: Record<string, unknown>,
  ): Promise<{ total: number; hits: SearchHit[] }> {
    const res = await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_search`,
      body,
      [200],
    );
    const hits = res["hits"] as
      { total?: { value?: number }; hits?: SearchHit[] } | undefined;
    const total =
      typeof hits?.total === "object" && hits.total
        ? Number(hits.total.value ?? 0)
        : 0;
    return { total, hits: hits?.hits ?? [] };
  }

  /** mget（父子块扩展取回 parent 原文）；缺失项返回 null（不报错） */
  async mget(
    index: string,
    ids: string[],
  ): Promise<(Record<string, unknown> | null)[]> {
    if (ids.length === 0) return [];
    const res = await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_mget`,
      { ids },
      [200],
    );
    const docs =
      (res["docs"] as
        { found?: boolean; _source?: Record<string, unknown> }[] | undefined) ??
      [];
    return docs.map((d) => (d.found ? (d._source ?? null) : null));
  }

  async updateByQuery(
    index: string,
    query: Record<string, unknown>,
    script: Record<string, unknown>,
  ): Promise<number> {
    const res = await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_update_by_query?refresh=true&conflicts=proceed`,
      { query, script },
      [200],
    );
    return Number(res["updated"] ?? 0);
  }

  async deleteByQuery(
    index: string,
    query: Record<string, unknown>,
  ): Promise<number> {
    const res = await this.request(
      "POST",
      `/${encodeURIComponent(index)}/_delete_by_query?refresh=true&conflicts=proceed`,
      { query },
      [200],
    );
    return Number(res["deleted"] ?? 0);
  }
}

/** 物理索引名：kb-chunks-gen-<指纹8>-<序号>（冒号在 OS 索引名中非法） */
export function physicalIndexName(generationId: string): string {
  return `kb-chunks-${generationId.replace(/:/g, "-")}`;
}
