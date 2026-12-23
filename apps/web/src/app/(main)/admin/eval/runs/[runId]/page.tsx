/** 评测运行详情：totals/门禁/分切片/失败用例/管线版本；运行中每 5s 轮询 */
import Link from "next/link";
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatTime } from "@/lib/format";
import type { EvalRunDetail } from "@/lib/types";
import { ApiErrorState } from "@/components/ui";
import { AutoRefresh } from "../../EvalActions";

export const dynamic = "force-dynamic";

function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? "-" : v.toFixed(3);
}

export default async function EvalRunPage({
  params,
}: {
  params: Promise<{ runId: string }>;
}) {
  const { runId: rawRunId } = await params;
  let runId: string;
  try {
    runId = decodeURIComponent(rawRunId);
  } catch {
    runId = rawRunId;
  }
  const session = await requireSession();
  let run: EvalRunDetail;
  try {
    run = await apiJson<EvalRunDetail>(
      `/admin/eval/runs/${encodeURIComponent(runId)}`,
      { token: session.access_token },
    );
  } catch (err) {
    if (err instanceof ApiError)
      return <ApiErrorState code={err.code} message={err.message} />;
    throw err;
  }

  const active = run.status === "queued" || run.status === "running";
  const t = run.totals;

  return (
    <div>
      <div className="page-head">
        <h1 className="page-title">运行详情</h1>
        <p className="page-sub">
          指标、门禁与失败用例（明细不含模型回答与证据原文）
        </p>
      </div>
      <p>
        <Link href="/admin/eval" className="btn ghost">
          ← 返回评测中心
        </Link>{" "}
        <span
          className={`badge ${run.status === "passed" ? "ok" : run.status === "failed" || run.status === "error" ? "danger" : run.status === "running" ? "info" : "muted"}`}
        >
          {run.status}
        </span>{" "}
        <AutoRefresh enabled={active} />
      </p>

      <div className="card">
        <h2 className="card-title">
          运行 <span className="mono">{run.id}</span>
        </h2>
        <div className="kv">
          <span>
            <span className="k">范围/用例集：</span>
            <span className="mono">
              {run.run_scope} / {run.case_set_id}
            </span>
          </span>
          <span>
            <span className="k">配置：</span>
            <span className="mono">
              {run.config.provider}
              {run.config.useRerank ? "+rerank" : ""}
              {run.config.limit > 0 ? ` limit=${run.config.limit}` : ""}
              {run.config.principal
                ? ` 主体=${run.config.principal.principal_id}`
                : ""}
            </span>
          </span>
          <span>
            <span className="k">触发人/时间：</span>
            <span className="mono">
              {run.created_by} · {formatTime(run.created_at)} →{" "}
              {run.finished_at ? formatTime(run.finished_at) : "—"}
            </span>
          </span>
        </div>
        {run.error ? (
          <p className="hint" style={{ color: "var(--danger, #b00)" }}>
            错误：{run.error}
          </p>
        ) : null}
      </div>

      {t ? (
        <div className="card">
          <h2 className="card-title">
            总量指标（{t.n} 用例，检索统计 {t.recallAt5 !== null ? "含" : "无"}
            ）
          </h2>
          <div className="table-scroll">
            <table className="table">
              <tbody>
                <tr>
                  <th>Recall@5 / @10</th>
                  <td className="mono">
                    {pct(t.recallAt5)} / {pct(t.recallAt10)}
                  </td>
                  <th>MRR@10 / nDCG@10</th>
                  <td className="mono">
                    {pct(t.mrrAt10)} / {pct(t.ndcgAt10)}
                  </td>
                </tr>
                <tr>
                  <th>答案正确率 / 拒答正确率</th>
                  <td className="mono">
                    {pct(t.answerCorrect)} / {pct(t.refusalCorrect)}
                  </td>
                  <th>引用可打开 / 泄露 / 注入</th>
                  <td className="mono">
                    {pct(t.citationOpenRate)} / {t.leaks} / {t.injectionLeaks}
                  </td>
                </tr>
                <tr>
                  <th>延迟 P50 / P95 / P99</th>
                  <td className="mono">
                    {t.p50Ms} / {t.p95Ms} / {t.p99Ms} ms
                  </td>
                  <th>tokens（入 / 出）</th>
                  <td className="mono">
                    {t.inputTokens} / {t.outputTokens}
                  </td>
                </tr>
                {t.scenarioTotal !== null ? (
                  <tr>
                    <th>场景闭环（撤权/删除）</th>
                    <td className="mono">
                      {t.scenarioPropagated}/{t.scenarioTotal}
                    </td>
                    <th />
                    <td />
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : active ? (
        <div className="card">
          <p className="hint">尚未产出指标（执行中）。</p>
        </div>
      ) : null}

      {run.gates && run.gates.length > 0 ? (
        <div className="card">
          <h2 className="card-title">门禁</h2>
          <ul>
            {run.gates.map((g) => (
              <li key={g.name} className="mono">
                <span className={`badge ${g.pass ? "ok" : "danger"}`}>
                  {g.pass ? "PASS" : "FAIL"}
                </span>{" "}
                {g.name}（{g.detail}）
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {run.slices && run.slices.length > 0 ? (
        <div className="card">
          <h2 className="card-title">分切片指标</h2>
          <div className="table-scroll">
            <table className="table table-wide">
              <thead>
                <tr>
                  <th>切片</th>
                  <th>n</th>
                  <th>Recall@5</th>
                  <th>MRR@10</th>
                  <th>nDCG@10</th>
                  <th>答案正确率</th>
                  <th>拒答正确率</th>
                  <th>P50/P95(ms)</th>
                </tr>
              </thead>
              <tbody>
                {run.slices.map((s) => (
                  <tr key={s.slice}>
                    <td>{s.slice}</td>
                    <td>{s.n}</td>
                    <td className="mono">{pct(s.recallAt5)}</td>
                    <td className="mono">{pct(s.mrrAt10)}</td>
                    <td className="mono">{pct(s.ndcgAt10)}</td>
                    <td className="mono">{pct(s.answerCorrect)}</td>
                    <td className="mono">{pct(s.refusalCorrect)}</td>
                    <td className="mono">
                      {s.p50Ms}/{s.p95Ms}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {run.failing_cases && run.failing_cases.length > 0 ? (
        <div className="card">
          <h2 className="card-title">
            失败用例（{run.failing_cases.length}）
            <span className="hint">
              仅存结构性失败说明，不含模型回答与证据原文
            </span>
          </h2>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>case_id</th>
                  <th>切片</th>
                  <th>失败说明</th>
                </tr>
              </thead>
              <tbody>
                {run.failing_cases.map((c) => (
                  <tr key={c.case_id}>
                    <td className="mono">{c.case_id}</td>
                    <td className="muted">{c.tags.join(", ")}</td>
                    <td>{c.failureNotes.join("；")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {run.versions ? (
        <div className="card">
          <h2 className="card-title">管线版本（追溯）</h2>
          <div className="kv">
            {Object.entries(run.versions).map(([k, v]) => (
              <span key={k}>
                <span className="k">{k}：</span>
                <span className="mono">{v}</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
