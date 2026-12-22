/**
 * 角色 → 菜单/能力 集中配置（产品化：角色自适应信息架构）。
 *
 * 定位与边界：
 * - 本文件是**展示层**的单一事实源：哪个角色在导航里看到什么、首页落地成什么样。
 *   纯 UI 显隐配置，不参与任何权限裁决——页面与接口权限始终由服务端 PDP 裁决
 *   （AGENTS.md 安全纪律：显隐≠权限）。
 * - 角色事实源在服务端（Keycloak realm 角色，经 /me 下发）。本文件不定义角色、
 *   不枚举服务端角色全集，只映射「已知角色 → 展示行为」；未知角色走 fallback。
 *
 * 设计原则（对应方案 A「角色自适应」）：
 * 1. 角色是倾向不是牢笼：管理员首页也保留提问框；普通用户保留上传入口。
 * 2. 提醒不断线：治理待办徽标对管理员全局常驻（侧边栏），与落地页无关。
 * 3. 单一分支点：首页按 landing 配置服务端分支，导航按 visibility 过滤。
 */

/** 已知角色（与 Keycloak realm 角色对齐；新增角色须同步此处映射） */
export type KnownRole = "kb-admin";

/** 导航组定义：一组菜单项的归属与显隐规则 */
export interface NavGroup {
  /** 组标题（空串表示无标题的直接列表区，如用户工作区） */
  label: string;
  /** 组内菜单项 */
  items: NavItem[];
}

export interface NavItem {
  href: string;
  label: string;
  /** 图标标识（Sidebar ItemIcon 的 kind，保持既有图标体系） */
  icon: string;
  /** 精确匹配高亮（避免 /admin 吃掉 /admin/* 子页高亮） */
  exact?: boolean;
}

/** 菜单可见性：哪些角色能看到 */
export type Visibility = "all" | "admin";

/* ------------------------------------------------------------------ */
/* 用户区导航（所有登录用户可见；治理区按角色）                          */
/* ------------------------------------------------------------------ */

export const USER_NAV: NavGroup = {
  label: "工作区",
  items: [
    { href: "/ask", label: "知识问答", icon: "ask" },
    { href: "/documents", label: "文档库", icon: "docs" },
    { href: "/wiki", label: "Wiki 知识库", icon: "wiki" },
  ],
};

/** 治理中心：admin 侧唯一聚合入口（内部分子区，见 /admin 聚合页） */
export const GOV_CENTER: NavItem = {
  href: "/admin",
  label: "治理中心",
  icon: "gov",
  exact: true,
};

/** 治理中心内部子区（在 /admin 聚合页与侧边栏二级展开时共用）。
 *  注：「文档治理」= /admin 根页本身（列表+治理操作），不在此重复列出。 */
export const GOV_SECTIONS: NavItem[] = [
  { href: "/admin/review", label: "质量复核", icon: "review" },
  { href: "/admin/feedback", label: "反馈队列", icon: "feedback" },
  { href: "/admin/wiki", label: "Wiki 治理", icon: "wiki" },
  { href: "/admin/recycle", label: "回收站", icon: "trash" },
  { href: "/admin/spaces", label: "空间管理", icon: "folder" },
  { href: "/admin/identity", label: "身份与权限", icon: "users" },
  { href: "/admin/access", label: "授权矩阵", icon: "lock" },
  { href: "/admin/tenants", label: "租户管理", icon: "ops" },
  { href: "/admin/ops", label: "运维", icon: "ops" },
  { href: "/admin/metrics", label: "运营指标", icon: "chart" },
  { href: "/admin/quality", label: "质量运营", icon: "chart" },
  { href: "/admin/eval", label: "评测中心", icon: "chart" },
];

/* ------------------------------------------------------------------ */
/* 角色行为                                                            */
/* ------------------------------------------------------------------ */

/** 首页落地形态 */
export type LandingKind = "ask-first" | "task-first";

export interface RoleBehavior {
  /** 首页落地形态：ask-first=问答优先（搜索即首页）；task-first=今日任务 */
  landing: LandingKind;
  /** 是否展示治理入口（侧边栏「治理中心」+ 徽标） */
  showGovCenter: boolean;
}

const FALLBACK_BEHAVIOR: RoleBehavior = {
  landing: "ask-first",
  showGovCenter: false,
};

/** 已知角色的行为；未知角色走 fallback（最小暴露） */
const ROLE_BEHAVIORS: Record<KnownRole, RoleBehavior> = {
  "kb-admin": { landing: "task-first", showGovCenter: true },
};

/** 判定用户角色行为（多角色时：管理能力优先级最高） */
export function resolveBehavior(roles: string[] | undefined): RoleBehavior {
  if (!roles || roles.length === 0) return FALLBACK_BEHAVIOR;
  if (roles.includes("kb-admin")) return ROLE_BEHAVIORS["kb-admin"];
  return FALLBACK_BEHAVIOR;
}

/** 是否管理员（集中此判断，替代散落的 roles.includes("kb-admin")） */
export function isAdminRole(roles: string[] | undefined): boolean {
  return Boolean(roles?.includes("kb-admin"));
}
