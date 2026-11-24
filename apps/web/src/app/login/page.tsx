import { redirect } from "next/navigation";
import { ensureSession } from "@/lib/auth";
import { LoginForm } from "./LoginForm";

export default async function LoginPage() {
  const session = await ensureSession();
  // 已登录访问登录页 → 工作台（信息架构方向A 的统一落地页）
  if (session) redirect("/");
  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>企业知识库</h1>
        <div className="sub">请使用测试 IdP（Keycloak）账号登录</div>
        <LoginForm />
        <div className="test-accounts">
          本地测试账号（密码均为 <code>用户名-local-dev</code>）：
          <br />
          <code>admin</code> 管理员 · <code>alice</code> 财务组 ·{" "}
          <code>bob</code> 人事组 · <code>carol</code> 财务+人事 ·{" "}
          <code>erin</code> 租户 B
        </div>
      </div>
    </div>
  );
}
