import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { Forbidden } from "@/components/ui";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  if (!session.me?.roles.includes("kb-admin")) {
    return <Forbidden />;
  }
  return (
    <div>
      <h1 className="page-title">管理</h1>
      <p className="page-sub">
        文档治理、复核队列、反馈待审、Wiki 治理、运维与评测中心（仅 kb-admin
        可见）
      </p>
      <nav className="tabs" aria-label="管理子页">
        <Link href="/admin">文档治理</Link>
        <Link href="/admin/review">质量复核</Link>
        <Link href="/admin/feedback">反馈队列</Link>
        {/* /admin/wiki 目标页在 prod 构建下软导航被 Next 打包 bug 静默中止（直链正常），
            用原生 <a> 整页加载规避；其余页签保留 Link 软导航 */}
        <a href="/admin/wiki">Wiki 治理</a>
        <Link href="/admin/ops">运维</Link>
        <Link href="/admin/eval">评测中心</Link>
      </nav>
      {children}
    </div>
  );
}
