/**
 * OpenAI 兼容 embedding 适配器（设计 §4.5 / 计划 Step 5.2）。
 * - CI/本地缺省：DeterministicMockEmbedder —— 基于规范化 token 哈希的确定性向量，
 *   同一文本必得同一向量（无外部模型依赖、无网络）
 * - 生产：OpenAICompatibleEmbedder —— POST {base}/v1/embeddings，Bearer 鉴权，
 *   经环境变量配置；失败 fail closed（抛错让任务重试，不吞错降级）
 */
import { createHash } from "node:crypto";
import { assertEgressAllowed, EgressDeniedError } from "@kb/policy";
import type { EmbeddingConfig } from "./pipelineVersion.js";

export interface EmbeddingProvider {
  readonly provider: string;
  readonly model: string;
  readonly dimension: number;
  embed(texts: string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {}

/** L2 归一化（零向量映射为首位单位向量，保持确定性） */
export function normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) {
    const out = new Array<number>(vec.length).fill(0);
    out[0] = 1;
    return out;
  }
  return vec.map((v) => v / norm);
}

// ---------------------------------------------------------------------------
// 确定性 mock：token → 维度桶加权，L2 归一化；中英混排稳定
// ---------------------------------------------------------------------------

export const MOCK_EMBEDDING_MODEL = "deterministic-mock-v1";
export const MOCK_EMBEDDING_DIM = 256;

/** 规范 token：拉丁/数字词 + CJK 单字与 bigram（覆盖中文无空格分词） */
export function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];
  // 拉丁词与数字串
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    tokens.push(m[0]);
  }
  // CJK 单字与 bigram
  const cjk = Array.from(normalized.matchAll(/[\u4e00-\u9fff]/g)).map(
    (m) => m[0],
  );
  for (let i = 0; i < cjk.length; i++) {
    tokens.push(cjk[i]!);
    if (i + 1 < cjk.length) tokens.push(cjk[i]! + cjk[i + 1]!);
  }
  return tokens;
}

export class DeterministicMockEmbedder implements EmbeddingProvider {
  readonly provider = "mock";
  readonly model = MOCK_EMBEDDING_MODEL;
  readonly dimension = MOCK_EMBEDDING_DIM;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text: string): number[] {
    const vec = new Array<number>(this.dimension).fill(0);
    const tokens = tokenize(text);
    for (const tok of tokens) {
      const h = createHash("sha256").update(tok, "utf8").digest();
      const idx = ((h[0]! << 8) | h[1]!) % this.dimension;
      // 符号由第二字节决定：同 token 恒定，不同 token 近似随机正负
      const sign = h[2]! % 2 === 0 ? 1 : -1;
      vec[idx] = (vec[idx] ?? 0) + sign * (1 + (h[3]! % 8) / 8);
    }
    let norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    if (norm === 0) {
      vec[0] = 1;
      norm = 1;
    }
    return vec.map((v) => v / norm);
  }
}

// ---------------------------------------------------------------------------
// OpenAI 兼容 provider（/v1/embeddings；真实模型经环境变量接入）
// ---------------------------------------------------------------------------

export interface OpenAIEmbedderOptions {
  baseUrl: string; // 例如 https://api.example.com（不含 /v1/embeddings）
  apiKey: string;
  model: string;
  dimension: number;
  /** 每批输入上限（OpenAI 兼容端点普遍限制批次大小） */
  batchSize?: number;
  timeoutMs?: number;
}

export class OpenAICompatibleEmbedder implements EmbeddingProvider {
  readonly provider = "openai";
  readonly model: string;
  readonly dimension: number;
  private readonly batchSize: number;
  private readonly timeoutMs: number;

  constructor(private readonly opts: OpenAIEmbedderOptions) {
    this.model = opts.model;
    this.dimension = opts.dimension;
    this.batchSize = opts.batchSize ?? 64;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      out.push(...(await this.embedBatch(batch)));
    }
    return out;
  }

  private async embedBatch(batch: string[]): Promise<number[][]> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/v1/embeddings`;
    let res: Response;
    // H2 出网白名单：chunk 全文会发给该端点——公网主机必须显式授权
    assertEgressAllowed(url);
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify({ model: this.model, input: batch }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof EgressDeniedError) throw err;
      throw new EmbeddingError(
        `embedding 端点不可达（fail closed）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      // H2 脱敏：provider 错误体不进异常消息（可能回显 prompt 片段），只记状态码与长度
      const bodyLen = Number(res.headers.get("content-length") ?? -1);
      throw new EmbeddingError(
        `embedding 端点返回 ${res.status}（fail closed；响应体 ${bodyLen} 字节已丢弃）`,
      );
    }
    const json = (await res.json()) as {
      data?: { embedding: number[]; index: number }[];
    };
    const data = json.data ?? [];
    if (data.length !== batch.length) {
      throw new EmbeddingError(
        `embedding 返回数量不符（期望 ${batch.length} 实得 ${data.length}）`,
      );
    }
    const sorted = [...data].sort((a, b) => a.index - b.index);
    for (const d of sorted) {
      if (
        !Array.isArray(d.embedding) ||
        d.embedding.length !== this.dimension
      ) {
        throw new EmbeddingError(
          `embedding 维度不符（期望 ${this.dimension}）: 模型 ${this.model}`,
        );
      }
    }
    // 统一 L2 归一化：索引空间为 l2（OS 2.17 lucene 无 cosine），
    // 单位向量上 l2 与余弦排序等价；提供方模型未归一化时在此兜底
    return sorted.map((d) => normalize(d.embedding));
  }
}

/** 按配置构造 provider；openai 配置不完整时抛错（fail closed，不静默换 mock） */
export function buildEmbedder(config: EmbeddingConfig): EmbeddingProvider {
  if (config.provider === "mock") {
    return new DeterministicMockEmbedder();
  }
  const baseUrl = process.env["EMBEDDING_BASE_URL"];
  const apiKey = process.env["EMBEDDING_API_KEY"];
  if (!baseUrl || !apiKey) {
    throw new EmbeddingError(
      "EMBEDDING_BASE_URL/EMBEDDING_API_KEY 未配置（openai provider fail closed）",
    );
  }
  return new OpenAICompatibleEmbedder({
    baseUrl,
    apiKey,
    model: config.model,
    dimension: config.dimension,
    // Step 11：慢网关（内网共享推理层高峰期批延迟可达分钟级）需要更大的
    // 超时与更小的批——超时仍是 fail closed（抛错重试），不静默降级
    batchSize: Number(process.env["EMBEDDING_BATCH_SIZE"]) || 64,
    timeoutMs: Number(process.env["EMBEDDING_TIMEOUT_MS"]) || 30_000,
  });
}
