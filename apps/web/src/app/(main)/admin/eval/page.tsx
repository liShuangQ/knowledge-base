/** 评测中心（admin）：用例集管理（内置+自建）与评测运行记录 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { formatTime } from "@/lib/format";
import type { EvalCaseSetItem, EvalRunSummary } from "@/lib/types";
import { ApiErrorState } from "@/components/ui";
import {
  DeleteCaseSetButton,
  NewCaseSetForm,
  RunCaseSetButton,
} from "./EvalActions";

export const dynamic = "force-dynamic";

export default async function EvalAdminPage() {
  const session = await requireSession();
  try {
    const [sets, runs, caps] = await Promise.all([
      apiJson<{ items: EvalCaseSetItem[] }>("/admin/eval/case-sets", {
        token: session.access_token,
      }),
      apiJson<{ items: EvalRunSummary[] }>("/admin/eval/runs?limit=50", {
        token: session.access_token,
      }),
      apiJson<{ realProviderAvailable: boolean }>("/admin/eval/capabilities", {
        token: session.access_token,
      }),
    ]);
    const realAvailable = caps.realProviderAvailable;

    return (
      <div>
        <div className="page-head">
          <h1 className="page-title">评测中心</h1>
          <p className="page-sub">
            评测用例集管理、运行触发与质量记录（内置集播种独立评测租户，跑完清理）
          </p>
        </div>
        <div className="card">
          <h2 className="card-title">
            评测用例集
            <span className="hint">
              内置集 = 134 条 fixture 种子（独立评测租户，跑完自动清理）；自建集
              gold 引用本租户文档，以触发运行的管理员主体评分
            </span>
          </h2>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>名称</th>
                  <th>来源</th>
                  <th>用例数</th>
                  <th>指纹</th>
                  <th>更新时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {sets.items.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.name}
                      {s.description ? (
                        <span className="hint"> — {s.description}</span>
                      ) : null}
                    </td>
                    <td className="nowrap">
                      <span
                        className={`badge ${s.source === "builtin" ? "info" : "muted"}`}
                      >
                        {s.source}
                      </span>
                    </td>
                    <td>{s.case_count}</td>
                    <td className="mono nowrap" title={s.cases_sha256}>
                      {s.cases_sha256.slice(0, 12)}…
                    </td>
                    <td className="muted nowrap">{formatTime(s.updated_at)}</td>
                    <td>
                      <RunCaseSetButton
                        caseSetId={s.id}
                        caseSetSource={s.source}
                        realAvailable={realAvailable}
                      />{" "}
                      <DeleteCaseSetButton
                        caseSetId={s.id}
                        disabled={s.source === "builtin"}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <NewCaseSetForm />

        <div className="card">
          <h2 className="card-title">运行记录（最近 50）</h2>
          <div className="table-scroll">
            <table className="table table-wide">
              <thead>
                <tr>
                  <th>运行</th>
                  <th>范围</th>
                  <th>provider</th>
                  <th>状态</th>
                  <th>触发人</th>
                  <th>开始 / 结束</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {runs.items.map((r) => (
                  <tr key={r.id}>
                    <td className="mono nowrap" title={r.id}>
                      {r.id.slice(0, 16)}…
                    </td>
                    <td className="nowrap">{r.run_scope}</td>
                    <td className="mono nowrap">
                      {r.config.provider}
                      {r.config.useRerank ? "+rerank" : ""}
                      {r.config.limit > 0 ? ` limit=${r.config.limit}` : ""}
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          r.status === "passed"
                            ? "ok"
                            : r.status === "failed" || r.status === "error"
                              ? "danger"
                              : r.status === "running"
                                ? "info"
                                : "muted"
                        }`}
                      >
                        {r.status}
                      </span>
                    </td>
                    <td className="mono muted nowrap">{r.created_by}</td>
                    <td className="muted nowrap">
                      {formatTime(r.started_at ?? r.created_at)} →{" "}
                      {r.finished_at ? formatTime(r.finished_at) : "—"}
                    </td>
                    <td>
                      <a
                        className="btn ghost"
                        href={`/admin/eval/runs/${encodeURIComponent(r.id)}`}
                      >
                        详情
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return <ApiErrorState code={err.code} message={err.message} />;
    }
    throw err;
  }
}
