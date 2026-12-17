/**
 * P1-13：租户管理控制台（kb-platform，ADR-0009 全局数据）。
 * 服务端取列表初值（无 layout 级角色拦截——admin/layout 只要求 kb-admin，
 * 这里页面级再要求 kb-platform，与 OpsActions 索引重建同口径）。
 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type { TenantListItem } from "@/lib/types";
import { TenantAdmin } from "./TenantAdmin";
import { ApiErrorState } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function TenantsPage() {
  const session = await requireSession();
  const isPlatform = session.me?.roles?.includes("kb-platform") ?? false;
  if (!isPlatform) {
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">租户管理</h1>
          <p className="page-sub">平台级控制台（kb-platform）</p>
        </div>
        <ApiErrorState
          code="403"
          message="租户管理是平台级操作，需要 kb-platform 角色"
        />
      </div>
    );
  }
  try {
    const data = await apiJson<{ items: TenantListItem[] }>(
      "/admin/platform/tenants",
      { token: session.access_token },
    );
    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">租户管理</h1>
          <p className="page-sub">
            全部租户的状态、配额与用量；禁用后该租户登录即刻失效（数据保留）
          </p>
        </div>
        <TenantAdmin initialItems={data.items ?? []} />
        <div className="card">
          <h2 className="card-title">
            说明
            <span className="hint">租户创建走各租户管理员入口</span>
          </h2>
          <p className="muted" style={{ fontSize: 13 }}>
            「创建租户」由租户级管理员经 POST /admin/tenants
            幂等创建（限本租户， H1
            加固口径）；平台侧这里负责全局视图：禁用/启用、配额调整。
            所有平台操作记入安全审计（platform.tenant_status）。
          </p>
        </div>
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
