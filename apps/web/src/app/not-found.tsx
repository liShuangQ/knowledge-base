import Link from "next/link";

export default function GlobalNotFound() {
  return (
    <div className="login-wrap">
      <div className="login-card" style={{ textAlign: "center" }}>
        <h1>404</h1>
        <p className="sub">页面不存在。</p>
        <Link className="btn" href="/documents">
          返回首页
        </Link>
      </div>
    </div>
  );
}
