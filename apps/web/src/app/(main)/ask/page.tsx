import { requireSession } from "@/lib/auth";
import { AskPanel } from "./AskPanel";

export const dynamic = "force-dynamic";

export default async function AskPage() {
  await requireSession();
  return (
    <div>
      <h1 className="page-title">知识问答</h1>
      <p className="page-sub">
        答案仅由通过引用校验的声明组成；每条引用都可打开证据原文定位（版本/页码/块）。
      </p>
      <AskPanel />
    </div>
  );
}
