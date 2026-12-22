export function LoginForm() {
  return (
    <a
      className="btn"
      href="/api/auth/login"
      style={{ width: "100%", display: "block", textAlign: "center" }}
    >
      使用 Keycloak 登录
    </a>
  );
}
