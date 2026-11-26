"use client";

/**
 * 文档库的批量操作条（产品化 P0-3，仅 kb-admin 看得到入口）。
 * 表格每行的勾选框由服务端渲染（class="doc-pick"），这里在点击动作时从 DOM 读取当前勾选的文档。
 * 本组件不做任何权限判断：两个批量接口都要求 kb-admin，全部在服务端裁决。
 */
import { useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody, SpaceView } from "@/lib/types";

const MAX_MOVE = 200;
const MAX_DELETE = 50;
const NOTICE_KEY = "kb.documents.batchNotice";

type Notice = { tone: "ok" | "danger"; text: string };

export function DocumentBatchBar({ spaces }: { spaces: SpaceView[] }) {
  const [spaceId, setSpaceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  // 成功后的结果提示经 sessionStorage 跨过整页刷新带回来，只显示一次
  useEffect(() => {
    const raw = window.sessionStorage.getItem(NOTICE_KEY);
    if (!raw) return;
    window.sessionStorage.removeItem(NOTICE_KEY);
    try {
      setNotice(JSON.parse(raw) as Notice);
    } catch {
      // 不是我们写的内容：忽略
    }
  }, []);

  /** 批量操作成功后整页刷新。不用 router.refresh()：实测它并不保证重新取数——
   *  三次里有两次数没有发出请求，表格停在操作前的内容（服务端渲染的表格数据只有重新取数才会变） */
  function reloadWithNotice(tone: Notice["tone"], text: string) {
    window.sessionStorage.setItem(NOTICE_KEY, JSON.stringify({ tone, text }));
    window.location.reload();
  }

  function picked(): string[] {
    return Array.from(
      document.querySelectorAll<HTMLInputElement>("input.doc-pick:checked"),
    ).map((el) => el.value);
  }

  async function move() {
    const ids = picked();
    if (ids.length === 0 || !spaceId) return;
    const target = spaces.find((s) => s.space_id === spaceId)?.name ?? spaceId;
    if (
      !window.confirm(
        `把选中的 ${ids.length} 篇文档移到空间「${target}」？移动后它们继承这个空间的授权规则，立即生效。`,
      )
    ) {
      return;
    }
    setBusy(true);
    setNotice(null);
    const res = await apiCall<
      { moved: string[]; unchanged: number } & ApiErrorBody
    >("admin/documents/move", {
      method: "POST",
      body: jsonBody({ doc_ids: ids, space_id: spaceId }),
    });
    setBusy(false);
    if (res.ok) {
      reloadWithNotice(
        "ok",
        `已把 ${res.data.moved.length} 篇文档移到空间「${target}」` +
          (res.data.unchanged > 0
            ? `，另有 ${res.data.unchanged} 篇本来就在这个空间`
            : "") +
          "。授权判定立即按新空间的规则执行；检索索引异步更新，更新前新继承的权限可能暂时搜不到。",
      );
    } else {
      setNotice({
        tone: "danger",
        text: res.data.error?.message ?? `移动失败（HTTP ${res.status}）`,
      });
    }
  }

  async function remove() {
    const ids = picked();
    if (ids.length === 0) return;
    const reason = window.prompt(
      `删除选中的 ${ids.length} 篇文档？所有版本会被阻断并落墓碑，引用与关联反馈随之失效；这个操作不能撤销。请填写删除原因：`,
      "批量删除",
    );
    if (reason === null) return;
    if (!window.confirm(`确认删除这 ${ids.length} 篇文档？`)) return;
    setBusy(true);
    setNotice(null);
    const res = await apiCall<
      {
        deleted: string[];
        failed: { doc_id: string; message: string }[];
      } & ApiErrorBody
    >("admin/documents/delete", {
      method: "POST",
      body: jsonBody({
        doc_ids: ids.slice(0, MAX_DELETE),
        reason: reason.trim() || "批量删除",
      }),
    });
    setBusy(false);
    if (res.ok) {
      const failed = res.data.failed ?? [];
      reloadWithNotice(
        failed.length > 0 ? "danger" : "ok",
        `已删除 ${res.data.deleted.length} 篇文档` +
          (failed.length > 0
            ? `；${failed.length} 篇没有删掉：${failed.map((f) => `${f.doc_id}（${f.message}）`).join("、")}`
            : "") +
          "。删除后引用与反馈已级联失效。",
      );
    } else {
      setNotice({
        tone: "danger",
        text: res.data.error?.message ?? `删除失败（HTTP ${res.status}）`,
      });
    }
  }

  return (
    <div className="idm-batch" role="region" aria-label="批量操作">
      <span>
        勾选文档后批量操作（移动一次最多 {MAX_MOVE} 篇，删除一次最多{" "}
        {MAX_DELETE} 篇）
      </span>
      <label className="hint" htmlFor="batch-space">
        移动到
      </label>
      <select
        id="batch-space"
        value={spaceId}
        onChange={(e) => setSpaceId(e.target.value)}
      >
        <option value="">选择目标空间…</option>
        {spaces.map((s) => (
          <option key={s.space_id} value={s.space_id}>
            {s.name}
          </option>
        ))}
      </select>
      <button
        className="btn"
        type="button"
        disabled={busy || !spaceId}
        onClick={() => void move()}
      >
        移动选中的文档
      </button>
      <button
        className="btn danger"
        type="button"
        disabled={busy}
        onClick={() => void remove()}
      >
        删除选中的文档…
      </button>
      {notice ? (
        <div
          className={`alert ${notice.tone}`}
          role={notice.tone === "ok" ? "status" : "alert"}
        >
          {notice.text}
        </div>
      ) : null}
    </div>
  );
}
