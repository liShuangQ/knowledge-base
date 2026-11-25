import { apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import type { SpaceView } from "@/lib/types";
import { UploadForm } from "./UploadForm";

export const dynamic = "force-dynamic";

export default async function UploadPage() {
  const session = await requireSession();
  // 当前身份可上传的空间（产品化 P0-2）。取不到时表单只落默认空间——
  // 能不能写某个空间由服务端在上传事务内裁决，这里只是把可选项列出来
  const spaces = await apiJson<{ items: SpaceView[] }>("/spaces", {
    token: session.access_token,
  }).catch(() => null);
  return (
    <div>
      <h1 className="page-title">上传文档</h1>
      <p className="page-sub">
        文件先进入隔离区，经病毒扫描、解析与质检后建立索引；全程状态可在文档详情页查看。
      </p>
      <UploadForm
        isAdmin={session.me?.roles.includes("kb-admin") ?? false}
        spaces={spaces?.items ?? []}
      />
    </div>
  );
}
