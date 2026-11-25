"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import { AUTHORITY_LABELS } from "@/lib/constants";
import type { ApiErrorBody, SpaceView } from "@/lib/types";

interface UploadOk {
  doc_id: string;
  version_id: string;
  status: string;
  duplicate: boolean;
  /** 文档实际所在的空间（追加版本时是文档原有的空间，不一定是选的那个） */
  space_id?: string;
}

export function UploadForm({
  isAdmin,
  spaces,
}: {
  isAdmin: boolean;
  /** 当前身份可上传的空间（产品化 P0-2）：留空落默认空间；能不能写由服务端裁决 */
  spaces: SpaceView[];
}) {
  const [file, setFile] = useState<File | null>(null);
  const [docId, setDocId] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [domain, setDomain] = useState("");
  const [authority, setAuthority] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadOk | null>(null);
  const [govNote, setGovNote] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // 页面是服务端渲染的：脚本加载完成之前表单已经可以操作，这期间选的文件触发不了 React 的
  // onChange，状态会停在「没有文件」——按钮一直灰着，选的东西静默丢失（慢网络下真人也会遇到）。
  // 挂载后以 <input> 里的实际内容为准补一次。实测注水比 load 事件晚约 300 毫秒。
  useEffect(() => {
    setFile(fileInput.current?.files?.[0] ?? null);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    setGovNote(null);
    if (!file) {
      setError("请选择要上传的文件");
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("file", file);
      if (docId.trim()) fd.set("doc_id", docId.trim());
      if (spaceId) fd.set("space_id", spaceId);
      const res = await apiCall<UploadOk & ApiErrorBody>("documents", {
        method: "POST",
        body: fd,
      });
      if (!res.ok) {
        setError(res.data?.error?.message ?? `上传失败（HTTP ${res.status}）`);
        return;
      }
      setResult(res.data);
      // 业务属性仅管理员可设置（治理 API 权限门禁在服务端，前端只隐藏入口）
      if (isAdmin && (domain.trim() || authority)) {
        const gov = await apiCall<{ ok?: boolean } & ApiErrorBody>(
          `documents/${encodeURIComponent(res.data.doc_id)}/governance`,
          {
            method: "PATCH",
            body: jsonBody({
              ...(domain.trim() ? { domain: domain.trim() } : {}),
              ...(authority ? { authority_level: authority } : {}),
              version_id: res.data.version_id,
            }),
          },
        );
        setGovNote(
          gov.ok
            ? "业务属性已设置"
            : `业务属性设置失败：${gov.data?.error?.message ?? "未知错误"}`,
        );
      }
      if (fileInput.current) fileInput.current.value = "";
      setFile(null);
      setDocId("");
      setSpaceId("");
    } catch {
      setError("网络错误：上传未能完成");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="card" noValidate>
      {error ? (
        <div className="alert danger" role="alert">
          {error}
        </div>
      ) : null}
      {result ? (
        <div className="alert ok" role="status">
          上传成功（
          {result.duplicate ? "重复内容，返回既有版本" : "已创建新版本"}）
          ：版本 <span className="mono">{result.version_id}</span>，当前状态{" "}
          {result.status}
          {result.space_id
            ? `，所在空间「${
                spaces.find((s) => s.space_id === result.space_id)?.name ??
                result.space_id
              }」`
            : ""}
          {govNote ? `；${govNote}` : ""}。前往{" "}
          <Link href={`/documents/${encodeURIComponent(result.doc_id)}`}>
            文档详情
          </Link>{" "}
          查看扫描/解析/索引进度。
        </div>
      ) : null}

      <div className="field">
        <label htmlFor="upload-file">
          文件
          <span className="hint">
            单文件 ≤ 25MB；支持 TXT/MD/Office/PDF/图片/邮件/ZIP
          </span>
        </label>
        <input
          id="upload-file"
          ref={fileInput}
          type="file"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
      </div>

      <div className="field">
        <label htmlFor="upload-space">
          目标空间
          <span className="hint">
            留空落默认空间；只对新建文档生效，追加版本时文档留在原空间
          </span>
        </label>
        <select
          id="upload-space"
          value={spaceId}
          onChange={(e) => setSpaceId(e.target.value)}
        >
          <option value="">默认空间</option>
          {spaces
            .filter((s) => !s.is_default)
            .map((s) => (
              <option key={s.space_id} value={s.space_id}>
                {s.name}
              </option>
            ))}
        </select>
      </div>

      <div className="field">
        <label htmlFor="upload-docid">
          追加到既有文档（可选）
          <span className="hint">
            填写 doc_id 时作为新版本追加；留空则创建新文档
          </span>
        </label>
        <input
          id="upload-docid"
          type="text"
          value={docId}
          onChange={(e) => setDocId(e.target.value)}
          placeholder="doc:example-1"
        />
      </div>

      {isAdmin ? (
        <>
          <div className="form-row">
            <div className="field">
              <label htmlFor="upload-domain">
                业务域
                <span className="hint">仅管理员可设置</span>
              </label>
              <input
                id="upload-domain"
                type="text"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="finance"
              />
            </div>
            <div className="field">
              <label htmlFor="upload-authority">权威级别</label>
              <select
                id="upload-authority"
                value={authority}
                onChange={(e) => setAuthority(e.target.value)}
              >
                <option value="">不设置</option>
                {Object.entries(AUTHORITY_LABELS).map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </>
      ) : (
        <p className="muted" style={{ fontSize: 12 }}>
          业务域/权威级别等治理属性由管理员在上传后通过管理页设置。
        </p>
      )}

      <div className="row-actions">
        <button className="btn" type="submit" disabled={busy || !file}>
          {busy ? "上传中…" : "上传"}
        </button>
      </div>
    </form>
  );
}
