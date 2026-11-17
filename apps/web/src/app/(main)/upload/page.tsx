import { requireSession } from "@/lib/auth";
import { UploadForm } from "./UploadForm";

export const dynamic = "force-dynamic";

export default async function UploadPage() {
  const session = await requireSession();
  return (
    <div>
      <h1 className="page-title">上传文档</h1>
      <p className="page-sub">
        文件先进入隔离区，经病毒扫描、解析与质检后建立索引；全程状态可在文档详情页查看。
      </p>
      <UploadForm isAdmin={session.me?.roles.includes("kb-admin") ?? false} />
    </div>
  );
}
