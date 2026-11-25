/**
 * 空间管理（admin）：空间的增删改 + 空间级授权（产品化 P0-2，ADR-0007）。
 * 页面只承载标题与语义说明；数据与操作在客户端面板里经 BFF 代理完成。
 * 本页不做任何权限判断：管理区壳（layout）只管显隐，空间归属、规则合法性、
 * 变更是否即时生效全部由服务端裁决。
 */
import { SpacesPanel } from "./SpacesPanel";

export const dynamic = "force-dynamic";

export default function SpacesAdminPage() {
  return (
    <div>
      <div className="page-head">
        <h1 className="page-title">空间管理</h1>
        <p className="page-sub">
          空间是租户下的第一级分区：在空间上给用户组授权，空间内的全部文档立即继承。
          上传时选空间，或在文档治理里把文档移到别的空间。
        </p>
      </div>
      <SpacesPanel />
    </div>
  );
}
