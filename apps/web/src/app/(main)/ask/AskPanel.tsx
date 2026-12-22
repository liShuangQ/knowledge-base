"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { SafeMarkdown } from "@/components/SafeMarkdown";
import { StageBar } from "@/components/StageBar";
import { apiCall, jsonBody } from "@/lib/client";
import {
  FEEDBACK_TYPE_LABELS,
  REFUSAL_LABELS,
  RETRIEVAL_STRATEGY_LABELS,
} from "@/lib/constants";
import { shortId } from "@/lib/format";
import { AGENT_STAGES, QUERY_STAGES, type StageKind } from "@/lib/stages";
import { streamQuery } from "@/lib/sse";
import type {
  AgentQueryResult,
  ApiErrorBody,
  EvidenceDetail,
  EvidenceItemView,
  QueryResult,
  RetrievalStrategyKey,
  SpaceView,
} from "@/lib/types";

type FeedbackType = "helpful" | "not_helpful" | "outdated";

/** Agent 深度回答的附加信息行（P1-9 ①：工具调用数/停止原因/降级态） */
function agentMetaNote(result: AgentQueryResult): string | null {
  const a = result.meta.agent;
  if (!a) return null;
  const bits: string[] = [];
  bits.push(`工具调用 ${a.tool_calls} 次`);
  if (typeof a.denied_tool_calls === "number" && a.denied_tool_calls > 0) {
    bits.push(`被拒 ${a.denied_tool_calls} 次`);
  }
  if (a.stop_reason) {
    bits.push(
      a.stop_reason === "budget_exhausted"
        ? "预算耗尽"
        : a.stop_reason === "aborted"
          ? "已取消"
          : `停止原因 ${a.stop_reason}`,
    );
  }
  if (a.degraded) bits.push("降级兜底");
  return `深度回答 · ${bits.join(" · ")}`;
}

export function AskPanel({
  initialQuestion = "",
  spaces = [],
}: {
  initialQuestion?: string;
  spaces?: SpaceView[];
}) {
  // initialQuestion：工作台快捷提问经 GET /ask?q=… 带入（不自动发起查询）
  const [question, setQuestion] = useState(initialQuestion);
  const [asOf, setAsOf] = useState("");
  const [domain, setDomain] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [deep, setDeep] = useState(false);
  const [strategy, setStrategy] = useState<RetrievalStrategyKey>("auto");
  const [includeWiki, setIncludeWiki] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [stageKind, setStageKind] = useState<"query" | "agent">("query");
  const [stageCur, setStageCur] = useState(-1);
  const abortRef = useRef<AbortController | null>(null);
  const [activeEvidence, setActiveEvidence] = useState<EvidenceItemView | null>(
    null,
  );
  const [evidenceDetail, setEvidenceDetail] = useState<
    EvidenceDetail | { gone: true } | null
  >(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [feedbackDone, setFeedbackDone] = useState<FeedbackType | null>(null);
  const [feedbackNote, setFeedbackNote] = useState<string | null>(null);

  async function ask(e: React.FormEvent) {
    e.preventDefault();
    if (question.trim().length < 2) {
      setError("问题至少 2 个字符");
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    setActiveEvidence(null);
    setEvidenceDetail(null);
    setFeedbackDone(null);
    setFeedbackNote(null);
    // 阶段条初始化：deep 模式走 Agent 阶段集；进度索引从 0 起
    const kind: "query" | "agent" = deep ? "agent" : "query";
    setStageKind(kind);
    setStageCur(0);
    const abort = new AbortController();
    abortRef.current = abort;
    // Agent 的阶段会多轮循环（planning↔executing↔assessing 往返）：进度单调推进
    // （只取历史最大索引），既表达「仍在检索循环中」又避免视觉回跳
    let maxIdx = 0;
    const body = {
      question: question.trim(),
      strategy,
      include_wiki: includeWiki,
      ...(asOf ? { as_of: asOf } : {}),
      ...(domain.trim() ? { domain: domain.trim() } : {}),
      ...(spaceId ? { space_id: spaceId } : {}),
    };
    try {
      await streamQuery<StageKind, QueryResult>(
        deep ? "agent/query/stream" : "query/stream",
        body,
        {
          onProgress: (stage) => {
            const list = kind === "query" ? QUERY_STAGES : AGENT_STAGES;
            const idx = (list as readonly string[]).indexOf(stage);
            if (idx >= 0) {
              maxIdx = Math.max(maxIdx, idx);
              setStageCur(maxIdx);
            }
          },
          onResult: (r) => setResult(r),
          onError: (err) => {
            if (abort.signal.aborted) return; // 用户主动取消不算错误
            setError(err.message);
          },
        },
        abort.signal,
      );
    } catch (err) {
      if (!abort.signal.aborted) {
        setError(
          err instanceof Error && err.name === "AbortError"
            ? "已取消"
            : "网络错误：查询未能完成",
        );
      }
    } finally {
      abortRef.current = null;
      setStageCur(-1);
      setBusy(false);
    }
  }

  function cancel() {
    abortRef.current?.abort();
  }

  async function openEvidence(ev: EvidenceItemView) {
    setActiveEvidence(ev);
    setEvidenceDetail(null);
    setDetailBusy(true);
    try {
      const res = await apiCall<EvidenceDetail & ApiErrorBody>(
        `query/evidence/${encodeURIComponent(ev.evidence_id)}`,
      );
      setEvidenceDetail(res.ok ? res.data : { gone: true });
    } catch {
      setEvidenceDetail({ gone: true });
    } finally {
      setDetailBusy(false);
    }
  }

  async function sendFeedback(type: FeedbackType) {
    if (!result) return;
    setFeedbackNote(null);
    try {
      const res = await apiCall<ApiErrorBody & { feedback_id?: string }>(
        "feedback",
        {
          method: "POST",
          body: jsonBody({
            query_id: result.query_id,
            answer_hash: result.answer_hash,
            evidence_ids: result.evidence.map((e) => e.evidence_id),
            feedback_type: type,
            // 只提交脱敏摘要（服务端再裁剪到 64 字符；不提交答案/证据内容）
            question_summary: question.trim().slice(0, 64),
          }),
        },
      );
      if (res.ok) {
        setFeedbackDone(type);
        setFeedbackNote("已记录，感谢反馈（进入待审核队列）");
      } else if (res.status === 409) {
        setFeedbackNote("该次查询已失效（答案已更新），请重新提问后再反馈");
      } else {
        setFeedbackNote(res.data?.error?.message ?? "反馈提交失败");
      }
    } catch {
      setFeedbackNote("网络错误：反馈未能提交");
    }
  }

  const evidenceOf = (id: string) =>
    result?.evidence.find((e) => e.evidence_id === id);

  return (
    <>
      <form onSubmit={ask} className="card" noValidate>
        {error ? (
          <div className="alert danger" role="alert">
            {error}
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="ask-question">问题</label>
          <textarea
            id="ask-question"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="例如：差旅住宿报销上限是多少？"
            maxLength={500}
          />
        </div>
        <div className="form-row">
          <div className="field" style={{ flex: "0 0 220px" }}>
            <label htmlFor="ask-asof">
              业务有效时间（可选）
              <span className="hint">按文档生效时间过滤</span>
            </label>
            <input
              id="ask-asof"
              type="date"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: "0 0 240px" }}>
            <label htmlFor="ask-domain">
              业务域（可选）
              <span className="hint">只在该业务域的文档内作答</span>
            </label>
            <input
              id="ask-domain"
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="如 finance；留空不限"
            />
          </div>
          {spaces.length > 0 ? (
            <div className="field" style={{ flex: "0 0 190px" }}>
              <label htmlFor="ask-space">
                空间（可选）
                <span className="hint">只在所选空间内作答</span>
              </label>
              <select
                id="ask-space"
                value={spaceId}
                onChange={(e) => setSpaceId(e.target.value)}
                disabled={busy}
              >
                <option value="">全部可见空间</option>
                {spaces.map((s) => (
                  <option key={s.space_id} value={s.space_id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="field" style={{ flex: "0 0 190px" }}>
            <label htmlFor="ask-strategy">
              检索方式
              <span className="hint">影响原文召回通道</span>
            </label>
            <select
              id="ask-strategy"
              value={strategy}
              onChange={(e) =>
                setStrategy(e.target.value as RetrievalStrategyKey)
              }
              disabled={busy}
            >
              {(
                Object.keys(RETRIEVAL_STRATEGY_LABELS) as RetrievalStrategyKey[]
              ).map((key) => (
                <option key={key} value={key}>
                  {RETRIEVAL_STRATEGY_LABELS[key]}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ flex: "0 0 auto", alignSelf: "end" }}>
            <label
              className="deep-toggle"
              htmlFor="ask-wiki"
              title="Wiki 辅助：把 Wiki claim 作为导航并回查原文证据；事实引用仍来自原文。"
            >
              <input
                id="ask-wiki"
                type="checkbox"
                checked={includeWiki}
                onChange={(e) => setIncludeWiki(e.target.checked)}
                disabled={busy}
              />
              Wiki 辅助
            </label>
          </div>
          <div className="field" style={{ flex: "0 0 auto", alignSelf: "end" }}>
            <label
              className="deep-toggle"
              htmlFor="ask-deep"
              title="深度回答：多步检索 + 评估证据充分性，耗时更长但更完整（Agent 模式）"
            >
              <input
                id="ask-deep"
                type="checkbox"
                checked={deep}
                onChange={(e) => setDeep(e.target.checked)}
                disabled={busy}
              />
              深度回答
            </label>
          </div>
          <div className="field" style={{ flex: "0 0 auto" }}>
            <label>&nbsp;</label>
            <button className="btn" type="submit" disabled={busy}>
              {busy
                ? deep
                  ? "深度检索中…"
                  : "检索中…"
                : deep
                  ? "深度提问"
                  : "提问"}
            </button>
          </div>
        </div>
      </form>

      {busy ? (
        <StageBar
          stages={stageKind === "query" ? QUERY_STAGES : AGENT_STAGES}
          current={stageCur}
          onCancel={cancel}
        />
      ) : null}

      {result ? (
        <div className="grid-2">
          <div>
            {result.mode === "refusal" ? (
              <div className="card">
                <div className="alert warn">
                  本次未作答：
                  {REFUSAL_LABELS[result.refusal_reason ?? ""] ??
                    result.refusal_reason}
                </div>
              </div>
            ) : result.mode === "degraded" ? (
              <div className="card answer-block">
                <div className="alert warn">
                  AI 生成暂不可用——以下为证据原文摘录（未经 AI 综合），每条仍可
                  点开证据验证；生成服务恢复后将恢复完整回答。
                </div>
                <SafeMarkdown text={result.answer ?? ""} />
                <div className="section-divider">
                  <strong>引用声明（{result.claims.length}）</strong>
                  <ol style={{ marginTop: 8, paddingLeft: 20 }}>
                    {result.claims.map((c, i) => (
                      <li key={i} style={{ marginBottom: 8 }}>
                        {c.text}
                        <span className="claim-evidence">
                          {c.evidence_ids.map((id, j) => (
                            <button
                              key={id}
                              type="button"
                              className="chip-btn"
                              title="打开证据"
                              onClick={() => {
                                const ev = evidenceOf(id);
                                if (ev) void openEvidence(ev);
                              }}
                            >
                              [{i + 1}-{j + 1}]
                            </button>
                          ))}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            ) : (
              <div className="card answer-block">
                <div
                  className={`alert ${result.mode === "partial" ? "warn" : "ok"}`}
                >
                  {result.mode === "partial"
                    ? "部分回答：存在缺口或被删除的声明，见下方 gaps"
                    : "回答完成"}
                </div>
                <SafeMarkdown text={result.answer} />
                {result.claims.length > 0 ? (
                  <div className="section-divider">
                    <strong>引用声明（{result.claims.length}）</strong>
                    <ol style={{ marginTop: 8, paddingLeft: 20 }}>
                      {result.claims.map((c, i) => (
                        <li key={i} style={{ marginBottom: 8 }}>
                          {c.text}
                          <span className="claim-evidence">
                            {c.evidence_ids.map((id, j) => (
                              <button
                                key={id}
                                type="button"
                                className="chip-btn"
                                title="打开证据"
                                onClick={() => {
                                  const ev = evidenceOf(id);
                                  if (ev) void openEvidence(ev);
                                }}
                              >
                                [{i + 1}-{j + 1}]
                              </button>
                            ))}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : null}
                {result.gaps.length > 0 ? (
                  <div>
                    <strong>缺口</strong>
                    <ul style={{ marginTop: 6, paddingLeft: 20 }}>
                      {result.gaps.map((g, i) => (
                        <li key={i} className="muted">
                          {g}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {result.wiki && result.wiki.length > 0 ? (
                  <div className="section-divider">
                    <strong>相关知识（Wiki · {result.wiki.length} 条）</strong>
                    <p
                      className="muted"
                      style={{ fontSize: 12, margin: "4px 0 8px" }}
                    >
                      从已发布文档汇编的知识页中，与该问题相关的知识点
                    </p>
                    <ol className="wiki-claims">
                      {result.wiki.map((w) => (
                        <li key={w.claim_id} className="wiki-claim">
                          <p className="wiki-claim-text">{w.text}</p>
                          <div className="wiki-claim-sources">
                            <Link
                              href={`/wiki?select=${encodeURIComponent(w.page_id)}`}
                              className="wiki-src"
                            >
                              {w.page_title ?? w.entity_name}（知识页）
                            </Link>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : null}
                {result.conflicts.length > 0 ? (
                  <div className="alert warn" style={{ marginTop: 10 }}>
                    <strong>证据冲突</strong>
                    <ul style={{ margin: "6px 0 0", paddingLeft: 20 }}>
                      {result.conflicts.map((c, i) => (
                        <li key={i}>{c.description}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <div className="feedback-bar">
                  <span className="muted">这次回答对您有帮助吗？</span>
                  {(["helpful", "not_helpful", "outdated"] as const).map(
                    (t) => (
                      <button
                        key={t}
                        type="button"
                        className={`btn small${feedbackDone === t ? "" : " ghost"}`}
                        disabled={feedbackDone !== null}
                        onClick={() => void sendFeedback(t)}
                      >
                        {FEEDBACK_TYPE_LABELS[t]}
                      </button>
                    ),
                  )}
                  {feedbackNote ? (
                    <span className={feedbackDone ? "done" : "muted"}>
                      {feedbackNote}
                    </span>
                  ) : null}
                </div>
              </div>
            )}
            <div className="card">
              <div className="muted" style={{ fontSize: 12 }}>
                {(() => {
                  const ar = result as AgentQueryResult;
                  const note = ar.meta.agent ? agentMetaNote(ar) : null;
                  return (
                    <>
                      {note ? (
                        <div className="agent-meta" style={{ marginBottom: 4 }}>
                          {ar.meta.agent?.degraded ? "⚠️ " : ""}
                          {note}
                        </div>
                      ) : null}
                      查询 {shortId(result.query_id, 14, 8)} · 路由{" "}
                      {result.meta.route} · 模型 {result.meta.model}
                      {result.meta.strategy
                        ? ` · 检索 ${RETRIEVAL_STRATEGY_LABELS[result.meta.strategy] ?? result.meta.strategy}`
                        : ""}
                      {result.meta.wiki_enabled !== undefined
                        ? ` · Wiki 辅助${result.meta.wiki_enabled ? "开启" : "关闭"}`
                        : ""}
                      {result.meta.filters &&
                      (result.meta.filters.space_id ||
                        result.meta.filters.domain ||
                        result.meta.filters.source_type ||
                        result.meta.filters.authority_level ||
                        result.meta.filters.tags.length > 0)
                        ? ` · 筛选 ${[
                            result.meta.filters.space_id
                              ? `空间=${result.meta.filters.space_id}`
                              : null,
                            result.meta.filters.domain
                              ? `域=${result.meta.filters.domain}`
                              : null,
                            result.meta.filters.source_type
                              ? `来源=${result.meta.filters.source_type}`
                              : null,
                            result.meta.filters.authority_level
                              ? `权威=${result.meta.filters.authority_level}`
                              : null,
                            result.meta.filters.tags.length > 0
                              ? `标签=${result.meta.filters.tags.join(",")}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" ")}`
                        : ""}
                      {result.meta.rerank_degraded
                        ? " · 重排降级（cross-encoder 不可用，已退回确定性排序）"
                        : ""}
                      {` · 召回 BM25=${result.meta.recalls.bm25} 向量=${result.meta.recalls.vector}`}
                      {result.meta.dropped_claims > 0
                        ? ` · 删除未通过校验的声明 ${result.meta.dropped_claims} 条`
                        : ""}
                    </>
                  );
                })()}
              </div>
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">
              证据（{result.evidence.length}）
              <span className="hint">点击查看原文定位</span>
            </h2>
            {result.evidence.length === 0 ? (
              <p className="muted">本次没有进入答案的证据。</p>
            ) : (
              <div className="evidence-list">
                {result.evidence.map((ev) => (
                  <button
                    key={ev.evidence_id}
                    type="button"
                    className={`evidence-item${activeEvidence?.evidence_id === ev.evidence_id ? " active" : ""}`}
                    onClick={() => void openEvidence(ev)}
                  >
                    <span className="evidence-title">
                      {ev.doc_title || ev.doc_id}
                      {/* 所属空间（产品化 P0-2）：文档可见时服务端才带出 */}
                      {ev.space_name ? (
                        <span className="badge muted">{ev.space_name}</span>
                      ) : null}
                      {ev.conflict ? (
                        <span className="badge warn">冲突</span>
                      ) : null}
                      {ev.sources.map((s) => (
                        <span key={s} className="tag">
                          {s}
                        </span>
                      ))}
                    </span>
                    <span className="muted">
                      {ev.section_path || "—"} · 第 {ev.page ?? "?"} 页 ·{" "}
                      {ev.block_ids.length} 块 · 版本{" "}
                      {shortId(ev.version_id, 8, 6)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {activeEvidence ? (
        <>
          <div
            className="drawer-mask"
            onClick={() => setActiveEvidence(null)}
            aria-hidden
          />
          <div className="drawer" role="dialog" aria-label="证据详情">
            <div className="drawer-head">
              <div>
                <strong>
                  {activeEvidence.doc_title || activeEvidence.doc_id}
                </strong>
                <div className="muted" style={{ fontSize: 12 }}>
                  {activeEvidence.section_path || "—"}
                </div>
              </div>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setActiveEvidence(null)}
              >
                关闭
              </button>
            </div>
            {detailBusy ? <p className="muted">打开证据中…</p> : null}
            {evidenceDetail === null && !detailBusy ? (
              <p className="muted">点击左侧证据查看原文。</p>
            ) : null}
            {evidenceDetail && "gone" in evidenceDetail ? (
              <div className="alert danger">
                证据已失效或不可访问（文档被删除/撤权或版本已退出可见范围）。
              </div>
            ) : null}
            {evidenceDetail && !("gone" in evidenceDetail) ? (
              <>
                <div className="checks" style={{ marginBottom: 10 }}>
                  {evidenceDetail.version_current ? (
                    <span className="badge ok">版本为当前可见版本</span>
                  ) : null}
                  {evidenceDetail.version_fallback ? (
                    <span className="badge info">回退版本（过渡期）</span>
                  ) : null}
                  {!evidenceDetail.version_current &&
                  !evidenceDetail.version_fallback ? (
                    <span className="badge danger">版本已退出可见范围</span>
                  ) : null}
                  {evidenceDetail.conflict ? (
                    <span className="badge warn">版本过渡冲突</span>
                  ) : null}
                </div>
                <div className="kv" style={{ marginBottom: 10 }}>
                  <span>
                    <span className="k">文档：</span>
                    <span className="mono">{evidenceDetail.doc_id}</span>
                  </span>
                  {evidenceDetail.space_name ? (
                    <span>
                      <span className="k">空间：</span>
                      {evidenceDetail.space_name}
                    </span>
                  ) : null}
                  <span>
                    <span className="k">版本：</span>
                    <span className="mono">{evidenceDetail.version_id}</span>
                  </span>
                  <span>
                    <span className="k">页码：</span>
                    {evidenceDetail.page ?? "—"}
                  </span>
                  <span>
                    <span className="k">bbox：</span>
                    {evidenceDetail.bbox ? evidenceDetail.bbox.join(", ") : "—"}
                  </span>
                  <span>
                    <span className="k">块：</span>
                    <span className="mono">
                      {evidenceDetail.block_ids.join(", ") || "—"}
                    </span>
                  </span>
                  {evidenceDetail.table_ref ? (
                    <span>
                      <span className="k">表格：</span>
                      {JSON.stringify(evidenceDetail.table_ref)}
                    </span>
                  ) : null}
                </div>
                <div className="excerpt">{evidenceDetail.context_prefix}</div>
                <div className="excerpt">{evidenceDetail.text}</div>
              </>
            ) : null}
          </div>
        </>
      ) : null}
    </>
  );
}
