"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** 服务端组件数据轮询（上传→扫描→解析→索引→发布 的状态机可视化随刷新更新） */
export function AutoRefresh({
  enabled,
  intervalMs = 3000,
}: {
  enabled: boolean;
  intervalMs?: number;
}) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [enabled, intervalMs, router]);
  return null;
}
