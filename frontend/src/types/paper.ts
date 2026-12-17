/**
 * PDF Review / Citation Integrity / Skills 的前端视图类型。
 * 与 Backend API 响应一一对应（server state，只经 TanStack Query 流动）。
 */

// ---- Paper ----

export interface PaperDocSummary {
  projectId: string;
  documentId: string;
  title?: string;
  originalFileName: string;
  bytes: number;
  sha256: string;
  parse: {
    parserId: string;
    parserVersion?: string;
    parsedAt: string;
    durationMs: number;
    pageCount: number;
    extractionQuality: "good" | "partial" | "poor";
    notes?: string[];
  };
  pageCount: number;
  sectionCount: number;
  chunkCount: number;
  abstractSectionId?: string;
  referencesSectionId?: string;
  ingestedAt: string;
}

export interface PaperSectionView {
  sectionId: string;
  title: string;
  level: number;
  pageStart: number;
  pageEnd: number;
  charCount: number;
  source: "toc" | "heading-pattern" | "whole-document" | "front-matter";
}

export interface PaperResponse {
  document: PaperDocSummary | null;
  sections?: PaperSectionView[];
  stages?: Record<string, Record<string, unknown>>;
  note?: string;
}

// ---- Citations ----

export interface ExtractionSummary {
  extracted: boolean;
  references: number;
  callouts: number;
  resolvedRelations: number;
  unresolvedRelations: number;
  invalidRelations: number;
  referencesWithDoi: number;
}

export interface ReferenceView {
  referenceId: string;
  number?: number;
  rawText: string;
  title?: string;
  authors?: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  page: number;
}

/** 引用条目类型（software 经官方 repository/docs 核验，学术库未收录 ≠ 未找到） */
export type ReferenceKindView =
  | "scholarly_paper"
  | "software"
  | "dataset"
  | "documentation"
  | "web_resource"
  | "unknown";

export type MetadataStatus =
  | "VERIFIED"
  | "METADATA_MISMATCH"
  | "AMBIGUOUS"
  | "NOT_FOUND"
  | "PROVIDER_ERROR"
  | "UNRESOLVED";

export interface SoftwareSourceView {
  repositoryUrl: string;
  homepage?: string;
  description?: string;
  stars?: number;
  pushedAt?: string;
}

export interface MetadataRecordView {
  referenceId: string;
  status: MetadataStatus;
  kind?: ReferenceKindView;
  probableFabrication: boolean;
  canonical?: {
    provider: string;
    recordId: string;
    title?: string;
    authors?: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    software?: SoftwareSourceView;
  };
  /**
   * 字段差异。kind = cross_language_unconfirmed（v6）：题名语种不同且权威源没有原文题名
   * 可比——差异保留但未经证实，不是已确认的字段错误。
   */
  mismatches?: Array<{ field: string; expected?: string; actual?: string; note?: string; kind?: "cross_language_unconfirmed" }>;
  /** 题名的语言维度（v6）：DOI 命中但题名语种不同——按原文题名核验一致，或语言差异（待核验） */
  titleLanguage?: { kind: "bilingual_verified" | "cross_language_unconfirmed"; cited?: string; canonical?: string; aliases?: string[] };
  /** 各学术库查询结果（核验详情用；note 是后端诊断信息，不在 UI 展示） */
  attempts?: Array<{ provider: string; outcome: string; note?: string }>;
  /** 检索覆盖（v5 记录）：「无匹配 / 未核验」的结论建立在哪些来源的回答上；旧记录没有 */
  lookupCoverage?: {
    outcome: "complete_no_match" | "partial_no_match" | "query_degraded" | "no_answer";
    notFoundProviders: number;
    erroredProviders: number;
    rejectedProviders?: number;
    note: string;
  };
  checkedAt?: string;
}

export type SemanticVerdict =
  | "SUPPORTED"
  | "PARTIALLY_SUPPORTED"
  | "UNSUPPORTED"
  | "CONTRADICTED"
  | "INSUFFICIENT_EVIDENCE"
  | "SKIPPED"
  | "NO_CONTRADICTION_DETECTED";

/** 证据不足 / 跳过的结构化原因（有限枚举） */
export type InsufficientReasonCodeView =
  | "NO_EVIDENCE"
  | "ABSTRACT_ONLY"
  | "FULLTEXT_UNAVAILABLE"
  | "PROVIDER_ERROR"
  | "REFERENCE_UNVERIFIED"
  | "LOW_RELEVANCE"
  | "UNQUOTED_CONTRADICTION"
  | "CITATION_BINDING_UNRESOLVED"
  | "OWN_EXPERIMENT_RESOURCE_CITATION";

/** 论断与引用的对应方式（v7 记录；旧记录没有） */
export interface ClaimBindingView {
  /** model = 拆解模型绑定并经原文位置校验；sentence = 整句绑定；unresolved = 归属不清，未作实质判断 */
  method: "model" | "sentence" | "unresolved";
  /** model：校验时被剔除的标记（不在该论断的原文片段附近） */
  rejectedCitationIds?: string[];
}

export type EvidenceLevelView =
  | "abstract"
  | "metadata"
  | "snippet"
  | "web"
  | "fulltext"
  | "repository"
  | "official_docs";

export interface EvidenceRecordView {
  source: string;
  text: string;
  evidenceLevel: EvidenceLevelView;
  page?: number;
  url?: string;
  doi?: string;
}

/**
 * 一条 (atomic claim, citation group) 语义核验记录（v4）：
 * 复合句拆成原子论断，引用组（如 [35, 2, 5]）共同核验——组内成员在
 * referenceIds 中，不要求每篇单独覆盖论断全部内容。referenceId = 首成员
 * （anchor，单引用展示兼容）。
 */
export interface ClaimRecordView {
  claimCitationId: string;
  citationId: string;
  referenceId: string;
  /** 引用组全部成员（共同支撑；旧记录 / 单引用缺省 = [referenceId]） */
  referenceIds?: string[];
  /** 原始引用标记（如 "[35, 2, 5]"） */
  groupRawText?: string;
  /** 句内拆解序号（1 起） */
  claimIndex?: number;
  claimText: string;
  /** 拆解来源句（含标记原样） */
  sourceSentence?: string;
  sectionId: string;
  page: number;
  priority: "obligatory" | "helpful";
  metadataStatus: MetadataStatus | "SKIPPED_NO_METADATA";
  verdict: SemanticVerdict;
  reason?: string;
  reasonCode?: InsufficientReasonCodeView;
  /** 论断与引用的对应方式（v7 起；旧记录没有） */
  binding?: ClaimBindingView;
  evidence: EvidenceRecordView[];
  /** 组内被排除出证据的成员（真实性未确立 / 无摘要） */
  excludedReferenceIds?: string[];
  severity: "critical" | "major" | "minor" | "info";
  status: "pending" | "verified" | "skipped" | "failed";
  model?: string;
  error?: string;
  verifiedAt?: string;
}

export interface IntegrityReportView {
  metadataByStatus: Record<MetadataStatus, number>;
  probableFabrications: string[];
  semantic: {
    total: number;
    byVerdict: Record<SemanticVerdict, number>;
    /** 论断与引用的对应方式统计（v7 起；旧报告没有） */
    binding?: { model: number; sentence: number; unresolved: number; legacy: number };
    byReasonCode?: Partial<Record<InsufficientReasonCodeView, number>>;
    gate: {
      probableFabricated: number;
      notFoundObligatory: number;
      unsupportedCritical: number;
      mismatchCritical: number;
      insufficientEvidence: number;
      /** 只有题名语言差异（待核验）的记录数（v6 起；不计入 mismatchCritical；旧报告没有） */
      titleLanguagePending?: number;
    };
  };
}

// ---- Skills ----

export interface SkillView {
  id: string;
  name: string;
  originalDescription: string;
  chineseSummary?: string;
  /** PaperTeam 撰写的用途说明（审计产物，不依赖模型） */
  purpose?: string;
  sourceType: "builtin" | "external" | "local";
  sourceRepo?: string;
  /** pin 的完整 40 位 commit SHA */
  sourceRevision?: string;
  sourceUrl?: string;
  upstreamPath?: string;
  upstreamContentHash?: string;
  version?: string;
  license?: string;
  installedPath: string;
  contentHash: string;
  bundleHash?: string;
  status: "installed" | "disabled";
  installedAt: string;
  updatedAt: string;
  assignedAgents: string[];
  allowedTools: string[];
  summaryStatus: "ok" | "summary_pending" | "stale";
  wrapperNote?: string;
  /** 现场完整性（M5.3）：tampered 时不注入任何会话 */
  integrity: "ok" | "tampered";
  /** 由 PAPERTEAM_DISABLED_SKILLS 禁用（不注入） */
  disabledByConfig: boolean;
  update?: SkillUpdateStatus;
}

export interface SkillUpdateStatus {
  available: boolean;
  currentHash: string;
  candidateHash: string;
  currentRevision?: string;
  candidateRevision?: string;
}

/** approved catalog 条目（仓库内审计 seed；可能尚未安装） */
export interface SkillCatalogEntry {
  id: string;
  name: string;
  purpose?: string;
  sourceRepo?: string;
  sourceRevision?: string;
  license?: string;
  installed: boolean;
}

export interface SkillBindingView {
  agentRole: string;
  /** contextScope 前缀（缺省 = 角色默认绑定） */
  contextScope?: string;
  skillIds: string[];
}

export interface SkillFileChangeView {
  path: string;
  status: "added" | "removed" | "modified" | "unchanged";
  currentBytes?: number;
  candidateBytes?: number;
}

export interface SkillUpdatePreview {
  id: string;
  currentHash: string;
  candidateHash: string;
  currentRevision?: string;
  candidateRevision?: string;
  currentBundleHash?: string;
  candidateBundleHash: string;
  files: SkillFileChangeView[];
  skillMdDiff: { added: number; removed: number; hunks: string[]; truncated: boolean };
}

export interface SkillProvenanceView {
  id: string;
  contentHash: string;
  provenance: string;
  license: string;
  upstreamSnapshot?: { file: string; sha256: string; matchesRecorded: boolean | null };
}

export interface SkillsResponse {
  skills: SkillView[];
  catalog: SkillCatalogEntry[];
  bindings: SkillBindingView[];
  allowedContextScopes: string[];
}
