"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiCall, jsonBody } from "@/lib/client";
import type { ApiErrorBody, FeedbackReviewItem } from "@/lib/types";

function splitList(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function FeedbackTriage({ item }: { item: FeedbackReviewItem }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [note, setNote] = useState("");
  const [question, setQuestion] = useState(item.question_summary ?? "");
  const [facts, setFacts] = useState("");
  const [mustNot, setMustNot] = useState("");
  const [tags, setTags] = useState("feedback");
  const [goldJson, setGoldJson] = useState("");
  const [expectMode, setExpectMode] = useState<"answer" | "refusal">("answer");

  async function triage(
    action: "resolve" | "dismiss" | "promote_to_eval",
    extra?: Record<string, unknown>,
  ) {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await apiCall<ApiErrorBody & { status?: string }>(
        `feedback/${encodeURIComponent(item.feedback_id)}/triage`,
        {
          method: "POST",
          body: jsonBody({ action, note: note.trim() || undefined, ...extra }),
        },
      );
      if (!res.ok) {
        setError(res.data?.error?.message ?? `操作失败（HTTP ${res.status}）`);
        return;
      }
      setDone(
        action === "promote_to_eval"
          ? "已转为评测用例（可在评测中心「反馈纠正入库」查看并运行）"
          : action === "resolve"
            ? "已标记为解决"
            : "已忽略该反馈",
      );
      setPromoting(false);
      router.refresh();
    } catch {
      setError("网络错误：操作未完成");
    } finally {
      setBusy(false);
    }
  }

  async function promote(e: React.FormEvent) {
    e.preventDefault();
    let gold: unknown = undefined;
    if (goldJson.trim()) {
      try {
        gold = JSON.parse(goldJson);
      } catch {
        setError("gold_evidence 不是合法 JSON");
        return;
      }
    }
    await triage("promote_to_eval", {
      case: {
        question: question.trim(),
        facts: splitList(facts),
        must_not: splitList(mustNot),
        tags: splitList(tags),
        expect_mode: expectMode,
        answerability: expectMode === "refusal" ? "unanswerable" : "answerable",
        ...(gold !== undefined ? { gold_evidence: gold } : {}),
      },
    });
  }

  if (item.status === "promoted") {
    return (
      <p className="hint" style={{ marginBottom: 0 }}>
        已转入评测用例{" "}
        <span className="mono">{item.promoted_case_id ?? "—"}</span>
        {item.promoted_case_set_id ? (
          <>
            {" "}
            · 用例集 <span className="mono">{item.promoted_case_set_id}</span>
          </>
        ) : null}
      </p>
    );
  }

  return (
    <div style={{ marginTop: 10 }}>
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}
      {done ? (
        <div className="alert ok" role="status">
          {done}
        </div>
      ) : null}
      <div className="field">
        <label htmlFor={`note-${item.feedback_id}`}>
          处理备注（可选，≤500 字符）
        </label>
        <input
          id={`note-${item.feedback_id}`}
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={500}
          placeholder="例如：已核对制度 2026 版，确认答案过期"
        />
      </div>
      <div className="row-actions">
        <button
          className="btn small"
          type="button"
          disabled={busy}
          onClick={() => void triage("resolve")}
        >
          标记已解决
        </button>{" "}
        <button
          className="btn ghost small"
          type="button"
          disabled={busy}
          onClick={() => void triage("dismiss")}
        >
          忽略
        </button>{" "}
        <button
          className="btn ghost small"
          type="button"
          disabled={busy}
          onClick={() => setPromoting((v) => !v)}
        >
          {promoting ? "收起评测入库" : "转为评测用例"}
        </button>
      </div>

      {promoting ? (
        <form onSubmit={promote} style={{ marginTop: 12 }}>
          <div className="form-row">
            <div className="field" style={{ flex: 2 }}>
              <label htmlFor={`q-${item.feedback_id}`}>问题</label>
              <input
                id={`q-${item.feedback_id}`}
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                maxLength={500}
                required
              />
            </div>
            <div className="field" style={{ flex: "0 0 160px" }}>
              <label htmlFor={`mode-${item.feedback_id}`}>期望行为</label>
              <select
                id={`mode-${item.feedback_id}`}
                value={expectMode}
                onChange={(e) =>
                  setExpectMode(e.target.value as "answer" | "refusal")
                }
              >
                <option value="answer">应回答</option>
                <option value="refusal">应拒答</option>
              </select>
            </div>
          </div>
          <div className="form-row">
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`facts-${item.feedback_id}`}>
                期望事实（逗号分隔）
                <span className="hint">数值/编号会做硬匹配</span>
              </label>
              <input
                id={`facts-${item.feedback_id}`}
                type="text"
                value={facts}
                onChange={(e) => setFacts(e.target.value)}
                placeholder="650, 120"
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`must-${item.feedback_id}`}>
                禁止出现（逗号分隔）
              </label>
              <input
                id={`must-${item.feedback_id}`}
                type="text"
                value={mustNot}
                onChange={(e) => setMustNot(e.target.value)}
                placeholder="100"
              />
            </div>
            <div className="field" style={{ flex: "0 0 180px" }}>
              <label htmlFor={`tags-${item.feedback_id}`}>标签</label>
              <input
                id={`tags-${item.feedback_id}`}
                type="text"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor={`gold-${item.feedback_id}`}>
              gold_evidence（可选 JSON）
              <span className="hint">
                留空则复用该反馈关联的原文证据块；证据失效时必须手动填写
              </span>
            </label>
            <textarea
              id={`gold-${item.feedback_id}`}
              value={goldJson}
              onChange={(e) => setGoldJson(e.target.value)}
              rows={2}
              placeholder='[{"doc_id":"doc:...","version_id":"ver:...","block_id":"blk:..."}]'
            />
          </div>
          <div className="row-actions">
            <button className="btn small" type="submit" disabled={busy}>
              {busy ? "提交中…" : "确认转入评测集"}
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
