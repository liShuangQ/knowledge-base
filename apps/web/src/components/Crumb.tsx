"use client";

/** 顶栏面包屑：由路由派生当前位置（信息架构方向A） */
import { usePathname } from "next/navigation";

/** 长前缀优先匹配；"/" 仅精确匹配首页 */
const CRUMBS: { prefix: string; label: string }[] = [
  { prefix: "/admin/review", label: "治理中心 / 质量复核" },
  { prefix: "/admin/feedback", label: "治理中心 / 反馈队列" },
  { prefix: "/admin/wiki", label: "治理中心 / Wiki 治理" },
  { prefix: "/admin/spaces", label: "治理中心 / 空间管理" },
  { prefix: "/admin/recycle", label: "治理中心 / 回收站" },
  { prefix: "/admin/identity", label: "治理中心 / 身份与权限" },
  { prefix: "/admin/access", label: "治理中心 / 授权矩阵" },
  { prefix: "/admin/eval", label: "治理中心 / 评测中心" },
  { prefix: "/admin/tenants", label: "治理中心 / 租户管理" },
  { prefix: "/admin/ops", label: "治理中心 / 运维" },
  { prefix: "/admin/metrics", label: "治理中心 / 运营指标" },
  { prefix: "/admin", label: "治理中心 / 文档治理" },
  { prefix: "/wiki/graph", label: "Wiki / 关系图" },
  { prefix: "/wiki", label: "Wiki 知识库" },
  { prefix: "/documents/", label: "文档库 / 文档详情" },
  { prefix: "/documents", label: "文档库" },
  { prefix: "/ask", label: "知识问答" },
  { prefix: "/upload", label: "上传文档" },
  { prefix: "/", label: "工作台" },
];

export function Crumb() {
  const pathname = usePathname();
  const hit = CRUMBS.find(({ prefix }) =>
    prefix === "/" ? pathname === "/" : pathname.startsWith(prefix),
  );
  return (
    <div className="topbar-crumb" aria-label="当前位置">
      {hit?.label ?? "工作台"}
    </div>
  );
}
