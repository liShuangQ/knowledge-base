/**
 * 授权矩阵（admin）：文档 × 主体的授权规则一览与批量编辑（产品化 P0-1）。
 * 页面只承载标题与语义说明；矩阵本身是客户端组件（表格大、交互密，数据经 BFF 代理取）。
 * 本页不做任何权限判断：读写均由服务端 PDP / 管理面校验裁决。
 */
import { AccessMatrix } from "./AccessMatrix";

export const dynamic = "force-dynamic";

export default function AccessPage() {
  return (
    <div>
      <div className="page-head">
        <h1 className="page-title">授权矩阵</h1>
        <p className="page-sub">
          行是文档，列是用户组或用户；在交叉格上设置「允许 /
          拒绝」，或勾选多篇文档后批量应用。
        </p>
      </div>
      <AccessMatrix />
    </div>
  );
}
