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
  /** 所属空间（产品化 P0-2）：文档本身可见时才随文档带出 */
  space_id: string;
  space_name: string;
  /** 最新版本的实测文件家族与大小（产品化 P0-3） */
  latest_family?: string | null;
  latest_size?: number | null;
  /** 标签与自定义元数据（产品化 P0-3） */
  tags?: string[];
  meta?: Record<string, string>;
  updated_at: string;
}

/** 空间（产品化 P0-2，ADR-0007）：租户下的第一级信息架构，文档继承所属空间的授权规则 */
export interface SpaceView {
  space_id: string;
  name: string;
  description: string | null;
  is_default: boolean;
  doc_count: number;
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
  space_id: string;
  space_name: string;
  /** 标签与自定义元数据（产品化 P0-3） */
  tags: string[];
  meta: Record<string, string>;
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
  /** 所属空间（产品化 P0-2）：文档可见时才带出；旧响应里可能没有 */
  space_id?: string | null;
  space_name?: string | null;
}

export type RetrievalStrategyKey = "auto" | "keyword" | "semantic";

export interface QueryResult {
  query_id: string;
  /** P1-8：degraded = 生成服务不可用时回退确定性证据摘录（UI 必须明示降级） */
  mode: "answer" | "partial" | "refusal" | "degraded";
  degraded?: boolean;
  refusal_reason: string | null;
  answer: string | null;
  answer_hash: string;
  claims: { text: string; evidence_ids: string[] }[];
  gaps: string[];
  conflicts: { description: string; evidence_ids: string[] }[];
  evidence: EvidenceItemView[];
  /** P1-10：Wiki 上下文（queryService 已组装；旧响应可能无此字段） */
  wiki?: WikiContextItemView[];
  meta: {
    route: string;
    strategy?: RetrievalStrategyKey;
    wiki_enabled?: boolean;
    index_generation: string | null;
    retrieval_version: string;
    rerank_provider: string;
    rerank_degraded: boolean;
    model: string;
    recalls: { bm25: number; vector: number };
    wiki_recalls?: number;
    pruned_candidates: number;
    dropped_claims: number;
    filters?: {
      space_id: string | null;
      domain: string | null;
      tags: string[];
      source_type: string | null;
      authority_level: string | null;
    };
  };
}

/** Agent 查询路径的 meta.agent（P1-9 深度回答模式） */
export interface AgentMeta {
  stop_reason: string;
  degraded: boolean;
  tool_calls: number;
  denied_tool_calls?: number;
  rounds?: number;
}

/** Agent 查询结果：QueryResult 同构 + meta.agent（routes/agent.ts 契约） */
export interface AgentQueryResult extends QueryResult {
  meta: QueryResult["meta"] & { agent?: AgentMeta };
}

export interface EvidenceDetail extends EvidenceItemView {
  query_id: string;
  opened_at: string;
  version_current: boolean;
  version_fallback: boolean;
}

/** P1-12 可见性自查：PDP 对当前主体的读取判定（allow 响应） */
export interface AccessCheckResult {
  decision: "allow";
  doc_id: string;
  matched?: {
    principal_type: "user" | "group" | "tenant";
    principal_id: string;
    effect: "allow";
  };
  authz_generation: number;
  request_id: string;
}

export interface AclEntry {
  principal_type: "user" | "group" | "tenant";
  principal_id: string;
  effect: "allow" | "deny";
  security_domain: string | null;
}

/** 产品化 P0-1（ADR-0006）：身份与组管理。对象一律属于调用方租户 */
export interface IdentityUser {
  id: string;
  /** ACL 规则里引用该用户的主体标识（principal_type=user） */
  principal_id: string;
  username: string;
  first_name: string;
  last_name: string;
  email: string;
  enabled: boolean;
  /** 所属的本租户组 */
  group_ids: string[];
  group_names: string[];
  created_at: string | null;
}

export interface IdentityGroup {
  id: string;
  /** ACL 规则里引用该组的主体标识（principal_type=group）：group:<组名> */
  principal_id: string;
  name: string;
  /** 组内成员总数（含其他租户的历史成员） */
  member_count: number;
}

/** 一次身份变更的生效情况：旧登录凭证失效、会话注销、查询缓存失效 */
export interface IdentityEffect {
  token_not_before: number;
  principals: number;
  sessions_revoked: number;
  generation_bumped: number;
}

/** 回收站条目（GET /admin/recycle，产品化 P0-3 / ADR-0008） */
export interface RecycleItem {
  doc_id: string;
  original_filename: string | null;
  space_name: string | null;
  deleted_by: string;
  reason: string | null;
  deleted_at: string;
  due_at: string;
  /** 到期清除第一版未实现；到期之后仍可恢复 */
  overdue: boolean;
  status: "deleted" | "restored";
  restored_at: string | null;
  restored_by: string | null;
}

/** 授权矩阵批量读取的一项（POST /admin/acl/lookup）。规则按层级分开：
 *  own 是文档自己的规则（矩阵里改的是这一层）；inherited 是所属空间的空间级规则，
 *  只读——把它混进 own 回写会把继承来的规则固化成文档级规则 */
export interface AclLookupItem {
  doc_id: string;
  exists: boolean;
  /** 所属空间；文档不存在时为 null */
  space_id: string | null;
  own: AclEntry[];
  inherited: AclEntry[];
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

export interface OutboxItem {
  id: number;
  tenant_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  processed_at: string | null;
  created_at: string;
}

export interface NotificationItem {
  id: number;
  type: string;
  title: string;
  doc_id: string | null;
  created_at: string;
  read: boolean;
}

export interface TenantListItem {
  tenant_id: string;
  name: string;
  status: string;
  quota_total_bytes: number;
  quota_max_files: number;
  used_bytes: number;
  used_files: number;
  created_at: string;
}

export interface WikiPageItem {
  page_id: string;
  entity_name: string | null;
  security_domain: string;
  status: string;
  page_version: number;
  title: string | null;
  visible_claims: number;
  total_active_claims: number;
}

export interface WikiPageProjection {
  page_id: string;
  entity_name: string | null;
  security_domain: string;
  status: string;
  page_version: number;
  title: string | null;
  summary: string | null;
  title_visible: boolean;
  claims: {
    claim_id: string;
    text: string;
    sources: { doc_id: string; version_id: string; role: string }[];
  }[];
}

export interface WikiContextItemView {
  claim_id: string;
  page_id: string;
  entity_name: string;
  page_title: string | null;
  text: string;
  sources: { doc_id: string; version_id: string }[];
}

export interface WikiGraphView {
  docs: { doc_id: string; filename: string | null; claim_count: number }[];
  pages: {
    page_id: string;
    title: string | null;
    entity_name: string | null;
    visible_claims: number;
  }[];
  edges: { doc_id: string; page_id: string; weight: number }[];
}

export type WikiRelationKind = "mentions" | "shared_code";

export interface WikiKnowledgeGraphView {
  nodes: {
    page_id: string;
    title: string | null;
    entity_name: string | null;
    page_type: string;
    visible_claims: number;
  }[];
  edges: {
    source: string;
    target: string;
    relation: WikiRelationKind;
    weight: number;
  }[];
}

export interface FeedbackReviewItem {
  feedback_id: string;
  tenant_id: string;
  principal_id: string;
  query_id: string;
  feedback_type: "helpful" | "not_helpful" | "outdated";
  query_mode: string;
  evidence_ids: string[];
  status: "open" | "resolved" | "dismissed" | "promoted";
  resolution_note: string;
  resolved_by: string | null;
  resolved_at: string | null;
  promoted_case_set_id: string | null;
  promoted_case_id: string | null;
  invalidated_reason: string | null;
  question_summary: string | null;
  created_at: string;
}

export interface QuotaInfo {
  tenant_id: string;
  quota_total_bytes: number;
  quota_max_files: number;
  /** 回收站保留期（天）；到期清除第一版未实现，保留期只用于回收站展示与提示 */
  recycle_retention_days: number;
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

export interface QualityEvalTotals {
  n: number;
  retrievalN: number;
  recallAt5: number | null;
  recallAt10: number | null;
  mrrAt10: number | null;
  ndcgAt10: number | null;
  citationOpenRate: number;
  leaks: number;
  injectionLeaks: number;
  answerCorrect: number | null;
  refusalCorrect: number | null;
  factsCovered: number | null;
  mustNotViolations: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  inputTokens: number;
  outputTokens: number;
}

export interface QualityEvalRun {
  run_id: string;
  case_set_id: string;
  case_set_name: string;
  source: "builtin" | "custom";
  provider: "mock" | "real";
  status: string;
  created_at: string;
  finished_at: string | null;
  totals: QualityEvalTotals | null;
  slices: {
    slice: string;
    n: number;
    recallAt5: number | null;
    mrrAt10: number | null;
    answerCorrect: number | null;
    refusalCorrect: number | null;
    p95Ms: number;
  }[];
  gates: { name: string; pass: boolean; detail: string }[];
  versions: Record<string, string> | null;
  error: string | null;
}

export interface QualityOverviewView {
  generated_at: string;
  range: {
    key: "1d" | "7d" | "30d" | "90d";
    days: number;
    from: string;
    to: string;
    timezone: string;
  };
  tenant: { tenant_id: string; name: string; status: string };
  queries: {
    total: number;
    active_principals: number;
    by_route: { exact: number; semantic: number; agent: number };
    by_mode: {
      answer: number;
      partial: number;
      refusal: number;
      degraded: number;
    };
    refusal_rate: number | null;
    degraded_rate: number | null;
    average_evidence: number;
    average_claims: number;
    dropped_claims: number;
    p50_ms: number | null;
    p95_ms: number | null;
    p99_ms: number | null;
  };
  feedback: {
    total: number;
    by_status: {
      open: number;
      resolved: number;
      dismissed: number;
      promoted: number;
    };
    by_type: { helpful: number; not_helpful: number; outdated: number };
    negative_rate: number | null;
    open_count: number;
    recent_open: {
      feedback_id: string;
      feedback_type: string;
      query_mode: string;
      created_at: string;
    }[];
  };
  eval: {
    total_runs: number;
    pass_rate: number | null;
    latest: QualityEvalRun | null;
    by_case_set: {
      case_set_id: string;
      name: string;
      source: "builtin" | "custom";
      latest: QualityEvalRun;
      previous: QualityEvalRun | null;
      delta: {
        recallAt5: number | null;
        recallAt10: number | null;
        mrrAt10: number | null;
        ndcgAt10: number | null;
        answerCorrect: number | null;
        refusalCorrect: number | null;
        citationOpenRate: number | null;
        p95Ms: number | null;
      } | null;
    }[];
    trend: {
      run_id: string;
      case_set_name: string;
      provider: string;
      status: string;
      created_at: string;
      recallAt5: number | null;
      answerCorrect: number | null;
      refusalCorrect: number | null;
      citationOpenRate: number | null;
      p95Ms: number | null;
    }[];
  };
  documents: {
    total: number;
    published: number;
    pending_review: number;
    failed: number;
  };
  alerts: {
    severity: "warn" | "info";
    code: string;
    title: string;
    detail: string;
  }[];
  definitions: Record<string, string>;
}
