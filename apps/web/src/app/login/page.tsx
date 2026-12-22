import { redirect } from "next/navigation";
import { peekSession } from "@/lib/auth";
import { LoginForm } from "./LoginForm";

const ERROR_MESSAGES: Record<string, string> = {
  forbidden: "所属租户不可用，请联系管理员",
  state: "登录会话已过期，请重新登录",
  auth: "登录失败，请重试",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  // 只读地看一眼：server component 不能写 Cookie，登录态失效时不去续期，
  // 直接显示登录表单（登录成功会覆盖旧的登录态）
  const check = await peekSession();
  // 已登录访问登录页 → 工作台（信息架构方向A 的统一落地页）
  if (check?.valid) redirect("/");
  const { error } = await searchParams;
  const errorMessage = error
    ? (ERROR_MESSAGES[error] ?? ERROR_MESSAGES.auth)
    : null;
  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>企业知识库</h1>
        <div className="sub">请使用测试 IdP（Keycloak）账号登录</div>
        {errorMessage ? (
          <div className="alert danger" role="alert">
            {errorMessage}
          </div>
        ) : null}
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
