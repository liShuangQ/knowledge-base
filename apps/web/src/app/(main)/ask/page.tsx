import { requireSession } from "@/lib/auth";
import { AskPanel } from "./AskPanel";

export const dynamic = "force-dynamic";

export default async function AskPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  await requireSession();
  const { q } = await searchParams;
  return (
    <div>
      <div className="hero-band">
        <h1 className="page-title">知识问答</h1>
        <p className="page-sub">
          答案仅由通过引用校验的声明组成；每条引用都可打开证据原文定位（版本/页码/块）。
        </p>
      </div>
      {/* key=q：同一 /ask 路由上 q 变化时强制重挂，保证预填跟随最新参数 */}
      <AskPanel key={q ?? ""} initialQuestion={q ?? ""} />
    </div>
  );
}
