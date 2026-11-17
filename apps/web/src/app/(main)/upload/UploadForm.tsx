"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { apiCall, jsonBody } from "@/lib/client";
import { AUTHORITY_LABELS } from "@/lib/constants";
import type { ApiErrorBody } from "@/lib/types";

interface UploadOk {
  doc_id: string;
  version_id: string;
  status: string;
  duplicate: boolean;
}

export function UploadForm({ isAdmin }: { isAdmin: boolean }) {
  const [file, setFile] = useState<File | null>(null);
  const [docId, setDocId] = useState("");
  const [domain, setDomain] = useState("");
  const [authority, setAuthority] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadOk | null>(null);
  const [govNote, setGovNote] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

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
