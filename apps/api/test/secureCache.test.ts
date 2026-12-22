/**
 * Step 8 安全缓存单元测试（无外部依赖；进默认回归 make test）。
 * 覆盖：TTL 过期、LRU 淘汰、租户失效、深拷贝语义、禁用开关，
 * 以及 buildQueryCacheKey 的全部键成分（任一授权/版本输入变化 → 键必变）。
 */
import { describe, expect, it } from "vitest";
import {
  SecureQueryCache,
  buildQueryCacheKey,
  permissionFingerprint,
} from "../src/lib/secureCache.js";
import type { PrincipalContext } from "@kb/policy";

function principal(over: Partial<PrincipalContext> = {}): PrincipalContext {
  return {
    principal_id: "user:alice-uuid",
    tenant_id: "tenant:a",
    group_ids: ["group:finance"],
    roles: ["kb-user"],
    authz_generation: 7,
    ...over,
  } as PrincipalContext;
}

const keyInput = (over: Record<string, unknown> = {}) =>
  ({
    principal: principal(),
    question: "差旅住宿报销上限",
    indexGeneration: "gen-1",
    model: "deterministic-mock-v1(1.0.0)",
    rerankProvider: "none",
    ...over,
  }) as Parameters<typeof buildQueryCacheKey>[0];

describe("SecureQueryCache", () => {
  it("TTL 内命中、过期未命中", () => {
    let t = 1_000_000;
    const cache = new SecureQueryCache({ ttlMs: 1000, now: () => t });
    cache.set("k", "tenant:a", { x: 1 });
    expect(cache.get("k")).toEqual({ x: 1 });
    t += 1001;
    expect(cache.get("k")).toBeUndefined();
  });

  it("LRU：超容量从最旧端淘汰；命中会续期位置", () => {
    const t = 0;
    const cache = new SecureQueryCache({
      ttlMs: 10_000,
      maxEntries: 2,
      now: () => t,
    });
    cache.set("a", "tenant:a", 1);
    cache.set("b", "tenant:a", 2);
    expect(cache.get("a")).toBe(1); // a 变为最新
    cache.set("c", "tenant:a", 3); // 淘汰 b（最旧）
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("invalidateTenant 只清目标租户", () => {
    const cache = new SecureQueryCache({ ttlMs: 10_000 });
    cache.set("k1", "tenant:a", 1);
    cache.set("k2", "tenant:b", 2);
    expect(cache.invalidateTenant("tenant:a")).toBe(1);
    expect(cache.get("k1")).toBeUndefined();
    expect(cache.get("k2")).toBe(2);
  });

  it("get 返回深拷贝（调用方篡改不回写缓存）", () => {
    const cache = new SecureQueryCache({ ttlMs: 10_000 });
    cache.set("k", "tenant:a", { meta: { nested: 1 } });
    const got = cache.get<{ meta: { nested: number } }>("k")!;
    got.meta.nested = 999;
    expect(cache.get<{ meta: { nested: number } }>("k")!.meta.nested).toBe(1);
  });

  it("ttl<=0 禁用：set/get 均为 no-op", () => {
    const cache = new SecureQueryCache({ ttlMs: 0 });
    expect(cache.enabled).toBe(false);
    cache.set("k", "tenant:a", 1);
    expect(cache.get("k")).toBeUndefined();
  });
});

describe("buildQueryCacheKey（§6.5 键成分完备性）", () => {
  const base = keyInput();

  it("同输入 → 同键；问题空白折叠等价（\\s+ → 单空格）", () => {
    expect(buildQueryCacheKey(base)).toBe(buildQueryCacheKey(keyInput()));
    // base 无空格；含空格变体归一后不同 → 键应不同（规范化结果不同）
    expect(
      buildQueryCacheKey(keyInput({ question: "差旅 住宿 报销上限" })),
    ).not.toBe(buildQueryCacheKey(base));
    // 空白数量折叠后等价 → 键相同
    expect(
      buildQueryCacheKey(keyInput({ question: "差旅  住宿 \t 报销上限" })),
    ).toBe(buildQueryCacheKey(keyInput({ question: "差旅 住宿 报销上限" })));
  });

  it("租户 / 主体 / 权限指纹（角色或组变化）→ 键变", () => {
    expect(
      buildQueryCacheKey(
        keyInput({ principal: principal({ tenant_id: "tenant:b" }) }),
      ),
    ).not.toBe(buildQueryCacheKey(base));
    expect(
      buildQueryCacheKey(
        keyInput({ principal: principal({ principal_id: "user:bob" }) }),
      ),
    ).not.toBe(buildQueryCacheKey(base));
    expect(
      buildQueryCacheKey(
        keyInput({
          principal: principal({ group_ids: ["group:finance", "group:audit"] }),
        }),
      ),
    ).not.toBe(buildQueryCacheKey(base));
    expect(
      buildQueryCacheKey(
        keyInput({ principal: principal({ roles: ["kb-admin"] }) }),
      ),
    ).not.toBe(buildQueryCacheKey(base));
  });

  it("组顺序无关（指纹对顺序不敏感），authz_generation / index_generation → 键变", () => {
    expect(
      buildQueryCacheKey(
        keyInput({
          principal: principal({ group_ids: ["group:b", "group:a"] }),
        }),
      ),
    ).toBe(
      buildQueryCacheKey(
        keyInput({
          principal: principal({ group_ids: ["group:a", "group:b"] }),
        }),
      ),
    );
    expect(
      buildQueryCacheKey(
        keyInput({ principal: principal({ authz_generation: 8 }) }),
      ),
    ).not.toBe(buildQueryCacheKey(base));
    expect(buildQueryCacheKey(keyInput({ indexGeneration: "gen-2" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(buildQueryCacheKey(keyInput({ indexGeneration: null }))).not.toBe(
      buildQueryCacheKey(base),
    );
  });

  it("问题 / domain / as_of / 模型 / 重排器 → 键变", () => {
    expect(buildQueryCacheKey(keyInput({ question: "另一个问题" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(buildQueryCacheKey(keyInput({ domain: "finance" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(buildQueryCacheKey(keyInput({ asOf: "2026-01-01" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(buildQueryCacheKey(keyInput({ model: "gpt-x" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(
      buildQueryCacheKey(keyInput({ rerankProvider: "cross-encoder" })),
    ).not.toBe(buildQueryCacheKey(base));
    expect(buildQueryCacheKey(keyInput({ strategy: "keyword" }))).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(buildQueryCacheKey(keyInput({ includeWiki: false }))).not.toBe(
      buildQueryCacheKey(base),
    );
  });

  it("元数据筛选（空间/标签/权威级别）→ 键变；标签顺序无关", () => {
    expect(
      buildQueryCacheKey(keyInput({ filters: { spaceId: "sp-a" } })),
    ).not.toBe(buildQueryCacheKey(base));
    expect(
      buildQueryCacheKey(keyInput({ filters: { authorityLevel: "official" } })),
    ).not.toBe(buildQueryCacheKey(base));
    expect(
      buildQueryCacheKey(keyInput({ filters: { tags: ["a", "b"] } })),
    ).toBe(buildQueryCacheKey(keyInput({ filters: { tags: ["b", "a"] } })));
    expect(buildQueryCacheKey(keyInput({ filters: { tags: ["a"] } }))).not.toBe(
      buildQueryCacheKey(base),
    );
  });

  it("权限指纹不含明文组名（哈希输出）", () => {
    const fp = permissionFingerprint(principal());
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fp).not.toContain("finance");
  });
});
