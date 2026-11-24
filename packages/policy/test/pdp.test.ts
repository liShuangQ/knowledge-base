import { describe, expect, it } from "vitest";
import {
  decide,
  decideBatch,
  type AclRule,
  type ResourceFacts,
} from "../src/pdp.js";
import {
  buildPrincipalFromClaims,
  PrincipalBuildError,
  type PrincipalContext,
} from "../src/principal.js";

/** 固定测试身份（与 infra/keycloak/realm-kb-local.json.tpl 对齐） */
function principal(
  overrides: Partial<PrincipalContext> = {},
): PrincipalContext {
  return {
    tenant_id: "tenant:a",
    principal_id: "user:user-alice",
    group_ids: ["group:finance"],
    roles: [],
    classification_clearance: "internal",
    authz_generation: 1,
    ...overrides,
  };
}

function facts(
  rules: AclRule[],
  overrides: Partial<ResourceFacts> = {},
): ResourceFacts {
  return { exists: true, tenant_active: true, rules, ...overrides };
}

const alice = principal();
const carol = principal({
  principal_id: "user:user-carol",
  group_ids: ["group:finance", "group:hr"],
});
const erin = principal({
  tenant_id: "tenant:b",
  principal_id: "user:user-erin",
});

const reqA = { tenant_id: "tenant:a", doc_id: "doc:x" };

describe("PDP 决策矩阵（纯函数）", () => {
  it("组继承：组成员命中组 allow 即放行", () => {
    const d = decide(
      alice,
      reqA,
      facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ]),
    );
    expect(d.decision).toBe("allow");
    expect(d.reason).toBe("allow");
  });

  it("bob（hr 组）不能读取仅允许 finance 组的资源", () => {
    const bob = principal({
      principal_id: "user:user-bob",
      group_ids: ["group:hr"],
    });
    const d = decide(
      bob,
      reqA,
      facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("no_matching_allow");
  });

  it("deny 覆盖 allow：user allow + group deny → deny", () => {
    const d = decide(
      alice,
      reqA,
      facts([
        {
          principal_type: "user",
          principal_id: "user:user-alice",
          effect: "allow",
        },
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "deny",
        },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("deny_rule");
  });

  it("deny 覆盖租户级 allow：tenant allow + group deny → deny", () => {
    const d = decide(
      alice,
      reqA,
      facts([
        { principal_type: "tenant", principal_id: "tenant:a", effect: "allow" },
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "deny",
        },
      ]),
    );
    expect(d.decision).toBe("deny");
  });

  it("carol（finance+hr 双组）：finance allow 且 hr deny → deny 优先", () => {
    const d = decide(
      carol,
      reqA,
      facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
        { principal_type: "group", principal_id: "group:hr", effect: "deny" },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("deny_rule");
  });

  it("carol 双组均 allow → 放行（多组成员合并）", () => {
    const d = decide(
      carol,
      reqA,
      facts([
        { principal_type: "group", principal_id: "group:hr", effect: "allow" },
      ]),
    );
    expect(d.decision).toBe("allow");
  });

  it("用户直达规则只对该用户生效，不向组内他人扩散", () => {
    const d = decide(
      carol,
      reqA,
      facts([
        {
          principal_type: "user",
          principal_id: "user:user-alice",
          effect: "allow",
        },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("no_matching_allow");
  });

  it("跨租户：即使规则相同，principal 租户 ≠ 资源租户即拒绝", () => {
    const d = decide(
      erin,
      reqA,
      facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
        { principal_type: "tenant", principal_id: "tenant:a", effect: "allow" },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("cross_tenant");
  });

  it("租户未启用 → 拒绝", () => {
    const d = decide(alice, reqA, facts([], { tenant_active: false }));
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("tenant_inactive");
  });

  it("未知资源 → fail closed（即使存在通用 allow 规则）", () => {
    const d = decide(alice, reqA, facts([], { exists: false }));
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("unknown_resource");
  });

  it("无任何 ACL 规则 → 默认拒绝", () => {
    const d = decide(alice, reqA, facts([]));
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("no_matching_allow");
  });

  it("deny 决策不携带 matched 规则（不向未授权方泄露策略）", () => {
    const d = decide(
      alice,
      reqA,
      facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "deny",
        },
      ]),
    );
    expect(d.decision).toBe("deny");
    expect(d.matched).toBeUndefined();
  });

  it("批量授权：各资源独立决策，未知资源 fail closed", () => {
    const factsByDoc: Record<string, ResourceFacts> = {
      "doc:fin": facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "allow",
        },
      ]),
      "doc:hr": facts([
        { principal_type: "group", principal_id: "group:hr", effect: "allow" },
      ]),
      "doc:none": facts([], { exists: false }),
      "doc:deny": facts([
        {
          principal_type: "group",
          principal_id: "group:finance",
          effect: "deny",
        },
      ]),
    };
    const ds = decideBatch(
      alice,
      [
        { tenant_id: "tenant:a", doc_id: "doc:fin" },
        { tenant_id: "tenant:a", doc_id: "doc:hr" },
        { tenant_id: "tenant:a", doc_id: "doc:none" },
        { tenant_id: "tenant:a", doc_id: "doc:deny" },
      ],
      (r) => factsByDoc[r.doc_id]!,
    );
    expect(ds.map((d) => `${d.decision}:${d.reason}`)).toEqual([
      "allow:allow",
      "deny:no_matching_allow",
      "deny:unknown_resource",
      "deny:deny_rule",
    ]);
  });

  it("决策携带 authz_generation（缓存键组成部分）", () => {
    const d = decide(
      principal({ authz_generation: 42 }),
      reqA,
      facts([
        { principal_type: "tenant", principal_id: "tenant:a", effect: "allow" },
      ]),
    );
    expect(d.authz_generation).toBe(42);
  });
});

describe("PrincipalContext 构造（来自已验证 token 声明）", () => {
  it("组路径规范化为 group:{name}，多组去重排序", () => {
    const p = buildPrincipalFromClaims({
      sub: "user-carol",
      kb_tenant: "tenant:a",
      groups: ["/hr", "/finance", "/finance"],
      kb_roles: ["kb-admin"],
    });
    expect(p.group_ids).toEqual(["group:finance", "group:hr"]);
    expect(p.principal_id).toBe("user:user-carol");
    expect(p.roles).toEqual(["kb-admin"]);
  });

  it("缺少 kb_tenant 声明即抛错（fail closed，不猜默认租户）", () => {
    expect(() => buildPrincipalFromClaims({ sub: "x" })).toThrow(
      PrincipalBuildError,
    );
  });

  it("缺少 sub 声明即抛错", () => {
    expect(() => buildPrincipalFromClaims({ kb_tenant: "tenant:a" })).toThrow(
      PrincipalBuildError,
    );
  });

  it("kb_tenant 非法字符即抛错", () => {
    expect(() =>
      buildPrincipalFromClaims({ sub: "x", kb_tenant: "tenant: a!" }),
    ).toThrow(PrincipalBuildError);
  });

  it("声明缺失时 clearance 默认 internal、roles/groups 为空数组", () => {
    const p = buildPrincipalFromClaims({ sub: "x", kb_tenant: "tenant:a" });
    expect(p.classification_clearance).toBe("internal");
    expect(p.roles).toEqual([]);
    expect(p.group_ids).toEqual([]);
  });
});
