import type { NextConfig } from "next";

// standalone：compose 内以 node server.js 运行（无 web 专属 workspace 依赖，产物自包含）
const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
};

export default nextConfig;
