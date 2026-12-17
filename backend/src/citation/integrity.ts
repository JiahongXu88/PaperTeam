/**
 * Citation Integrity 领域类型。
 *
 * 两层核验严格分离（核心原则）：
 *   Layer 1 文献真实性（metadata verification，确定性代码 + 外部学术库）
 *   Layer 2 文献是否支持 claim（semantic verification，LLM judge + 真实检索证据）
 * 「查无此文」(NOT_FOUND) 与「文献不支持论断」(UNSUPPORTED) 是两个不同问题；
 * LLM 不负责决定文献是否存在（禁止凭记忆判定，evidence 必须来自实际检索）。
 *
 * (claim, citation) 单记录模型借鉴 RefWarden
 * (Agents4Academia-AI/citation_verification, MIT, pin ae85ae3)：
 * 同一文献被引用 N 次 = N 条 ClaimCitationRecord，主键 (citationId, referenceId)。
 */

import type { FindingSeverity } from "../review/finding.js";
import type { TitleScript } from "./titleLanguage.js";

// ---- Reference / Callout（从最终 PDF 提取） ----

/** 参考文献条目（References 章节） */
export interface ReferenceEntry {
  referenceId: string;
  /** numeric 引用风格的编号（[4] → 4）；author-year 风格缺省 */
  number?: number;
  /** 条目原文（解析与指纹的依据） */
  rawText: string;
  title?: string;
  /**
   * 检索用标题备选形态（v5 起增量字段）：行尾断词位置保留连字符的写法
   * （"Byte-track: …"）——主标题按拼合形态存储（"Bytetrack: …"），两种写法哪个能被
   * 学术库检索命中由 query plan 逐个尝试，不在提取期猜。
   */
  titleAlternatives?: string[];
  authors?: string[];
  /** 出版年（刊期 / 卷期年份；只有在线发表年份时取在线年份） */
  year?: number;
  /** 在线发表（online-first / 网络出版）年份；条目带 "Online … / Published online … / Epub …" 标注时才有 */
  onlineYear?: number;
  /** 在线发表日期（ISO YYYY-MM-DD；标注里的日期可解析时才有） */
  onlineDate?: string;
  venue?: string;
  /** 归一化 DOI（小写、无 doi: 前缀） */
  doi?: string;
  arxivId?: string;
  url?: string;
  /** 条目所在页 / 章节（provenance） */
  page: number;
  sectionId: string;
  chunkId?: string;
  /** sha256(rawText)：stage 复用判据（rawText 不变则不重查） */
  fingerprint: string;
}

/**
 * 正文引用标记（callout）。一个 callout = 一次方括号/圆括号引用 = 一个 citation
 * group：[35, 2, 5] 是「三篇文献共同支撑紧邻论断」的一个组，不是三条独立引用。
 * range 展开进 references[]，rawText 保留原始标记（组信息不丢失）。
 */
export interface CitationCallout {
  citationId: string;
  style: "numeric" | "author-year";
  /** 展开后的每个被引用对象一条 relation；无法可靠关联 → status=unresolved（不猜） */
  references: CitationCalloutReference[];
  /** 原始标记文本（如 "[35, 2, 5]" / "(Vaswani et al., 2017)"）；v3 前的旧记录无此字段 */
  rawText?: string;
  page: number;
  sectionId: string;
  chunkId: string;
  /** 含引用标记的句子（v6 起：所在段落内前后句末标点之间的文本；超长时是以标记为中心的窗口） */
  sentence: string;
  /** chunk.text 内标记的字符区间 [markerStart, markerEnd)；v6 前的旧提取结果没有 */
  markerStart?: number;
  markerEnd?: number;
  /** 标记在 sentence（折叠空白后）里的起始下标；旧提取结果没有（按出现顺序查找） */
  markerOffset?: number;
  /** 生成 sentence 的原文窗口（chunk.text 内，左闭右开；截断时等于窗口而非整句） */
  sentenceStart?: number;
  sentenceEnd?: number;
  /** 原句超过长度上限，sentence 是截取的窗口 */
  sentenceTruncated?: true;
  /** 句子之外的前文 / 后文 */
  contextBefore?: string;
  contextAfter?: string;
}

export interface CitationCalloutReference {
  /** 关联成功时指向 ReferenceEntry.referenceId */
  referenceId?: string;
  /** 原始标记（如 "4" 或 "Vaswani et al., 2017"） */
  label: string;
  /** invalid：numeric 超出 References 条目范围 */
  status: "resolved" | "unresolved" | "invalid";
}

// ---- Layer 1：metadata verification（确定性） ----

/** 学术库来源（canonical record 必须保留 provenance） */
export type ScholarlyProvider = "crossref" | "openalex" | "semantic-scholar" | "arxiv";

/**
 * 引用条目类型（核验语义分派依据）：
 *   scholarly_paper  学术论文——Crossref/OpenAlex/S2/arXiv 核验（默认）
 *   software         软件/模型（如 Ultralytics YOLO11，无正式 paper）——官方
 *                    repository / documentation 核验；学术库未收录 ≠ 不存在
 *   dataset          数据集（v5 起：GB/T 文献类型标识 [DS]/[DB] 或数据仓储 DOI 前缀）——
 *                    仍走学术库核验，但允许匹配 dataset 类型的记录（论文引用不允许）
 *   documentation / web_resource  预留（本轮只做类型建模，暂无独立 resolver；
 *                    推断保守，不会误标）
 *   unknown          无可判信号
 */
export type ReferenceKind =
  | "scholarly_paper"
  | "software"
  | "dataset"
  | "documentation"
  | "web_resource"
  | "unknown";

/** canonical 来源（学术库 + 软件权威源） */
export type CanonicalSourceProvider = ScholarlyProvider | "github" | "aminer";

/**
 * 学术库记录的类型（v5 起增量字段；旧记录缺省 = 未知）：
 *   article   正式发表的学术作品（期刊 / 会议论文、书章、专著、报告…）
 *   preprint  预印本（arXiv 记录、Crossref posted-content、OpenAlex preprint）
 *   dataset   数据集（OpenAlex dataset、Crossref dataset）——不能 satisfy 论文引用
 *   other     其它非论文类型（paratext / peer-review / grant / journal-issue…）
 */
export type CanonicalRecordType = "article" | "preprint" | "dataset" | "other";

/** 软件类 canonical 的权威来源信息（repository / 官方文档） */
export interface SoftwareSourceRecord {
  /** 官方代码仓库（GitHub / GitLab） */
  repositoryUrl: string;
  /** 官方文档 / 主页（repo homepage；有才填） */
  homepage?: string;
  /** 仓库描述（作为语义核验的 repository 级证据） */
  description?: string;
  stars?: number;
  /** 最近一次推送（活跃度参考） */
  pushedAt?: string;
}

export interface CanonicalPaperRecord {
  provider: CanonicalSourceProvider;
  /** provider 原生记录 id（DOI / OpenAlex id / S2 paperId / arxiv id / GitHub full_name） */
  recordId: string;
  title?: string;
  authors?: string[];
  year?: number;
  /** 在线发表年份（Crossref published-online 等）；与 year 的 online-first / 刊期差异合法 */
  onlineYear?: number;
  /** 记录类型（v5 起增量字段；dataset 不能 satisfy 论文引用，preprint 与正式版互为版本对） */
  recordType?: CanonicalRecordType;
  venue?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  /** 权威源给出的原文题名（Crossref original-title / original-language-title）；v6 起增量字段 */
  titleAliases?: string[];
  /** 摘要（semantic verification 的主要证据来源）；software = 仓库描述 */
  abstract?: string;
  /** provider = github 时的软件权威来源信息 */
  software?: SoftwareSourceRecord;
  retrievedAt: string;
}

/**
 * metadata 核验结论：
 *   VERIFIED           找到唯一匹配且字段一致（DOI exact match 优先级最高）
 *   METADATA_MISMATCH  找到文献但字段不符（年份/作者/venue 与草稿不一致）
 *   AMBIGUOUS          多个候选无法唯一确定
 *   NOT_FOUND          多源检索成功但均无匹配（检索本身没失败）
 *   PROVIDER_ERROR     核验暂未完成——timeout/429/5xx/network（绝不等于 NOT_FOUND，
 *                      不参与 not-found vote；下次核验自动重试）
 *   UNRESOLVED         旧记录的同类语义（v3 前的 PROVIDER_ERROR），仅用于读取兼容；
 *                      v5 起也用于「查询不充分」（lookupCoverage.outcome=query_degraded）：
 *                      可查字段太少 / 标题像出版项——无匹配不构成证据，不判 NOT_FOUND
 */
export type CitationMetadataStatus =
  | "VERIFIED"
  | "METADATA_MISMATCH"
  | "AMBIGUOUS"
  | "NOT_FOUND"
  | "PROVIDER_ERROR"
  | "UNRESOLVED";

/** 单 provider 尝试记录（失败语义与结论分离） */
export interface ProviderAttempt {
  provider: CanonicalSourceProvider;
  outcome: "match" | "mismatch" | "not_found" | "error" | "ambiguous";
  note?: string;
}

export interface CitationFieldMismatch {
  field: "title" | "authors" | "year" | "venue" | "doi" | "arxivId";
  /** 草稿所写 */
  expected?: string;
  /** canonical 实际 */
  actual?: string;
  note?: string;
  /**
   * 差异的性质（v6 起增量字段）：cross_language_unconfirmed = 题名语种不同且权威源没有
   * 原文题名可比——差异保留但未经证实，不是已确认的字段错误。缺省 = 已确认的字段差异。
   */
  kind?: "cross_language_unconfirmed";
}

/**
 * 题名的语言维度（v6）：书目的实体身份（DOI / arXiv id 命中）与题名字段是否一致分开。
 *   bilingual_verified         引用题名与权威源著录题名语种不同，但权威源给出的原文题名
 *                              （Crossref original-title 等）与引用题名一致 → 等价证据成立
 *   cross_language_unconfirmed 语种不同且没有等价证据 → 题名差异保留，待人工核验
 */
export interface TitleLanguageFinding {
  kind: "bilingual_verified" | "cross_language_unconfirmed";
  /** 引用题名 / 权威源题名是否含汉字（han / non_han / none，见 titleLanguage.ts） */
  cited: TitleScript;
  canonical: TitleScript;
  /** 参与比对并一致的原文题名 */
  aliases?: string[];
}

export interface CitationVerificationRecord {
  referenceId: string;
  status: CitationMetadataStatus;
  /** 条目类型（v3 起；software 走官方 repository/docs 核验而非学术库） */
  kind?: ReferenceKind;
  /**
   * 存在性可疑（probable fabrication）：仅当强证据（多源一致 NOT_FOUND、
   * 且各次检索本身成功）才为 true。NOT_FOUND 本身不等于捏造。
   */
  probableFabrication: boolean;
  canonical?: CanonicalPaperRecord;
  mismatches?: CitationFieldMismatch[];
  /** 题名的语言维度（v6 起增量字段；与 mismatches[].kind 同源，VERIFIED 的记录也可带） */
  titleLanguage?: TitleLanguageFinding;
  attempts: ProviderAttempt[];
  checkedAt: string;
  /** 输入指纹 = ReferenceEntry.fingerprint（复用判据） */
  fingerprint: string;
  /**
   * 核验算法版本（归一化 / 打分 / query plan）。与当前版本不一致的记录视为过期，
   * 下次核验自动重查——算法升级后旧 NOT_FOUND 不会因条目原文未变而被沿用。
   * 旧记录无此字段 → 过期。
   */
  algorithmVersion?: string;
  error?: string;
  /**
   * PROVIDER_ERROR 的机器可读分类（M13.6）：rate_limited ≠ 不存在 ≠ 超时。
   * 限流 / 超时 / 网络 / 5xx 是可重试的瞬时失败（本字段 + retryNotBefore
   * 声明重试资格与下一次可重试时间）；404 等权威否定不会出现在这里。
   */
  providerError?: {
    kind: "rate_limited" | "timeout" | "network_error" | "server_error" | "aborted" | "http_error";
    /** 建议等待（毫秒；来自 Retry-After / provider 冷却） */
    retryAfterMs?: number;
  };
  /** 可重试失败的最早可重试时间（ISO 8601；冷却截止） */
  retryNotBefore?: string;
  /**
   * 检索覆盖（v5 起，增量字段；旧记录缺省）：NOT_FOUND / UNRESOLVED 背后的检索到底做得多完整。
   * 「查询本身不充分」「部分来源没能回答」「各来源都回答了但无匹配」是三种不同的事实，
   * 不能都显示成同一句「未找到」。
   */
  lookupCoverage?: CitationLookupCoverage;
}

export type CitationLookupCoverageOutcome =
  /** 各来源都成功回答，且查询充分：确实无匹配 */
  | "complete_no_match"
  /** 有来源给出无匹配，但另有来源出错 / 超时 / 限流而没能回答 */
  | "partial_no_match"
  /** 查询本身不充分（可查字段太少或条目解析质量差）：无匹配不构成证据 */
  | "query_degraded"
  /** 没有任何来源给出结论（全部出错，或没有任何来源能回答此类查询） */
  | "no_answer";

export interface CitationLookupCoverage {
  outcome: CitationLookupCoverageOutcome;
  /** 给出权威「无匹配」的来源数 */
  notFoundProviders: number;
  /** 出错 / 超时 / 限流而未能回答的来源数 */
  erroredProviders: number;
  /** 给出候选但因身份 / 类型不符被拒绝的来源数 */
  rejectedProviders?: number;
  /** 人读依据（进了报告与界面；不替用户下「文献不存在」的结论） */
  note: string;
}

// ---- Layer 2：semantic verification（(claim, citation) 单记录） ----

/**
 * 文献是否支持正文论断（verdict 枚举冻结，不随意扩展）。
 * INSUFFICIENT_EVIDENCE ≠ 不支持——只表示证据不足以判定（如仅拿到 abstract）。
 * NO_CONTRADICTION_DETECTED 仅在 contradiction_only 模式产生：检查过证据、
 * 未发现明显矛盾（不是「支持」的判断）。
 */
export type ClaimSupportVerdict =
  | "SUPPORTED"
  | "PARTIALLY_SUPPORTED"
  | "UNSUPPORTED"
  | "CONTRADICTED"
  | "INSUFFICIENT_EVIDENCE"
  | "SKIPPED"
  | "NO_CONTRADICTION_DETECTED";

/** 证据等级（诚实标注，不假装 full-text verified） */
export type EvidenceLevel =
  | "abstract"
  | "metadata"
  | "snippet"
  | "web"
  | "fulltext"
  | "repository"
  | "official_docs";

export interface EvidenceRecord {
  /** 证据来源（provider:recordId 或 URL） */
  source: string;
  /** 实际检索到的引文——禁止模型生成「像论文原文」的内容 */
  text: string;
  evidenceLevel: EvidenceLevel;
  /** 被引论文内位置（fulltext 证据才有） */
  page?: number;
  url?: string;
  doi?: string;
  retrievedAt: string;
}

/** 引用优先级（RefWarden rubric：obligatory = 论断依赖该来源） */
export type ClaimPriority = "obligatory" | "helpful";

export type ClaimCitationStatus = "pending" | "verified" | "skipped" | "failed";

/**
 * 证据不足 / 跳过的结构化原因（有限枚举，UI 可按类别解释；不做自由文本归因）：
 *   NO_EVIDENCE            只获取到书目 metadata，没有摘要/正文/仓库描述等可判证据
 *   ABSTRACT_ONLY          只有 abstract（或 repository 描述）级证据，claim 超出其支持范围
 *   FULLTEXT_UNAVAILABLE   全文无法获取（预留：fulltext 证据链路）
 *   PROVIDER_ERROR         模型 / 检索 provider 查询失败
 *   REFERENCE_UNVERIFIED   文献真实性未确立（NOT_FOUND/PROVIDER_ERROR 等），语义核验跳过
 *   LOW_RELEVANCE          现有证据与 claim 相关性不足（预留：相关性打分）
 *   UNQUOTED_CONTRADICTION judge 判 CONTRADICTED 但引不出逐字反向引文——矛盾结论
 *                          不可采信，确定性降级为 INSUFFICIENT_EVIDENCE
 *   CITATION_BINDING_UNRESOLVED 引用标记与原子论断的对应关系无法确定（拆解不可用，或
 *                          模型给的绑定在原文里站不住）。有证据但不知道核对哪条论断，
 *                          不作实质判断；与 NO_EVIDENCE（没有证据）是两回事
 *   OWN_EXPERIMENT_RESOURCE_CITATION 资源出处引用：引用标识本文实验所用数据 / 工具的
 *                          来源，本文的采样、划分与运行设定由本研究自证，语义核验跳过
 */
export type InsufficientReasonCode =
  | "NO_EVIDENCE"
  | "ABSTRACT_ONLY"
  | "FULLTEXT_UNAVAILABLE"
  | "PROVIDER_ERROR"
  | "REFERENCE_UNVERIFIED"
  | "LOW_RELEVANCE"
  | "UNQUOTED_CONTRADICTION"
  | "CITATION_BINDING_UNRESOLVED"
  | "OWN_EXPERIMENT_RESOURCE_CITATION";

/**
 * 论断与引用组的对应关系是怎么建立的（v7 起写入记录；旧记录缺省）。
 *   model       拆解模型给出、并经原文位置校验的绑定（被剔除的标记记在 rejectedCitationIds）
 *   sentence    整句绑定：简单句，或句末标记支撑整句
 *   unresolved  归属不清：保留了引用的出处（整句），但没有确定它支撑哪条论断，未作实质判断
 */
export interface ClaimBinding {
  method: "model" | "sentence" | "unresolved";
  /** model：校验时被剔除的标记（不在该论断的原文片段附近） */
  rejectedCitationIds?: string[];
}

/**
 * 一条 (atomic claim, citation group) 语义核验记录。
 *
 * 记录粒度 = 原子论断 × 引用组（v4 起）：一个引用组（如 [35, 2, 5]）对一条
 * 原子论断产生一条记录，组内成员在 referenceIds 中共同承担支撑责任；
 * 不再是「句子 × 每篇文献」的笛卡尔积——不要求组内每篇单独覆盖整个论断。
 * referenceId 保留为首成员（anchor，兼容旧 UI / 导出定位）。
 */
export interface ClaimCitationRecord {
  claimCitationId: string;
  /** 引用组锚点 callout（组的 citationId） */
  citationId: string;
  /** anchor 成员（referenceIds[0]；兼容单引用展示） */
  referenceId: string;
  /** 引用组全部成员（共同支撑；单引用 = 长度 1） */
  referenceIds: string[];
  /** 原始引用标记（如 "[35, 2, 5]"；旧记录缺省 = 单引用） */
  groupRawText?: string;
  /** 该论断在句内拆解后的序号（1 起；单论断句子为 1） */
  claimIndex?: number;
  /** 原子论断（可独立判断真假的单一命题；拆解自 callout 所在句子） */
  claimText: string;
  /** Optional intent/relevance projections; legacy records need not contain them. */
  citationIntent?: import("./citationIntent.js").CitationIntent;
  relevance?: import("./citationIntent.js").CitationRelevance;
  claimSupported?: boolean;
  /** Exact quote retained separately, without rewriting any member's evidence. */
  keyQuote?: string;
  /** 拆解来源句（展示/追溯用；marker 原样） */
  sourceSentence?: string;
  sectionId: string;
  page: number;
  chunkId: string;
  priority: ClaimPriority;
  /** 前置 Layer 1 结论快照（anchor 成员；NOT_FOUND/PROVIDER_ERROR 等 → semantic SKIPPED） */
  metadataStatus: CitationMetadataStatus | "SKIPPED_NO_METADATA";
  verdict: ClaimSupportVerdict;
  reason?: string;
  /** INSUFFICIENT_EVIDENCE / SKIPPED / failed 的结构化原因（有限枚举） */
  reasonCode?: InsufficientReasonCode;
  /** 论断与引用组的对应关系是怎么建立的（v7 起；旧记录缺省） */
  binding?: ClaimBinding;
  evidence: EvidenceRecord[];
  /** 组内被排除出证据的成员（真实性未确立 / 无摘要），追溯用 */
  excludedReferenceIds?: string[];
  /** 确定性派生（deriveClaimSeverity），模型不凭感觉定级 */
  severity: FindingSeverity;
  status: ClaimCitationStatus;
  /** judge 模型标签（telemetry） */
  model?: string;
  error?: string;
  verifiedAt?: string;
  /** 输入指纹（atomic claim + 引用组 canonical 指纹 + 模式） */
  fingerprint: string;
  /** 写入时的语义核验算法版本（SEMANTIC_VERIFICATION_VERSION；旧版本记录视为过期缓存） */
  semanticVersion?: number;
}

// ---- 确定性 severity 派生（RefWarden derive_severity 规则适配） ----

/**
 * severity 从 (fabrication, verdict, priority) 确定性派生：
 *   probable fabrication                    → critical（存在性硬伤）
 *   UNSUPPORTED/CONTRADICTED + obligatory   → critical（关键论断无支撑）
 *   UNSUPPORTED/CONTRADICTED + helpful      → minor
 *   PARTIALLY_SUPPORTED + obligatory       → major
 *   PARTIALLY_SUPPORTED + helpful          → minor
 *   INSUFFICIENT_EVIDENCE                  → info（自动核验无法判断 ≠ 论文问题，
 *                                          不构成任何级别的论文 Finding，仅诊断展示）
 *   SUPPORTED / SKIPPED /
 *   NO_CONTRADICTION_DETECTED              → info（不构成问题）
 */
export function deriveClaimSeverity(input: {
  probableFabrication: boolean;
  verdict: ClaimSupportVerdict;
  priority: ClaimPriority;
}): FindingSeverity {
  if (input.probableFabrication) {
    return "critical";
  }
  if (input.verdict === "UNSUPPORTED" || input.verdict === "CONTRADICTED") {
    return input.priority === "obligatory" ? "critical" : "minor";
  }
  if (input.verdict === "PARTIALLY_SUPPORTED") {
    return input.priority === "obligatory" ? "major" : "minor";
  }
  return "info";
}
