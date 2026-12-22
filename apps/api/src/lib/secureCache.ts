/**
 * 安全查询缓存（Step 8，设计 §6.5「缓存与多租户」）。
 * 缓存键 = sha256(租户 | principal_id | 权限指纹(角色+组) | authz_generation |
 *          index_generation | 查询规范化 | domain | as_of | 模型与管线版本)。
 * 任何授权相关输入变化（撤权 bump 代际、索引蓝绿切换、换模型/prompt 版本）
 * 都必然 miss —— 缓存不可能跨权限面复用，这是「撤权后旧缓存不返回内容」的
 * 机制保证；治理路由另做 invalidateTenant 显式兜底（纵深防御）。
 * 进程内 LRU + TTL，单实例语义；不缓存 transient 失败（generation_unavailable）。
 * 值以 JSON 字符串存储、get 返回深拷贝，防止响应对象被调用方原地篡改后回写。
 */
import { createHash } from "node:crypto";
import type { PrincipalContext } from "@kb/policy";
import {
  normalizeQuery,
  RETRIEVAL_PIPELINE_VERSION,
  type MetadataFilters,
  type RetrievalStrategy,
} from "@kb/retrieval";
import { GENERATION_PIPELINE_VERSION } from "../services/generationVersion.js";

export interface SecureQueryCacheOptions {
  /** 条目 TTL（毫秒）；<=0 视为禁用缓存 */
  ttlMs?: number;
  /** 最大条目数（LRU 淘汰） */
  maxEntries?: number;
  /** 测试注入时钟（epoch 毫秒） */
  now?: () => number;
}

/** 主体权限指纹：角色+组排序后哈希（不含原文，避免组名进日志/键明文） */
export function permissionFingerprint(principal: PrincipalContext): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        roles: [...principal.roles].sort(),
        group_ids: [...principal.group_ids].sort(),
      }),
    )
    .digest("hex");
}

export interface QueryCacheKeyInput {
  principal: PrincipalContext;
  question: string;
  asOf?: string;
  domain?: string;
  /** 当前 active 索引代际（getActiveGeneration；null=无索引） */
  indexGeneration: string | null;
  /** 生成模型标识（deps.generator.model） */
  model: string;
  /** 重排器标识（未配置为 "none"） */
  rerankProvider: string;
  /** 检索策略（auto/keyword/semantic） */
  strategy?: RetrievalStrategy;
  /** 是否启用 Wiki 辅助 */
  includeWiki?: boolean;
  /** 文档级元数据筛选（空间/业务域/来源/权威级别/标签） */
  filters?: MetadataFilters;
}

/** 组装并哈希缓存键（规范问题原文绝不进键明文/日志） */
export function buildQueryCacheKey(input: QueryCacheKeyInput): string {
  const nq = normalizeQuery(input.question);
  const material = JSON.stringify({
    v: 2, // 键结构版本：变更后旧键全部自然失效（v2：加入元数据筛选）
    tenant_id: input.principal.tenant_id,
    principal_id: input.principal.principal_id,
    fingerprint: permissionFingerprint(input.principal),
    authz_generation: input.principal.authz_generation,
    index_generation: input.indexGeneration,
    query: { normalized: nq.normalized, codes: nq.codes, terms: nq.terms },
    domain: input.domain ?? null,
    as_of: input.asOf ?? null,
    filters: {
      space_id: input.filters?.spaceId ?? null,
      domain: input.filters?.domain ?? null,
      source_type: input.filters?.sourceType ?? null,
      authority_level: input.filters?.authorityLevel ?? null,
      tags: [...(input.filters?.tags ?? [])].sort(),
    },
    model: input.model,
    rerank: input.rerankProvider,
    strategy: input.strategy ?? "auto",
    include_wiki: input.includeWiki ?? true,
    versions: {
      generation: GENERATION_PIPELINE_VERSION,
      retrieval: RETRIEVAL_PIPELINE_VERSION,
    },
  });
  return createHash("sha256").update(material).digest("hex");
}

interface CacheEntry {
  /** 序列化的 QueryResponse（原文只在内存，不落日志/磁盘） */
  serialized: string;
  tenantId: string;
  expiresAt: number;
}

export class SecureQueryCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  /** 租户 → 键集合（invalidateTenant 用；Map 插入序即 LRU 序） */
  private readonly tenantKeys = new Map<string, Set<string>>();

  constructor(opts: SecureQueryCacheOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 60_000;
    this.maxEntries = opts.maxEntries ?? 1000;
    this.now = opts.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.ttlMs > 0;
  }

  /** 命中返回深拷贝；未启用/过期/不存在返回 undefined */
  get<T>(key: string): T | undefined {
    if (!this.enabled) return undefined;
    this.evictExpired();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // LRU：命中即重新插入到Map尾（最新端）
    this.entries.delete(key);
    this.entries.set(key, entry);
    return JSON.parse(entry.serialized) as T;
  }

  set(key: string, tenantId: string, value: unknown): void {
    if (!this.enabled) return;
    this.entries.delete(key);
    this.entries.set(key, {
      serialized: JSON.stringify(value),
      tenantId,
      expiresAt: this.now() + this.ttlMs,
    });
    let keys = this.tenantKeys.get(tenantId);
    if (!keys) {
      keys = new Set();
      this.tenantKeys.set(tenantId, keys);
    }
    keys.add(key);
    // LRU 淘汰：超过容量从最旧端移除
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
  }

  /** 租户级显式失效（治理变更兜底；键已含 authz_generation，正常路径不会命中旧值） */
  invalidateTenant(tenantId: string): number {
    const keys = this.tenantKeys.get(tenantId);
    if (!keys) return 0;
    const n = keys.size;
    for (const k of keys) this.entries.delete(k);
    this.tenantKeys.delete(tenantId);
    return n;
  }

  get size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.tenantKeys.clear();
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry) {
      const keys = this.tenantKeys.get(entry.tenantId);
      if (keys) {
        keys.delete(key);
        if (keys.size === 0) this.tenantKeys.delete(entry.tenantId);
      }
    }
  }

  private evictExpired(): void {
    const t = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= t) this.remove(key);
    }
  }
}

/** 环境驱动构造（QUERY_CACHE_TTL_MS<=0 关闭；缺省 60s / 1000 条） */
export function secureCacheFromEnv(): SecureQueryCache {
  const ttl = Number(process.env["QUERY_CACHE_TTL_MS"] ?? 60_000);
  const max = Number(process.env["QUERY_CACHE_MAX_ENTRIES"] ?? 1000);
  return new SecureQueryCache({
    ttlMs: Number.isFinite(ttl) ? ttl : 60_000,
    maxEntries: Number.isFinite(max) && max > 0 ? Math.floor(max) : 1000,
  });
}
