"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody } from "@/lib/types";

interface LineError {
  line: number;
  messages: string[];
}

/** 新建自建用例集：名称 + JSONL 粘贴导入；服务端逐行校验错误全量回显 */
export function NewCaseSetForm() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [jsonl, setJsonl] = useState("");
  const [errors, setErrors] = useState<LineError[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setErrors(null);
    setMessage(null);
    setWarnings([]);
    const res = await apiCall<
      { id: string; warnings?: string[] } & ApiErrorBody
    >("admin/eval/case-sets", {
      method: "POST",
      body: jsonBody({ name, description, cases_jsonl: jsonl }),
    });
    setBusy(false);
    if (res.ok) {
      setMessage("已创建");
      setWarnings(res.data.warnings ?? []);
      setName("");
      setDescription("");
      setJsonl("");
      router.refresh();
    } else {
      const detail = (res.data as { error?: { details?: LineError[] } }).error
        ?.details;
      if (Array.isArray(detail)) setErrors(detail);
      setMessage(res.data?.error?.message ?? `创建失败（HTTP ${res.status}）`);
    }
  }

  if (!open) {
    return (
      <button className="btn" onClick={() => setOpen(true)}>
        新建用例集
      </button>
    );
  }
  return (
    <div className="card">
      <h2 className="card-title">
        新建用例集
        <span className="hint">
          JSONL 粘贴导入；gold 引用指向本租户已发布文档
        </span>
      </h2>
      <div className="form-row">
        <div className="field">
          <label htmlFor="ev-name">名称</label>
          <input
            id="ev-name"
            type="text"
            value={name}
            maxLength={128}
            onChange={(e) => setName(e.target.value)}
            placeholder="如：财务制度问答回归集"
          />
        </div>
        <div className="field">
          <label htmlFor="ev-desc">说明（可选）</label>
          <input
            id="ev-desc"
            type="text"
            value={description}
            maxLength={2000}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor="ev-jsonl">用例（每行一条 JSON，结构同内置集）</label>
        <textarea
          id="ev-jsonl"
          rows={8}
          value={jsonl}
          onChange={(e) => setJsonl(e.target.value)}
          placeholder={
            '{"case_id":"c:001","snapshot":"live","question":"…","principal_fixture":"admin","as_of":null,"answerability":"answerable","gold_evidence":[{"doc_id":"…","version_id":"…","block_id":"…"}],"expected_answer":{"facts":["…"],"must_not":[]},"expect_mode":"answer","leak_markers":[],"tags":["fact"],"risk":"low","scenario":null}'
          }
        />
      </div>
      {errors && errors.length > 0 ? (
        <ul className="hint" style={{ color: "var(--danger, #b00)" }}>
          {errors.map((e, i) => (
            <li key={i}>
              {e.line > 0 ? `第 ${e.line} 行：` : ""}
              {e.messages.join("；")}
            </li>
          ))}
        </ul>
      ) : null}
      {warnings.map((w, i) => (
        <p key={i} className="hint">
          提示：{w}
        </p>
      ))}
      {message ? <p className="hint">{message}</p> : null}
      <div style={{ display: "flex", gap: 8 }}>
        <button
          className="btn"
          disabled={busy || !name || !jsonl}
          onClick={submit}
        >
          {busy ? "校验中…" : "提交（校验并保存）"}
        </button>
        <button className="btn ghost" onClick={() => setOpen(false)}>
          收起
        </button>
      </div>
    </div>
  );
}

/** 触发运行：provider（mock 默认 / real 需后端能力支持）、重排开关、limit */
export function RunCaseSetButton({
  caseSetId,
  caseSetSource,
  realAvailable,
}: {
  caseSetId: string;
  caseSetSource: "builtin" | "custom";
  realAvailable: boolean;
}) {
  const router = useRouter();
  const [provider, setProvider] = useState<"mock" | "real">("mock");
  const [useRerank, setUseRerank] = useState(true);
  const [limit, setLimit] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    const res = await apiCall<{ run_id: string } & ApiErrorBody>(
      "admin/eval/runs",
      {
        method: "POST",
        body: jsonBody({
          case_set_id: caseSetId,
          provider,
          use_rerank: useRerank,
          ...(limit > 0 ? { limit } : {}),
        }),
      },
    );
    setBusy(false);
    if (res.ok && res.data.run_id) {
      router.push(`/admin/eval/runs/${encodeURIComponent(res.data.run_id)}`);
    } else {
      setError(res.data?.error?.message ?? `触发失败（HTTP ${res.status}）`);
    }
  }

  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        alignItems: "center",
        flexWrap: "wrap",
      }}
    >
      <select
        aria-label="provider 模式"
        value={provider}
        onChange={(e) => setProvider(e.target.value as "mock" | "real")}
      >
        <option value="mock">mock（确定性链路）</option>
        <option value="real" disabled={!realAvailable}>
          real（真实 provider{realAvailable ? "" : "·未配置"}）
        </option>
      </select>
      <label className="hint" style={{ display: "inline-flex", gap: 4 }}>
        <input
          type="checkbox"
          checked={useRerank}
          onChange={(e) => setUseRerank(e.target.checked)}
        />
        重排
      </label>
      <input
        aria-label="用例数上限（0=全部）"
        type="text"
        inputMode="numeric"
        style={{ width: 90 }}
        value={limit === 0 ? "" : String(limit)}
        placeholder="limit 0"
        onChange={(e) => {
          const n = Number(e.target.value.replace(/[^0-9]/g, ""));
          setLimit(Number.isFinite(n) ? Math.min(1000, n) : 0);
        }}
      />
      <button
        className="btn"
        disabled={busy}
        onClick={run}
        title={
          caseSetSource === "builtin"
            ? "内置集运行会播种/清理独立评测租户（全局串行）"
            : "以你的管理员主体对活跃语料评分"
        }
      >
        {busy ? "触发中…" : "运行"}
      </button>
      {error ? <span className="hint">{error}</span> : null}
    </div>
  );
}

/** 删除自建用例集（内置集禁删） */
export function DeleteCaseSetButton({
  caseSetId,
  disabled,
}: {
  caseSetId: string;
  disabled: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function del() {
    if (!window.confirm("确认删除该用例集？历史运行记录将一并删除。")) return;
    setBusy(true);
    const res = await apiCall<ApiErrorBody>(
      `admin/eval/case-sets/${encodeURIComponent(caseSetId)}`,
      { method: "DELETE" },
    );
    setBusy(false);
    if (res.ok) router.refresh();
    else setError(res.data?.error?.message ?? `删除失败（HTTP ${res.status}）`);
  }
  return disabled ? null : (
    <>
      <button className="btn ghost" disabled={busy} onClick={del}>
        删除
      </button>
      {error ? <span className="hint">{error}</span> : null}
    </>
  );
}

/** 运行中/排队中的详情页每 5s 轮询刷新 */
export function AutoRefresh({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [enabled, router]);
  return enabled ? (
    <span className="hint">运行中，每 5 秒自动刷新…</span>
  ) : null;
}
