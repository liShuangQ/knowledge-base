"use server";

/**
 * Wiki 治理的 Server Action（Step 9 修复：原客户端组件 WikiRecompile 在
 * prod 构建下破坏 App Router 软导航——点击「Wiki 治理」页签后路由提交被
 * 静默中止，URL 停留原地。改为 Server Action 表单：零客户端 JS，问题类别
 * 消失；表单提交由服务端执行 POST /wiki/recompile 后 revalidate 本页）。
 */
import { revalidatePath } from "next/cache";
import { apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";

export async function triggerRecompile(formData: FormData): Promise<void> {
  const session = await requireSession();
  const docId = String(formData.get("doc_id") ?? "").trim();
  try {
    await apiJson("wiki/recompile", {
      method: "POST",
      body: docId ? { doc_id: docId } : {},
      token: session.access_token,
    });
  } catch {
    // doc_id 无效等情况：不抛错误页；任务是否入队以页面数据为准（管理端输入）
  }
  revalidatePath("/admin/wiki");
}
