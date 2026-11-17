"use client";

import { ErrorState } from "@/components/ui";

export default function MainError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorState
      title="页面出错了"
      detail={error.message || "发生未预期的错误，请重试。"}
      action={
        <button className="btn" type="button" onClick={reset}>
          重试
        </button>
      }
    />
  );
}
