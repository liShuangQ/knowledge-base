import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "企业知识库",
  description: "可信 RAG 知识库（本地试点）",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>
        <div className="page">{children}</div>
      </body>
    </html>
  );
}
