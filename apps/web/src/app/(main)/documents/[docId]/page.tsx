/**
 * 文档详情：manifest 可见性状态 + 版本全状态机可视化（uploaded→…→published，
 * 分叉/终态以徽标呈现）+ 扫描/解析质量信息 + 可见性自查（P1-12：我为什么
 * 能看到这份文档——组来源/个人授权/租户规则）。非终态版本自动轮询刷新。
 * 404 = 不存在或无权访问（API 侧 PDP，deny 与缺失同形）。
 */
import { ApiError, apiJson } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import {
  AUTHORITY_LABELS,
  SCAN_VERDICT_LABELS,
  STATUS_MAIN_PATH,
  statusLabel,
} from "@/lib/constants";
import { formatBytes, formatTime } from "@/lib/format";
import type {
  AccessCheckResult,
  DocumentDetail,
  DocumentPreview,
  VersionView,
} from "@/lib/types";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ApiErrorState, NotFound, StatusBadge } from "@/components/ui";

/** P1-12：把 PDP matched 规则翻成用户语言（不暴露规则细节之外的策略面） */
function matchedReason(m: AccessCheckResult["matched"]): string {
  if (!m) return "由默认授权策略允许（未匹配到显式规则）";
  if (m.principal_type === "group") {
    return `因为你所在用户组 ${m.principal_id.replace(/^group:/, "")} 的授权`;
  }
  if (m.principal_type === "user") {
    return "因为你本人被单独授权";
  }
  if (m.principal_type === "tenant") {
    return "因为本租户全员可见";
  }
  return `由授权规则（${m.principal_type}）允许`;
}

export const dynamic = "force-dynamic";

const STABLE_STATUSES = new Set([
  "published",
  "rejected",
  "superseded",
  "tombstoned",
]);

function StateFlow({ status }: { status: string }) {
  const idx = STATUS_MAIN_PATH.indexOf(
    status as (typeof STATUS_MAIN_PATH)[number],
  );
  return (
    <div className="stateflow" aria-label="版本状态机">
      {STATUS_MAIN_PATH.map((s, i) => (
        <span
          key={s}
          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
        >
          {i > 0 ? <span className="arrow">→</span> : null}
          <span
            className={`step${
              idx >= 0 && i < idx ? " done" : i === idx ? " current" : ""
            }`}
          >
            {statusLabel(s)}
          </span>
        </span>
      ))}
      {idx < 0 ? (
        <span
          className={`badge ${status === "quality_review" ? "warn" : "danger"}`}
        >
          当前处于分叉状态：{statusLabel(status)}
        </span>
      ) : null}
    </div>
  );
}

function VersionCard({
  version,
  isCurrent,
  isFallback,
}: {
  version: VersionView;
  isCurrent: boolean;
  isFallback: boolean;
}) {
  return (
    <div className={`version-card${isCurrent ? " current" : ""}`}>
      <div className="version-head">
        <span className="version-id">{version.version_id}</span>
        <StatusBadge status={version.status} />
        {isCurrent ? <span className="badge ok">当前可见版本</span> : null}
        {isFallback ? <span className="badge info">回退版本</span> : null}
        {version.terminal ? <span className="badge muted">终态</span> : null}
        {version.supersedes_version_id ? (
          <span className="badge muted">
            取代 {version.supersedes_version_id}
          </span>
        ) : null}
      </div>
      <StateFlow status={version.status} />
      <div className="kv">
        <span>
          <span className="k">文件名：</span>
          {version.original_filename ?? "—"}
        </span>
        <span>
          <span className="k">大小：</span>
          {formatBytes(version.size_bytes)}
        </span>
        <span>
          <span className="k">上传人：</span>
          {version.uploaded_by ?? "—"}
        </span>
        <span>
          <span className="k">入库时间：</span>
          {formatTime(version.recorded_at)}
        </span>
        <span>
          <span className="k">病毒扫描：</span>
          {SCAN_VERDICT_LABELS[version.scan_verdict] ?? version.scan_verdict}
          {version.scan_engine ? `（${version.scan_engine}）` : ""}
        </span>
        <span>
          <span className="k">解析器：</span>
          {version.parser_name
            ? `${version.parser_name} ${version.parser_version ?? ""}`
            : "—"}
        </span>
        <span>
          <span className="k">生效窗口：</span>
          {formatTime(version.effective_from)} ~{" "}
          {formatTime(version.effective_to)}
        </span>
        <span>
          <span className="k">内容哈希：</span>
          <span className="mono">{version.content_hash}</span>
        </span>
      </div>
      {version.parse_error ? (
        <div className="alert danger" style={{ marginTop: 10 }}>
          解析失败：{version.parse_error}
        </div>
      ) : null}
      {version.retired_at ? (
        <div className="alert warn" style={{ marginTop: 10 }}>
          已于 {formatTime(version.retired_at)} 撤版
        </div>
      ) : null}
      {version.allowed_transitions.length > 0 ? (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          允许的下一步状态：
          {version.allowed_transitions.map((t) => statusLabel(t)).join(" / ")}
        </div>
      ) : null}
    </div>
  );
}

export default async function DocumentDetailPage({
  params,
}: {
  params: Promise<{ docId: string }>;
}) {
  const session = await requireSession();
  const { docId: rawId } = await params;
  // App Router params 为未解码原文（doc%3Axxx）；解码一次供展示与 API 调用
  let docId: string;
  try {
    docId = decodeURIComponent(rawId);
  } catch {
    docId = rawId;
  }
  try {
    const doc = await apiJson<DocumentDetail>(
      `/documents/${encodeURIComponent(docId)}`,
      { token: session.access_token },
    );
    const stillMoving = doc.versions.some(
      (v) => !STABLE_STATUSES.has(v.status),
    );
    const currentVersion = doc.versions.find(
      (v) => v.version_id === doc.manifest.current_version_id,
    );
    // 解析内容预览（当前已发布版本；未发布/无解析结果时为 null，仅显示提示）
    const preview =
      doc.manifest.current_version_id && !doc.manifest.blocked
        ? await apiJson<DocumentPreview>(
            `/documents/${encodeURIComponent(docId)}/preview`,
            { token: session.access_token },
          ).catch(() => null)
        : null;
    // P1-12 可见性自查：仅在文档可见时取（blocked 文档 PDP 会 deny，面板无意义）
    const access = !doc.manifest.blocked
      ? await apiJson<AccessCheckResult>(
          `/resources/${encodeURIComponent(docId)}/access`,
          { token: session.access_token },
        ).catch(() => null)
      : null;
    return (
      <div>
        <AutoRefresh enabled={stillMoving} />
        <h1 className="page-title">
          {currentVersion?.original_filename || doc.doc_id}
        </h1>
        <p className="page-sub">
          <span className="mono muted">{doc.doc_id}</span> · 空间{" "}
          {doc.space_name ?? "—"} · 业务域 {doc.domain ?? "—"} · 权威级别{" "}
          {AUTHORITY_LABELS[doc.authority_level] ?? doc.authority_level} · 来源{" "}
          {doc.source_type} · 创建 {formatTime(doc.created_at)}
        </p>

        {doc.manifest.blocked ? (
          <div className="alert danger">
            文档已阻断/删除：{doc.manifest.block_reason ?? "不可见"}（fencing
            token {doc.manifest.fencing_token}）
          </div>
        ) : (
          <div className="alert ok">
            可见性正常：当前版本 {doc.manifest.current_version_id ?? "—"}
            {doc.manifest.fallback_version_id
              ? ` · 回退版本 ${doc.manifest.fallback_version_id}`
              : ""}
            {stillMoving ? " · 状态流转中，页面自动刷新" : ""}
          </div>
        )}

        {/* P1-12 可见性自查：我为什么能看到这份文档（折叠；allow 侧才展示） */}
        {access && access.decision === "allow" ? (
          <details className="card home-perm" style={{ margin: "12px 0" }}>
            <summary>
              <span>我为什么能看到这份文档？</span>
              <span className="hint">PDP 实时判定 · 点击展开</span>
            </summary>
            <div className="kv">
              <span>
                <span className="k">判定：</span>
                {matchedReason(access.matched)}
              </span>
              <span className="nav-user-sub" style={{ fontSize: 12 }}>
                <span className="k">说明：</span>
                授权变更（如移出用户组、策略收紧）后此判定立即失效，未授权
                内容不会出现在检索、答案与日志中。搜不到其他文档时，常见原因是
                未授权或文档已删除/过期。
              </span>
            </div>
          </details>
        ) : null}

        <div className="card">
          <h2 className="card-title">
            解析内容预览
            <span className="hint">
              {preview
                ? `${preview.original_filename ?? ""} · ${preview.parser ?? ""} · ${
                    preview.blocks.length
                  } 块`
                : "发布后可查看 DocumentIR 解析文本"}
            </span>
          </h2>
          {preview ? (
            <div className="preview-blocks">
              {preview.blocks.map((b) => (
                <div className="preview-block" key={b.block_id}>
                  <div className="preview-meta">
                    {b.page != null ? (
                      <span className="tag">第 {b.page} 页</span>
                    ) : null}
                    {b.section_path?.length ? (
                      <span className="tag">{b.section_path.join(" › ")}</span>
                    ) : null}
                    <span className="tag">{b.type}</span>
                    {typeof b.confidence === "number" && b.confidence < 0.9 ? (
                      <span className="tag">
                        置信度 {b.confidence.toFixed(2)}
                      </span>
                    ) : null}
                  </div>
                  <div className="preview-text">{b.text}</div>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">
              当前无可预览内容（文档尚未发布或尚无解析结果）。
            </p>
          )}
        </div>

        <div className="card">
          <h2 className="card-title">
            版本（{doc.versions.length}）
            <span className="hint">
              状态机：上传 → 隔离 → 扫描 → 解析 → 质检 → 索引 → 发布
            </span>
          </h2>
          {doc.versions.length === 0 ? (
            <p className="muted">暂无版本。</p>
          ) : (
            doc.versions.map((v) => (
              <VersionCard
                key={v.version_id}
                version={v}
                isCurrent={v.version_id === doc.manifest.current_version_id}
                isFallback={v.version_id === doc.manifest.fallback_version_id}
              />
            ))
          )}
        </div>
      </div>
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      return <NotFound what="文档" />;
    }
    if (err instanceof ApiError) {
      return <ApiErrorState code={String(err.status)} message={err.message} />;
    }
    return <ApiErrorState code="network" message="无法连接 API 服务" />;
  }
}
