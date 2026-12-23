import { describe, expect, it } from "vitest";
import {
  DeterministicMockEmbedder,
  OpenAICompatibleEmbedder,
  buildEmbedder,
  tokenize,
  EmbeddingError,
} from "../src/embedding.js";
import { allowTokens, principalTokens } from "../src/acl.js";
import { buildChunkMapping, extractCodes } from "../src/mapping.js";
import { pipelineFingerprint } from "../src/pipelineVersion.js";
import { resolvePipeline } from "../src/generations.js";
import { assertActivatable } from "../src/visibility.js";

describe("确定性 mock embedding", () => {
  const embedder = new DeterministicMockEmbedder();

  it("同文本必得同向量（跨实例、跨进程确定性）", async () => {
    const a = await embedder.embed(["报销 制度 差旅"]);
    const b = await new DeterministicMockEmbedder().embed(["报销 制度 差旅"]);
    expect(a[0]).toEqual(b[0]);
  });

  it("维度固定且 L2 归一化", async () => {
    const [v] = await embedder.embed(["任意文本"]);
    expect(v!.length).toBe(embedder.dimension);
    const norm = Math.sqrt(v!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  it("中文按单字+bigram 分词，语义相近文本向量夹角更小", async () => {
    const tokens = tokenize("差旅报销制度");
    expect(tokens).toContain("差旅");
    expect(tokens).toContain("报销");
    const [v1] = await embedder.embed(["差旅报销制度规定住宿上限"]);
    const [v2] = await embedder.embed(["差旅报销制度明确住宿标准"]);
    const [v3] = await embedder.embed(["服务器运维巡检手册"]);
    const cos = (a: number[], b: number[]) =>
      a.reduce((s, x, i) => s + x * b[i]!, 0);
    expect(cos(v1!, v2!)).toBeGreaterThan(cos(v1!, v3!));
  });
});

describe("OpenAI 兼容适配器", () => {
  it("端点不可达时 fail closed（抛 EmbeddingError，不静默降级）", async () => {
    const embedder = new OpenAICompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "k",
      model: "m",
      dimension: 8,
      timeoutMs: 500,
    });
    await expect(embedder.embed(["x"])).rejects.toBeInstanceOf(EmbeddingError);
  });

  it("openai 配置缺失时 buildEmbedder fail closed", () => {
    expect(() =>
      buildEmbedder({ provider: "openai", model: "m", dimension: 8 }),
    ).toThrow(EmbeddingError);
  });

  it("缺省构造 deterministic mock", () => {
    const e = buildEmbedder({ provider: "mock", model: "m", dimension: 256 });
    expect(e).toBeInstanceOf(DeterministicMockEmbedder);
  });
});

describe("ACL token", () => {
  it("只投影 allow 规则并排序稳定", () => {
    expect(
      allowTokens([
        { principal_type: "user", principal_id: "alice", effect: "deny" },
        { principal_type: "group", principal_id: "finance", effect: "allow" },
        { principal_type: "tenant", principal_id: "t1", effect: "allow" },
        { principal_type: "user", principal_id: "bob", effect: "allow" },
      ]),
    ).toEqual(["group:finance", "tenant:t1", "user:bob"]);
  });

  it("principal 查询 token 集 = user + groups + tenant", () => {
    expect(
      principalTokens({
        principal_id: "alice",
        group_ids: ["finance", "hr"],
        tenant_id: "t1",
      }),
    ).toEqual(["user:alice", "group:finance", "group:hr", "tenant:t1"]);
  });
});

describe("mapping 与管线指纹", () => {
  it("mapping 结构完整：knn 维度随管线配置；过滤字段齐备", () => {
    const pipeline = resolvePipeline();
    const { settings, mappings } = buildChunkMapping({
      embedding: pipeline.embedding,
    });
    expect((settings.index as Record<string, unknown>)["knn"]).toBe(true);
    const props = (
      mappings as { properties: Record<string, { type?: string }> }
    ).properties;
    for (const f of [
      "tenant_id",
      "doc_id",
      "version_id",
      "chunk_id",
      "acl_tokens",
      "security_domain",
      "state",
      "generation_id",
      "effective_from",
      "effective_to",
      "authority_level",
    ]) {
      expect(props[f]).toBeDefined();
    }
    expect(props["embedding"]!.type).toBe("knn_vector");
    expect((props["embedding"] as { dimension?: number }).dimension).toBe(
      pipeline.embedding.dimension,
    );
    expect(props["body"]!.type).toBe("text");
  });

  it("管线指纹确定性：同配置同指纹；任一版本变化指纹变化", () => {
    const p1 = resolvePipeline();
    const p2 = resolvePipeline();
    expect(pipelineFingerprint(p1)).toBe(pipelineFingerprint(p2));
    const p3 = { ...p1, chunker: "1.0.1" };
    expect(pipelineFingerprint(p3)).not.toBe(pipelineFingerprint(p1));
    const p4 = {
      ...p1,
      embedding: { ...p1.embedding, dimension: p1.embedding.dimension + 8 },
    };
    expect(pipelineFingerprint(p4)).not.toBe(pipelineFingerprint(p1));
  });

  it("精确编号抽取：A-1024 / KB-2026-001 / 纯中文不误报", () => {
    expect(extractCodes("错误码 A-1024 与 KB-2026-001")).toEqual(
      expect.arrayContaining(["A-1024", "KB-2026-001"]),
    );
    expect(extractCodes("无编号内容")).toEqual([]);
  });

  it("业务数值不误判为编号；明确上下文中的纯数字编号仍保留", () => {
    expect(extractCodes("采购金额超过100万元，占比100%，适用2026年")).toEqual(
      [],
    );
    expect(extractCodes("错误码 404，设备型号 12345")).toEqual(
      expect.arrayContaining(["404", "12345"]),
    );
  });
});

describe("可见性栅栏纯裁决", () => {
  const base = {
    tenant_id: "t1",
    doc_id: "doc:x",
    active_index_generation: "gen:a:1",
    current_version_id: "ver:1",
    fallback_version_id: null as string | null,
    fencing_token: 5,
    blocked: false,
    block_reason: null as string | null,
  };

  it("blocked 一律拒绝（fail closed）", () => {
    expect(() =>
      assertActivatable(
        { ...base, blocked: true, block_reason: "deleted" },
        {},
      ),
    ).toThrow(/阻断/);
  });

  it("token 过期拒绝（迟到任务不得复活）", () => {
    expect(() => assertActivatable(base, { fencingToken: 4 })).toThrow(/过期/);
    expect(() => assertActivatable(base, { fencingToken: 5 })).not.toThrow();
  });

  it("manifest 缺失拒绝", () => {
    expect(() => assertActivatable(null, {})).toThrow(/不存在/);
  });
});
