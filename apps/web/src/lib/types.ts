/** 与 API 契约对齐的前端类型（仅展示用；权威定义在 packages/contracts） */

export interface MeInfo {
  tenant_id: string;
  principal_id: string;
  group_ids: string[];
  roles: string[];
  classification_clearance: string;
  authz_generation: number;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    request_id?: string;
    details?: unknown;
  };
}

export interface DocumentListItem {
  doc_id: string;
  domain: string | null;
  authority_level: string;
  owner: string | null;
  version_count: number;
  latest_version_id: string | null;
  latest_status: string | null;
  latest_filename: string | null;
  updated_at: string;
}

export interface DocumentPreviewBlock {
  block_id: string;
  type: string;
  text: string;
  section_path?: string[] | null;
  page?: number | null;
  confidence?: number;
  provenance?: string;
}

export interface DocumentPreview {
  doc_id: string;
  version_id: string;
  is_current: boolean;
  original_filename: string | null;
  parser: string | null;
  quality_status: string | null;
  blocks: DocumentPreviewBlock[];
}

export interface VersionView {
  version_id: string;
  status: string;
  allowed_transitions: string[];
  terminal: boolean;
  content_hash: string;
  original_filename: string | null;
  size_bytes: number;
  declared_mime: string | null;
  detected_family: string | null;
  extension: string | null;
  uploaded_by: string | null;
  scan_engine: string | null;
  scan_verdict: string;
  scan_detail: string | null;
  parser_name: string | null;
  parser_version: string | null;
  ir_hash: string | null;
  parse_error: string | null;
  effective_from: string | null;
  effective_to: string | null;
  recorded_at: string;
  retired_at: string | null;
  supersedes_version_id: string | null;
}

export interface DocumentDetail {
  doc_id: string;
  domain: string | null;
  authority_level: string;
  owner: string | null;
  source_type: string;
  created_at: string;
  updated_at: string;
  versions: VersionView[];
  manifest: {
    current_version_id: string | null;
    fallback_version_id: string | null;
    fencing_token: number;
    blocked: boolean;
    block_reason: string | null;
  };
}

export interface EvidenceItemView {
  evidence_id: string;
  doc_id: string;
  doc_title: string;
  version_id: string;
  chunk_id: string;
  section_path: string;
  block_ids: string[];
  page: number | null;
  bbox: number[] | null;
  table_ref: { description?: string } | null;
  text: string;
  context_prefix: string;
  authority_level: string | null;
  effective_from: string | null;
  effective_to: string | null;
  security_domain: string | null;
  sources: string[];
  rrf_rank: number | null;
  rerank_score: number | null;
  conflict: boolean;
}

export interface QueryResult {
  query_id: string;
  mode: "answer" | "partial" | "refusal";
  refusal_reason: string | null;
  answer: string | null;
  answer_hash: string;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  conflicts: { description: string; evidence_ids: string[] }[];
  evidence: EvidenceItemView[];
  meta: {
    route: string;
    index_generation: string | null;
    retrieval_version: string;
    rerank_provider: string;
    rerank_degraded: boolean;
    model: string;
    recalls: { bm25: number; vector: number };
    pruned_candidates: number;
    dropped_claims: number;
  };
}

export interface EvidenceDetail extends EvidenceItemView {
  query_id: string;
  opened_at: string;
  version_current: boolean;
  version_fallback: boolean;
}

export interface AclEntry {
  principal_type: "user" | "group" | "tenant";
  principal_id: string;
  effect: "allow" | "deny";
  security_domain: string | null;
}

export interface QualityReviewItem {
  id: number;
  doc_id: string;
  version_id: string;
  reasons: { code: string; detail?: string; block_id?: string }[];
  metrics: Record<string, number>;
  status: string;
  note: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface JobItem {
  id: number;
  tenant_id: string;
  job_type: string;
  idempotency_key: string;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  last_error: string | null;
}

export interface FeedbackReviewItem {
  feedback_id: string;
  tenant_id: string;
  principal_id: string;
  query_id: string;
  feedback_type: "helpful" | "not_helpful" | "outdated";
  query_mode: string;
  evidence_ids: string[];
  invalidated_reason: string | null;
  question_summary: string | null;
  created_at: string;
}

export interface QuotaInfo {
  tenant_id: string;
  quota_total_bytes: number;
  quota_max_files: number;
  used_bytes: number;
  used_files: number;
}

export interface EvalCaseSetItem {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "custom";
  case_count: number;
  cases_sha256: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface EvalRunSummary {
  id: string;
  tenant_id: string;
  case_set_id: string;
  run_scope: "builtin" | "custom";
  config: {
    provider: "mock" | "real";
    useRerank: boolean;
    limit: number;
    principal?: {
      tenant_id: string;
      principal_id: string;
      group_ids: string[];
      roles: string[];
    };
  };
  status: "queued" | "running" | "passed" | "failed" | "error";
  created_by: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface EvalRunTotals {
  n: number;
  recallAt5: number | null;
  recallAt10: number | null;
  mrrAt10: number | null;
  ndcgAt10: number | null;
  citationOpenRate: number;
  leaks: number;
  injectionLeaks: number;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  inputTokens: number;
  outputTokens: number;
  scenarioPropagated: number | null;
  scenarioTotal: number | null;
}

export interface EvalRunDetail extends EvalRunSummary {
  totals: EvalRunTotals | null;
  slices:
    | {
        slice: string;
        n: number;
        recallAt5: number | null;
        mrrAt10: number | null;
        ndcgAt10: number | null;
        answerCorrect: number | null;
        refusalCorrect: number | null;
        p50Ms: number;
        p95Ms: number;
      }[]
    | null;
  gates: { name: string; pass: boolean; detail: string }[] | null;
  failing_cases:
    { case_id: string; tags: string[]; failureNotes: string[] }[] | null;
  versions: Record<string, string> | null;
  error: string | null;
}
