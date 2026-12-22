import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KbClient, type KbApiError } from "../src/client.js";
import { createKbServer } from "../src/server.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("KbClient", () => {
  it("使用 access token 调用 /query，并透传筛选字段", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(url), init });
      return jsonResponse({
        query_id: "q:1",
        mode: "answer",
        answer: "650 元",
        claims: [],
        evidence: [],
      });
    }) as typeof fetch;
    const client = new KbClient({
      apiUrl: "http://api.test/",
      accessToken: "tok-1",
      fetchImpl,
    });
    const res = await client.ask({
      question: "一线城市住宿上限",
      space_id: "sp-a",
      authority_level: "official",
    });
    expect(res["answer"]).toBe("650 元");
    expect(calls[0]!.url).toBe("http://api.test/query");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(
      (calls[0]!.init?.headers as Record<string, string>)["authorization"],
    ).toBe("Bearer tok-1");
    expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({
      question: "一线城市住宿上限",
      space_id: "sp-a",
      authority_level: "official",
    });
  });

  it("401 时用用户名/密码刷新 token 并重试一次", async () => {
    let tokenCalls = 0;
    let apiCalls = 0;
    const fetchImpl = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      if (u.includes("/protocol/openid-connect/token")) {
        tokenCalls += 1;
        return jsonResponse({ access_token: `t${tokenCalls}` });
      }
      apiCalls += 1;
      const auth = (init?.headers as Record<string, string>)["authorization"];
      if (apiCalls === 1)
        return jsonResponse({ error: { message: "expired" } }, 401);
      expect(auth).toBe("Bearer t2");
      return jsonResponse({ tenant_id: "tenant:a" });
    }) as typeof fetch;
    const client = new KbClient({
      apiUrl: "http://api.test",
      username: "alice",
      password: "pw",
      keycloakUrl: "http://kc.test",
      keycloakRealm: "kb-local",
      fetchImpl,
    });
    const me = await client.me();
    expect(me["tenant_id"]).toBe("tenant:a");
    expect(tokenCalls).toBe(2);
    expect(apiCalls).toBe(2);
  });

  it("addNote 以 multipart 上传 Markdown 并清理文件名", async () => {
    let captured: RequestInit | undefined;
    const fetchImpl = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      captured = init;
      return jsonResponse(
        { doc_id: "doc:note-1", version_id: "ver:1", status: "quarantined" },
        201,
      );
    }) as typeof fetch;
    const client = new KbClient({
      apiUrl: "http://api.test",
      accessToken: "tok",
      fetchImpl,
    });
    const res = await client.addNote({
      title: "我的/笔记",
      content: "# 笔记\n内容",
      doc_id: "doc:note-1",
      space_id: "sp-a",
    });
    expect(res["doc_id"]).toBe("doc:note-1");
    expect(captured?.body).toBeInstanceOf(FormData);
    const fd = captured!.body as FormData;
    expect(fd.get("doc_id")).toBe("doc:note-1");
    expect(fd.get("space_id")).toBe("sp-a");
    const file = fd.get("file") as File;
    expect(file.name).toBe("我的_笔记.md");
    expect(await file.text()).toContain("# 笔记");
  });

  it("API 错误映射为 KbApiError（保留状态码与业务消息）", async () => {
    const fetchImpl = (async () =>
      jsonResponse(
        { error: { message: "无权访问该资源" } },
        403,
      )) as typeof fetch;
    const client = new KbClient({
      apiUrl: "http://api.test",
      accessToken: "tok",
      fetchImpl,
    });
    await expect(client.ask({ question: "测试问题" })).rejects.toMatchObject({
      name: "KbApiError",
      status: 403,
      message: "无权访问该资源",
    } satisfies Partial<KbApiError>);
  });
});

describe("MCP Server（InMemoryTransport）", () => {
  it("注册工具并可通过 MCP 协议调用 kb_ask", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        query_id: "q:1",
        answer_hash: "a".repeat(64),
        mode: "answer",
        answer: "一线城市每晚上限 650 元。",
        claims: [],
        gaps: [],
        conflicts: [],
        evidence: [],
        meta: { route: "semantic" },
      })) as typeof fetch;
    const kb = new KbClient({
      apiUrl: "http://api.test",
      accessToken: "tok",
      fetchImpl,
    });
    const server = createKbServer(kb);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcp = new Client({ name: "kb-test", version: "0.1.0" });
    await mcp.connect(clientTransport);
    try {
      const tools = await mcp.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          "kb_ask",
          "kb_search_documents",
          "kb_list_spaces",
          "kb_whoami",
          "kb_feedback",
          "kb_triage_feedback",
          "kb_add_note",
        ]),
      );
      const result = await mcp.callTool({
        name: "kb_ask",
        arguments: { question: "一线城市住宿上限", space_id: "sp-a" },
      });
      const content = result.content as { type: string; text: string }[];
      expect(content[0]!.text).toContain("650");
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});
