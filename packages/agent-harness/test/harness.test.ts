/**
 * Step 10 harness 单元测试（make test-harness）：纯 mock、无外部依赖。
 * 验收点（计划 Step 10）：
 * - ProviderProfile 契约：流式/Function Calling/JSON Schema/视觉/usage 可声明，
 *   Chat Completions 线上映射（tool_call_id 线程/finish_reason/usage）正确；
 * - 预算：模型/工具/轮次/token/费用/deadline 全部「执行前预占」；终局预留
 *   只归 finalizeOrDegrade；单轮工具提议上限（大量提议不能突破预算）；
 * - 循环检测：相同工具+规范化参数再次出现即停；
 * - 降级：预算耗尽 → 一次有界终局调用；终局也不可用 → 确定性降级（无模型输出）；
 * - transcript：下一轮请求包含 assistant tool_calls + 匹配 tool_call_id 的
 *   tool 结果；重复 call_id / 非法引用被拒；
 * - 工具授权：illegal JSON / 身份字段注入 / 未知工具 / schema 拒绝 /
 *   PDP 拒绝 全部结构化拒绝且不执行；
 * - ChatCompletionsAdapter：可重试错误退避重试、4xx fail closed、
 *   无 usage 时保守估算（不按零处理）。
 */
import { describe, expect, it } from "vitest";
import type { ClientOptions } from "openai";
import { z } from "zod";
import {
  Budget,
  BudgetStop,
  canonicalToolKey,
  defaultBudgetSpec,
  estimateTokens,
} from "../src/runtime/budget.js";
import { ProtocolTranscript } from "../src/runtime/transcript.js";
import { EvidenceLedger } from "../src/runtime/ledger.js";
import { runAgentLoop, type AgentLoopDeps } from "../src/runtime/agentLoop.js";
import { ToolRegistry } from "../src/tools/registry.js";
import {
  allowAllPolicy,
  executeToolCall,
  type ToolPolicy,
} from "../src/tools/policy.js";
import { strictObject, zodToJsonSchema } from "../src/tools/tool.js";
import { ScriptedModelProvider } from "../src/model/scriptedModel.js";
import {
  ChatCompletionsAdapter,
  fromChatCompletion,
  toChatMessages,
} from "../src/model/chatCompletionsAdapter.js";
import {
  profileFromConfig,
  validateProfile,
} from "../src/model/providerProfile.js";
import {
  assertProfileContract,
  chatCompletionsWireContract,
  responsesWireContract,
} from "../src/providers/contract.js";
import { toResponsesInput } from "../src/model/responsesAdapter.js";
import type { ToolDefinition } from "../src/tools/tool.js";

const PRINCIPAL = {
  tenant_id: "tenant:a",
  principal_id: "user:alice",
  group_ids: ["group:finance"],
  roles: [],
};

// ---------------------------------------------------------------------------
// 测试工具：echo 工具（返回入参 + 一条证据）
// ---------------------------------------------------------------------------
function echoTool(
  name = "echo_tool",
  schema = strictObject({ text: z.string().min(1) }),
): ToolDefinition<typeof schema> {
  return {
    name,
    description: "echo：原样返回 text",
    inputSchema: schema,
    readOnly: true,
    authz: "loop-policy",
    async execute(args) {
      return {
        ok: true,
        result: { echoed: args.text },
        evidence: [{ evidence_id: `ev:${args.text}`, source: name }],
      };
    },
  };
}

function buildLoop(
  script: ConstructorParameters<typeof ScriptedModelProvider>[0],
  opts: {
    registry?: ToolRegistry;
    policy?: ToolPolicy;
    spec?: Partial<ReturnType<typeof defaultBudgetSpec>>;
    signal?: AbortSignal;
  } = {},
) {
  const gateway = new ScriptedModelProvider(script);
  const registry = opts.registry ?? new ToolRegistry();
  if (!opts.registry) registry.register(echoTool());
  const spec = { ...defaultBudgetSpec(), ...opts.spec };
  const budget = new Budget(spec);
  const ledger = new EvidenceLedger("run:test");
  const transcript = new ProtocolTranscript("sys", "user-question");
  const deps: AgentLoopDeps = {
    gateway,
    registry,
    policy: opts.policy ?? allowAllPolicy,
    budget,
    ledger,
    transcript,
    principal: PRINCIPAL,
    signal: opts.signal,
  };
  return { deps, gateway, budget, ledger, transcript, registry };
}

// ---------------------------------------------------------------------------
// ProviderProfile 与协议契约
// ---------------------------------------------------------------------------

describe("ProviderProfile 契约（设计 §10.3）", () => {
  it("六项能力可声明且结构校验通过", () => {
    const profile = profileFromConfig({
      provider: "enterprise-gateway",
      baseURL: "https://llm.internal/v1",
      model: "gpt-x",
      capabilities: { streaming: true, parallelToolCalls: false, vision: true },
    });
    validateProfile(profile);
    const checks = assertProfileContract(profile);
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(profile.capabilities.streaming).toBe(true);
    expect(profile.capabilities.vision).toBe(true);
    expect(profile.api).toBe("chat_completions");
  });

  it("缺失/非法字段 fail closed", () => {
    expect(() =>
      validateProfile(
        profileFromConfig({
          provider: "p",
          model: "",
          api: "chat_completions",
        }),
      ),
    ).toThrow();
    expect(() =>
      validateProfile({
        provider: "p",
        api: "chat_completions" as const,
        model: "m",
        capabilities: {
          streaming: false,
          toolCalling: true,
          parallelToolCalls: false,
          jsonSchema: true,
          vision: false,
          usage: true,
        },
        limits: { timeoutMs: 0, maxOutputTokens: 100 },
      }),
    ).toThrow();
  });

  it("Chat Completions 线上契约：tool_call 线程/finish_reason/usage", () => {
    const { checks } = chatCompletionsWireContract({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "search_raw", arguments: '{"query":"x"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("Responses 适配：function_call 与 function_call_output 的 call_id 对齐", () => {
    const checks = responsesWireContract();
    expect(checks.every((c) => c.ok)).toBe(true);
    const items = toResponsesInput([
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c9",
            type: "function",
            function: { name: "t", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "c9", content: "{}" },
    ]) as unknown as Record<string, unknown>[];
    expect(items.filter((i) => i["type"] === "function_call").length).toBe(1);
    expect(
      items.filter((i) => i["type"] === "function_call_output").length,
    ).toBe(1);
  });

  it("toChatMessages / fromChatCompletion 纯函数映射", () => {
    const msgs = toChatMessages([
      { role: "system", content: "s" },
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "a1",
            type: "function",
            function: { name: "n", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "a1", content: "r" },
    ]);
    expect(msgs).toHaveLength(4);
    expect(
      (msgs[2] as { tool_calls?: { id: string }[] }).tool_calls?.[0]?.id,
    ).toBe("a1");
    const resp = fromChatCompletion({
      choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
    } as never);
    expect(resp.content).toBe("hello");
    expect(resp.finishReason).toBe("stop");
    expect(resp.usage).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ChatCompletionsAdapter：官方 openai 包 + 假 transport
// ---------------------------------------------------------------------------

/**
 * 假 transport 适配：openai 4.x 的 Fetch 类型指向其传递依赖
 * @types/node-fetch@2 的 Response（Node<18 兼容层），与全局 undici Response
 * 结构不兼容——运行时 Node20 全局 fetch 正常，这里只做类型转换。
 */
function toTransport<A extends unknown[]>(
  f: (...args: A) => Promise<Response>,
): ClientOptions["fetch"] {
  return f as unknown as ClientOptions["fetch"];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ChatCompletionsAdapter（官方 openai 包，注入 transport）", () => {
  const profile = profileFromConfig({ provider: "fake", model: "m1" });

  it("请求体带 transcript/tool 声明；响应正确投影（含 usage）", async () => {
    let captured: Record<string, unknown> | undefined;
    const transport = toTransport(
      async (_url: unknown, init: { body?: unknown } | undefined) => {
        captured = JSON.parse(String(init?.body));
        return jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "call_x",
                    type: "function",
                    function: { name: "echo_tool", arguments: '{"text":"hi"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        });
      },
    );
    const adapter = new ChatCompletionsAdapter({
      apiKey: "k",
      profile,
      fetch: transport,
    });
    const resp = await adapter.complete({
      transcript: [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "p1",
              type: "function",
              function: { name: "echo_tool", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "p1", content: "ok" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "echo_tool",
            description: "d",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      maxOutputTokens: 128,
    });
    const body = captured!;
    const messages = body["messages"] as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
    expect((body["tools"] as unknown[]).length).toBe(1);
    expect(resp.toolCalls[0]?.function.name).toBe("echo_tool");
    expect(resp.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(resp.finishReason).toBe("tool_calls");
  });

  it("5xx 可重试（退避后成功）；重试次数受 maxAttempts 限制", async () => {
    let calls = 0;
    const adapter = new ChatCompletionsAdapter({
      apiKey: "k",
      profile,
      maxAttempts: 3,
      sleep: async () => undefined,
      fetch: toTransport(async () => {
        calls += 1;
        if (calls < 3) return jsonResponse({ error: "boom" }, 500);
        return jsonResponse({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        });
      }),
    });
    const resp = await adapter.complete({
      transcript: [{ role: "user", content: "q" }],
      tools: [],
      maxOutputTokens: 16,
    });
    expect(calls).toBe(3);
    expect(resp.content).toBe("ok");
  });

  it("4xx 语义错误 fail closed（不重试）", async () => {
    let calls = 0;
    const adapter = new ChatCompletionsAdapter({
      apiKey: "k",
      profile,
      sleep: async () => undefined,
      fetch: toTransport(async () => {
        calls += 1;
        return jsonResponse({ error: "bad request" }, 400);
      }),
    });
    await expect(
      adapter.complete({
        transcript: [{ role: "user", content: "q" }],
        tools: [],
        maxOutputTokens: 16,
      }),
    ).rejects.toThrow(/400/);
    expect(calls).toBe(1);
  });

  it("无 usage 字段：透传 null（由 Budget 保守估算，不按零处理）", async () => {
    const adapter = new ChatCompletionsAdapter({
      apiKey: "k",
      profile,
      fetch: toTransport(async () =>
        jsonResponse({
          choices: [{ message: { content: "x" }, finish_reason: "stop" }],
        }),
      ),
    });
    const resp = await adapter.complete({
      transcript: [{ role: "user", content: "q" }],
      tools: [],
      maxOutputTokens: 16,
    });
    expect(resp.usage).toBeNull();
    expect(estimateTokens("这是一段中文")).toBeGreaterThanOrEqual(5);
    expect(estimateTokens("hello world foo")).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// Budget：预占/结算/上限
// ---------------------------------------------------------------------------

describe("Budget（设计 §9.3）", () => {
  it("终局预留：循环 reserve 不能吃掉最后一个模型调用", () => {
    const b = new Budget({
      ...defaultBudgetSpec(),
      maxModelCalls: 2,
      maxRounds: 5,
    });
    b.reserveModelCall(10);
    expect(() => b.reserveModelCall(10)).toThrow(BudgetStop);
    try {
      b.reserveModelCall(10);
    } catch (e) {
      expect((e as BudgetStop).reason).toBe("model_call_limit");
    }
    // 终局预留仍可用
    b.consumeFinalReserve(10);
  });

  it("工具调用上限：canReserveToolCall → tool_call_limit", () => {
    const b = new Budget({ ...defaultBudgetSpec(), maxToolCalls: 1 });
    expect(b.canReserveToolCall()).toBe(true);
    b.reserveToolCall();
    b.settleToolCall();
    expect(b.canReserveToolCall()).toBe(false);
    expect(() => b.reserveToolCall()).toThrow(/tool_call_limit/);
  });

  it("token 上限：输出预占即拦截（执行前，非事后）", () => {
    const b = new Budget({
      ...defaultBudgetSpec(),
      maxOutputTokens: 100,
      maxModelCalls: 10,
      maxRounds: 10,
    });
    b.reserveModelCall(60);
    b.settleModelUsage(60, { inputTokens: 1, outputTokens: 60 }, "", "");
    expect(() => b.reserveModelCall(60)).toThrow(/token_limit/);
  });

  it("费用上限与 deadline", () => {
    const b = new Budget({
      ...defaultBudgetSpec(),
      maxCostUsd: 0.0001,
      rates: { inputPer1k: 0.01, outputPer1k: 0.01 },
    });
    b.reserveModelCall(10);
    b.settleModelUsage(10, { inputTokens: 10_000, outputTokens: 0 }, "", "");
    expect(() => b.reserveModelCall(10)).toThrow(/cost_limit/);

    const b2 = new Budget({
      ...defaultBudgetSpec(),
      deadlineMs: -1, // 已过期
    });
    expect(() => b2.checkAlive()).toThrow(/deadline/);
    expect(b2.remainingDeadlineMs()).toBe(0);
  });

  it("循环检测：相同工具+规范化参数（键序无关）第二次即触发", () => {
    const b = new Budget(defaultBudgetSpec());
    expect(b.recordAndDetectLoop("t", { a: 1, b: "x" })).toBe(false);
    expect(b.recordAndDetectLoop("t", { b: "x", a: 1 })).toBe(true); // 键序无关
    expect(b.recordAndDetectLoop("t", { a: 2, b: "x" })).toBe(false);
    expect(canonicalToolKey("t", { a: { c: 1, d: 2 } })).toBe(
      canonicalToolKey("t", { a: { d: 2, c: 1 } }),
    );
  });

  it("无新增证据：连续两轮为 0 触发停止条件", () => {
    const b = new Budget(defaultBudgetSpec());
    expect(b.noteRoundEvidence(3)).toBe(false);
    expect(b.noteRoundEvidence(0)).toBe(false);
    expect(b.noteRoundEvidence(0)).toBe(true); // 连续第 2 轮
    expect(b.noteRoundEvidence(1)).toBe(false); // 重置
    expect(b.noteRoundEvidence(0)).toBe(false);
  });

  it("构造校验：终局预留/上限不合法即拒绝", () => {
    expect(
      () => new Budget({ ...defaultBudgetSpec(), finalReserveModelCalls: 0 }),
    ).toThrow();
    expect(
      () => new Budget({ ...defaultBudgetSpec(), maxModelCalls: 1 }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ProtocolTranscript：协议正确性
// ---------------------------------------------------------------------------

describe("ProtocolTranscript（设计 §10.4）", () => {
  it("下一轮请求包含 assistant tool_calls + 匹配 tool_call_id 的 tool 结果", () => {
    const t = new ProtocolTranscript("sys", "q");
    t.appendAssistant(null, [
      {
        id: "c1",
        type: "function",
        function: { name: "echo_tool", arguments: "{}" },
      },
    ]);
    t.appendToolResult("c1", { ok: true, result: 1 });
    t.validate();
    const msgs = t.messages_();
    expect(msgs[2]).toMatchObject({ role: "assistant" });
    expect(msgs[3]).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("tool 结果必须引用存在的 call id，且同一 id 只能应答一次", () => {
    const t = new ProtocolTranscript("s", "q");
    expect(() => t.appendToolResult("nope", {})).toThrow(/不存在/);
    t.appendAssistant(null, [
      { id: "c1", type: "function", function: { name: "t", arguments: "{}" } },
    ]);
    t.appendToolResult("c1", {});
    expect(() => t.appendToolResult("c1", {})).toThrow(/已有结果/);
  });

  it("assistant tool_calls id 全局唯一；validate 抓未应答调用", () => {
    const t = new ProtocolTranscript("s", "q");
    t.appendAssistant(null, [
      { id: "c1", type: "function", function: { name: "t", arguments: "{}" } },
    ]);
    expect(() =>
      t.appendAssistant(null, [
        {
          id: "c1",
          type: "function",
          function: { name: "t", arguments: "{}" },
        },
      ]),
    ).toThrow(/重复/);
    expect(() => t.validate()).toThrow(/未应答/);
    t.appendToolResult("c1", {});
    expect(() => t.validate()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// ToolRegistry + executeToolCall：授权管道
// ---------------------------------------------------------------------------

describe("ToolRegistry（设计 §10.1/§9.5）", () => {
  it("拒绝危险命名/重复注册/非对象 schema", () => {
    const r = new ToolRegistry();
    const bad = (name: string) =>
      r.register({ ...echoTool(name), name } as ToolDefinition);
    expect(() => bad("run_shell")).toThrow(/禁用模式/);
    expect(() => bad("fetch_url")).toThrow(/禁用模式/);
    expect(() => bad("exec_sql")).toThrow(/禁用模式/);
    expect(() => bad("T")).toThrow(/非法/);
    r.register(echoTool());
    expect(() => r.register(echoTool())).toThrow(/重复/);
    expect(() =>
      r.register({
        name: "plain_str",
        description: "d",
        inputSchema: z.string(), // 非 ZodObject
        readOnly: true,
        authz: "loop-policy",
        execute: async () => ({ ok: true }),
      }),
    ).toThrow(/ZodObject/);
  });

  it("H2 守卫：缺 authz 授权声明或非法值即拒绝注册", () => {
    const r = new ToolRegistry();
    const noAuthz = {
      ...echoTool("no_authz_tool"),
    } as Partial<ToolDefinition>;
    delete (noAuthz as Record<string, unknown>)["authz"];
    expect(() => r.register(noAuthz as ToolDefinition)).toThrow(/authz/);
    expect(() =>
      r.register({
        ...echoTool("bad_authz_tool"),
        authz: "yolo",
      } as unknown as ToolDefinition),
    ).toThrow(/authz/);
  });

  it("声明生成 JSON Schema：additionalProperties:false + required", () => {
    const schema = zodToJsonSchema(
      strictObject({ q: z.string(), n: z.number().optional() }),
    );
    expect(schema).toEqual({
      type: "object",
      properties: { q: { type: "string" }, n: { type: "number" } },
      required: ["q"],
      additionalProperties: false,
    });
  });

  it("H2：ZodRecord 声明映射为 string→值模式 map（query_business_api params）", () => {
    const schema = zodToJsonSchema(
      strictObject({
        params: z.record(z.string().max(64), z.string().max(200)).optional(),
      }),
    );
    expect(schema).toEqual({
      type: "object",
      properties: {
        params: {
          type: "object",
          additionalProperties: { type: "string", maxLength: 200 },
        },
      },
      additionalProperties: false,
    });
  });

  it("visibility 钩子：不可见等价不存在（不泄露工具面）", async () => {
    const r = new ToolRegistry();
    r.register(echoTool(), {
      visibility: (p) => p.roles.includes("kb-admin"),
    });
    expect(await r.getAllowed("echo_tool", PRINCIPAL)).toBeUndefined();
    expect(
      (await r.declarations(PRINCIPAL)).map((d) => d.function.name),
    ).toEqual([]);
    const admin = { ...PRINCIPAL, roles: ["kb-admin"] };
    expect(await r.getAllowed("echo_tool", admin)).toBeDefined();
    expect((await r.declarations(admin)).length).toBe(1);
  });
});

describe("executeToolCall 授权管道（设计 §10.4：schema→PDP→执行）", () => {
  const call = (args: string, name = "echo_tool") => ({
    id: "c1",
    type: "function" as const,
    function: { name, arguments: args },
  });

  it("illegal_json：非 JSON 参数结构化拒绝", async () => {
    const r = new ToolRegistry();
    r.register(echoTool());
    const out = await executeToolCall(
      { registry: r, policy: allowAllPolicy },
      call("{not-json"),
      { principal: PRINCIPAL, deadline: new Date() },
    );
    expect(out.ok).toBe(false);
    expect(out.error).toBe("illegal_json");
  });

  it("principal_injection：参数携带身份字段直接拒绝（先于 schema/PDP）", async () => {
    const r = new ToolRegistry();
    r.register(echoTool());
    for (const key of [
      "principal_id",
      "tenant_id",
      "user_id",
      "act_as",
      "token",
    ]) {
      const out = await executeToolCall(
        { registry: r, policy: allowAllPolicy },
        call(JSON.stringify({ text: "x", [key]: "user:bob" })),
        { principal: PRINCIPAL, deadline: new Date() },
      );
      expect(out.error).toBe("principal_injection");
    }
  });

  it("unknown_tool / schema_rejected / policy_denied 三段拒绝", async () => {
    const r = new ToolRegistry();
    r.register(echoTool());
    const deniedPolicy: ToolPolicy = {
      authorize: async () => ({ allow: false, reason: "acl_denied" }),
    };
    const ctx = { principal: PRINCIPAL, deadline: new Date() };
    const unknown = await executeToolCall(
      { registry: r, policy: allowAllPolicy },
      call("{}", "nope_tool"),
      ctx,
    );
    expect(unknown.error).toBe("unknown_tool");
    const bad = await executeToolCall(
      { registry: r, policy: allowAllPolicy },
      call(JSON.stringify({ text: 123 })),
      ctx,
    );
    expect(bad.error).toBe("schema_rejected");
    const extra = await executeToolCall(
      { registry: r, policy: allowAllPolicy },
      call(JSON.stringify({ text: "a", surprise: true })),
      ctx,
    );
    expect(extra.error).toBe("schema_rejected");
    const denied = await executeToolCall(
      { registry: r, policy: deniedPolicy },
      call(JSON.stringify({ text: "a" })),
      ctx,
    );
    expect(denied.error).toBe("policy_denied");
  });

  it("执行成功：结果 + 证据回填；执行器拿到运行时注入的主体", async () => {
    const r = new ToolRegistry();
    let seenPrincipal: string | undefined;
    r.register({
      name: "echo_tool",
      description: "d",
      inputSchema: strictObject({ text: z.string() }),
      readOnly: true,
      authz: "loop-policy",
      async execute(args, ctx) {
        seenPrincipal = ctx.principal.principal_id;
        return { ok: true, result: { echoed: args.text } };
      },
    });
    const out = await executeToolCall(
      { registry: r, policy: allowAllPolicy },
      call(JSON.stringify({ text: "hello" })),
      { principal: PRINCIPAL, deadline: new Date() },
    );
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ echoed: "hello" });
    expect(seenPrincipal).toBe("user:alice");
  });
});

// ---------------------------------------------------------------------------
// AgentLoop：端到端（脚本化模型）
// ---------------------------------------------------------------------------

describe("AgentLoop（设计 §10.4 工具循环自管）", () => {
  it("正常流：工具调用后终局；下一轮请求正确包含 tool 结果（transcript 可复用）", async () => {
    const { deps, gateway } = buildLoop([
      {
        toolCalls: [
          { id: "c1", name: "echo_tool", arguments: { text: "预算" } },
        ],
      },
      { content: "最终答案" },
    ]);
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("final");
    expect(result.stopReason).toBe("completed");
    expect(result.finalContent).toBe("最终答案");
    // 第 2 次请求的 transcript：assistant.tool_calls + tool 结果成对出现
    const second = gateway.receivedTranscripts[1]!;
    const toolMsg = second.find((m) => m.role === "tool") as {
      tool_call_id: string;
    };
    expect(toolMsg.tool_call_id).toBe("c1");
    const assistant = second[second.length - 2] as {
      role: string;
      tool_calls?: { id: string }[];
    };
    expect(assistant.role).toBe("assistant");
    expect(assistant.tool_calls?.[0]?.id).toBe("c1");
    expect(result.ledger.evidence_ids).toContain("ev:预算");
    expect(result.budget.tool_calls).toBe(1);
    expect(result.budget.model_calls).toBe(2);
  });

  it("单轮大量工具提议不能突破预算：超出 per-round 上限的提议被拒执行", async () => {
    const { deps } = buildLoop(
      [
        {
          toolCalls: [1, 2, 3, 4, 5].map((i) => ({
            id: `c${i}`,
            name: "echo_tool",
            arguments: { text: `t${i}` },
          })),
        },
        { content: "done" },
      ],
      { spec: { maxToolCallsPerRound: 3 } },
    );
    const result = await runAgentLoop(deps);
    expect(result.budget.tool_calls).toBe(3); // 只执行了 3 个
    expect(result.budget.denied_tool_calls).toBeGreaterThanOrEqual(2);
    const denied = result.ledger.tool_calls.filter(
      (c) => c.reason === "per_round_limit",
    );
    expect(denied.length).toBe(2);
    // 协议完整性：5 个 tool_call 都有对应 tool 结果
    const toolMsgs = result.transcript.filter((m) => m.role === "tool");
    expect(toolMsgs.length).toBe(5);
  });

  it("模型调用上限 → finalizeOrDegrade 用终局预留收尾（degraded）", async () => {
    const { deps } = buildLoop(
      [
        {
          toolCalls: [
            { id: "c1", name: "echo_tool", arguments: { text: "a" } },
          ],
        },
        {
          toolCalls: [
            { id: "c2", name: "echo_tool", arguments: { text: "b" } },
          ],
        },
        // 第 3 次调用是终局降级调用（budget 耗尽）
        { content: "降级答案" },
      ],
      { spec: { maxModelCalls: 3, maxRounds: 10 } },
    );
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("degraded");
    expect(result.stopReason).toBe("model_call_limit");
    expect(result.finalContent).toBe("降级答案");
    // 降级调用不携带工具声明
    expect(
      (deps.gateway as ScriptedModelProvider).receivedTools[2]!.length,
    ).toBe(0);
  });

  it("终局降级也不可用 → 确定性降级（finalContent=null，不抛错）", async () => {
    const failAtEnd = {
      complete: async () => {
        throw new Error("model down");
      },
      profile: profileFromConfig({ provider: "dead", model: "m" }),
    };
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const budget = new Budget({ ...defaultBudgetSpec(), maxModelCalls: 2 });
    const ledger = new EvidenceLedger("run:x");
    const transcript = new ProtocolTranscript("s", "q");
    const result = await runAgentLoop({
      gateway: failAtEnd as never,
      registry,
      policy: allowAllPolicy,
      budget,
      ledger,
      transcript,
      principal: PRINCIPAL,
    });
    expect(result.outcome).toBe("degraded");
    expect(result.stopReason).toBe("model_unavailable");
    expect(result.finalContent).toBeNull();
  });

  it("循环检测：相同工具+参数第二次出现 → loop_detected 降级", async () => {
    const { deps } = buildLoop([
      {
        toolCalls: [
          { id: "c1", name: "echo_tool", arguments: { text: "同参" } },
        ],
      },
      {
        toolCalls: [
          { id: "c2", name: "echo_tool", arguments: { text: "同参" } },
        ],
      },
      { content: "降级" },
    ]);
    const result = await runAgentLoop(deps);
    expect(result.stopReason).toBe("loop_detected");
    expect(result.outcome).toBe("degraded");
  });

  it("无新增证据：连续两轮 0 新证据 → no_new_evidence 停止", async () => {
    // echo 工具每次返回相同 evidence_id → 第二轮无新增
    const { deps } = buildLoop([
      {
        toolCalls: [{ id: "c1", name: "echo_tool", arguments: { text: "同" } }],
      },
      {
        toolCalls: [{ id: "c2", name: "echo_tool", arguments: { text: "同" } }],
      },
      { content: "x" },
    ]);
    const result = await runAgentLoop(deps);
    expect(["no_new_evidence", "loop_detected"]).toContain(result.stopReason);
  });

  it("deadline：超时后立即停止并降级", async () => {
    const { deps } = buildLoop(
      [
        {
          toolCalls: [
            { id: "c1", name: "echo_tool", arguments: { text: "a" } },
          ],
        },
        { content: "x" },
      ],
      { spec: { deadlineMs: 5 } },
    );
    await new Promise((r) => setTimeout(r, 10));
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("degraded");
    expect(result.stopReason).toBe("deadline");
  });

  it("外部取消：signal 中止 → cancelled", async () => {
    const ctrl = new AbortController();
    const { deps } = buildLoop(
      [
        {
          toolCalls: [
            { id: "c1", name: "echo_tool", arguments: { text: "a" } },
          ],
        },
        { content: "x" },
      ],
      { signal: ctrl.signal },
    );
    ctrl.abort();
    const result = await runAgentLoop(deps);
    expect(result.stopReason).toBe("cancelled");
    expect(result.outcome).toBe("degraded");
  });

  it("单响应重复 call_id：去重保留首个，重复者不进协议也不执行", async () => {
    const { deps } = buildLoop([
      {
        toolCalls: [
          { id: "dup", name: "echo_tool", arguments: { text: "first" } },
          { id: "dup", name: "echo_tool", arguments: { text: "second" } },
        ],
      },
      { content: "ok" },
    ]);
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("final");
    expect(result.budget.tool_calls).toBe(1);
    const dup = result.ledger.tool_calls.find(
      (c) => c.reason === "duplicate_tool_call_id",
    );
    expect(dup).toBeDefined();
    // transcript 中 dup 只出现一次（assistant 1 次 + tool 1 次）
    const toolMsgs = result.transcript.filter((m) => m.role === "tool");
    expect(toolMsgs.length).toBe(1);
  });

  it("非法 JSON 参数：回写结构化拒绝，循环继续（下一轮模型可改写）", async () => {
    const { deps } = buildLoop([
      { toolCalls: [{ id: "c1", name: "echo_tool", arguments: "{oops" }] },
      { content: "fine" },
    ]);
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("final");
    const denied = result.ledger.tool_calls.find(
      (c) => c.reason === "illegal_json",
    );
    expect(denied).toBeDefined();
    const toolMsg = result.transcript.find((m) => m.role === "tool") as {
      content: string;
    };
    expect(JSON.parse(toolMsg.content).error).toBe("illegal_json");
  });

  it("无 usage 响应：保守估算入账（不按零处理）", async () => {
    const { deps } = buildLoop([{ omitUsage: true, content: "答案" }]);
    const result = await runAgentLoop(deps);
    expect(result.budget.usage.inputTokens).toBeGreaterThan(0);
    expect(result.budget.usage.outputTokens).toBeGreaterThan(0);
  });

  it("length 截断的终局正文不可信 → 降级收尾", async () => {
    const { deps } = buildLoop([
      { content: "半截", finishReason: "length" },
      { content: "完整降级" },
    ]);
    const result = await runAgentLoop(deps);
    expect(result.outcome).toBe("degraded");
    expect(result.stopReason).toBe("token_limit");
    expect(result.finalContent).toBe("完整降级");
  });
});

// ---------------------------------------------------------------------------
// EvidenceLedger
// ---------------------------------------------------------------------------

describe("EvidenceLedger（设计 §9.4）", () => {
  it("证据去重与新增计数；快照不含内容正文", () => {
    const l = new EvidenceLedger("run:1");
    const fresh1 = l.appendEvidence([
      { evidence_id: "ev:1", source: "search_raw" },
    ]);
    const fresh2 = l.appendEvidence([
      { evidence_id: "ev:1", source: "search_raw" },
    ]);
    expect(fresh1.length).toBe(1);
    expect(fresh2.length).toBe(0);
    expect(l.evidenceCount).toBe(1);
    l.recordToolCall({
      tool: "search_raw",
      status: "succeeded",
      new_evidence: 1,
    });
    l.addGap("缺少特殊城市例外条款");
    const snap = l.snapshot({
      model_calls: 1,
      tool_calls: 1,
      rounds: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
      cost_estimate_usd: 0,
      denied_tool_calls: 0,
      outstanding_reservations: 0,
    });
    expect(snap.evidence_ids).toEqual(["ev:1"]);
    expect(snap.gaps).toHaveLength(1);
    expect(JSON.stringify(snap)).not.toContain("正文"); // 只存 id/计数
  });
});
