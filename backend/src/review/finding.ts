/**
 * ReviewFinding：结构化审稿结论的统一载体。
 *
 * 与既有 ReviewIssue（三路审稿的 workflow 内部结构）的区别：
 * ReviewFinding 是跨 review pass 持久化的领域事实——每条 finding 都带
 * section / page / chunk provenance 与状态机（open → resolved / dismissed），
 * 是 Citation Integrity Gate 与后续聚合层的输入。
 * 禁止让模型输出一坨 Markdown 作为唯一事实源。
 */

export const FINDING_CATEGORIES = [
  "fact",
  "academic",
  "style",
  "citation",
  "consistency",
  // M12.2 B3：视觉类目（figure/table 环境与图表一致性检查的产出）。
  // additive 追加在末尾——旧 JSON 不含该值仍可读，序列化路径零迁移。
  "visual",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export const FINDING_SEVERITIES = ["critical", "major", "minor", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINDING_STATUSES = ["open", "resolved", "dismissed"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

/**
 * M12.2 B3 视觉 finding 的核验状态（Figure ≠ Evidence 纪律的落地形态）：
 * - verified_deterministic：确定性检查产出（label/ref/数字一致性等，机器可复核）；
 * - model_observation：vision 模型的结构化观察——**永远不是自动核验的证据**，
 *   只作为待作者复核的审稿事实呈现；
 * - needs_author_review：无法自动判定（启发式 caption 匹配 / 模型不确定 /
 *   检查执行失败后的显式待办），绝不静默丢弃。
 */
export const FINDING_VERIFICATION_STATUSES = [
  "verified_deterministic",
  "model_observation",
  "needs_author_review",
] as const;
export type FindingVerificationStatus = (typeof FINDING_VERIFICATION_STATUSES)[number];

/** 视觉检查自评置信度（与 vision/types.ts 的 VisionConfidence 值域对齐；本模块自持防反向依赖） */
export const FINDING_VISUAL_CONFIDENCES = ["high", "medium", "low"] as const;
export type FindingVisualConfidence = (typeof FINDING_VISUAL_CONFIDENCES)[number];

/**
 * 确定性 grounding（PDF 分章节 findings 进入聚合报告时由 paper/findingGrounding 填写；additive 可选）：
 * 只加标签、不改原始 page / claimText。旧报告没有这些字段——读取端按「未定位 / 仅自报页码」呈现。
 */
export const FINDING_GROUNDING_LOCATIONS = ["exact", "fuzzy", "not-located", "section-level"] as const;
export type FindingGroundingLocation = (typeof FINDING_GROUNDING_LOCATIONS)[number];
/** 页码依据：unit（chunk.units 版面单元级）/ chunk-range（仅 chunk 页范围，旧产物）/ none（无页码） */
export const FINDING_GROUNDING_PAGE_SOURCES = ["unit", "chunk-range", "none"] as const;
export type FindingGroundingPageSource = (typeof FINDING_GROUNDING_PAGE_SOURCES)[number];

export interface FindingGrounding {
  /** claimText 是否在原文定位到（exact / fuzzy） */
  quoteLocated: boolean;
  /** 定位到的真实页码（未定位 = []；chunk-range 可能是范围） */
  pages: number[];
  /** 模型自报页码（原始 finding.page，未改写） */
  reportedPage?: number;
  location: FindingGroundingLocation;
  pageSource: FindingGroundingPageSource;
  /** 自报页码与定位页码不一致（且定位到了页码） */
  pageCorrected: boolean;
  chunkId?: string;
  /** fuzzy 时命中的窗口长度（compact 字符数） */
  matchedChars?: number;
}

/** 版面残留嫌疑原因（标签，绝不删除 finding） */
export const FINDING_ARTIFACT_SUSPECT_REASONS = ["removed-header", "removed-footer", "duplicated-section-title"] as const;
export type FindingArtifactSuspectReason = (typeof FINDING_ARTIFACT_SUSPECT_REASONS)[number];

/**
 * 「待视觉核查」的判定信号（additive；见 review/findingEpistemic.ts）：
 * - layout-claim：意见断言排版 / 断行 / 缩进 / 换行 / 残留等版面缺陷；
 * - math-linearized：所引文字是线性转写的公式（带解析器的上下标标记）；
 * - parser-script-notation：把解析器的上下标标记 _{…} / ^{…} 当成论文里的 LaTeX 残留；
 * - self-hedged：审稿方自己说只看到了抽取文字 / 图像本身看不到；
 * - figure-appearance：对刻度 / 图例 / 线型等图形外观的判断。
 */
export const FINDING_VISUAL_CHECK_SIGNALS = ["layout-claim", "math-linearized", "parser-script-notation", "self-hedged", "figure-appearance"] as const;
export type FindingVisualCheckSignal = (typeof FINDING_VISUAL_CHECK_SIGNALS)[number];

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export interface ReviewFinding {
  findingId: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** provenance：至少 page / sectionId / chunkId / figureEnvRef（visual）之一必填（构造函数保证） */
  sectionId?: string;
  page?: number;
  chunkId?: string;
  /**
   * M12.2 B3 视觉锚（仅 visual 类目使用；additive 可选）：
   * VisualArtifactView id（如 "tex:main.tex:figure-2" / "pdf:S0001:B0005"）
   * 或 LaTeX 环境 ref。作为 provenance 的第四种形态（与 EvidenceLocation 的
   * figureBlockId 先例一致）。
   */
  figureEnvRef?: string;
  /** 资产预览路径（pdf: figures/<sid>/<name>；latex: includegraphics 相对路径；gen: figs/generated/…） */
  assetRef?: string;
  /** 视觉检查自评置信度（visual 类目；缺省 = 未给出） */
  visualConfidence?: FindingVisualConfidence;
  /** 核验状态（visual 类目；确定性检查恒 verified_deterministic，模型观察恒非 verified） */
  verificationStatus?: FindingVerificationStatus;
  /** 关联正文论断（citation / fact 类 finding 常有） */
  claimText?: string;
  message: string;
  suggestion?: string;
  /**
   * M15.12 B2（全文级 pass）additive：finding 自评置信度（high/medium/low）。
   * 仅 fullpaper-review pass 填写；旧 JSON 缺省即通过（与 visualConfidence 同纪律）。
   */
  confidence?: "high" | "medium" | "low";
  /**
   * M15.12 B2 additive：该 finding 指出的证据缺口（缺什么实验/对照/数据）。
   * 仅 fullpaper-review pass 填写；缺实验=证据缺口，绝不引导伪造实验。
   */
  evidenceGap?: string;
  evidenceIds?: string[];
  citationIds?: string[];
  referenceId?: string;
  /**
   * 确定性 grounding（additive 可选；见 FindingGrounding）。只加标签：原始 page / claimText 不改写。
   */
  grounding?: FindingGrounding;
  /**
   * 版面残留嫌疑：引文对应被移除的页眉 / 页脚片段，或被页眉重复到别处的章节标题。
   * 只是标签（「疑似版面残留，需复核」），绝不据此删除 finding。
   */
  artifactSuspect?: boolean;
  artifactSuspectReason?: FindingArtifactSuspectReason;
  artifactSuspectDetail?: string;
  /**
   * 待视觉核查（additive 可选；见 review/findingEpistemic.ts）：这条意见的结论是对版式 / 公式 /
   * 图表呈现效果的判断，依据只有 PDF 文本层——分章节审阅没有看渲染后的页面，结论未经确认。
   * 只是标签：severity / category 原样保留，条目不删。
   */
  visualCheckPending?: boolean;
  /** 判定依据（哪些确定性信号触发） */
  visualCheckBasis?: FindingVisualCheckSignal[];
  /**
   * 审稿方自己声明未能核验（additive 可选；见 review/findingEpistemic.ts）：message 带审稿指令
   * 要求的显式标注（「局部无法验证」/「无法核验」/ INSUFFICIENT_EVIDENCE）——判断所需的材料
   * 不在审稿上下文里，这条意见以疑问形式提出，不是已确认的缺陷。只是标签：severity / category
   * 原样保留，条目不删。
   */
  selfDeclaredUnverifiable?: boolean;
  /**
   * 同根因簇（additive 可选）：root 与成员都带 clusterId（cluster-<root findingId>）；
   * 成员另有 duplicateOf 指向簇内最早的一条，root 带 clusterSize。每条 finding 都保留。
   */
  clusterId?: string;
  duplicateOf?: string;
  clusterSize?: number;
  status: FindingStatus;
  /** 产生该 finding 的 review pass（如 "citation-integrity" / "section-review"） */
  source: string;
  createdAt: string;
  updatedAt: string;
}

/** severity 排序权重（聚合与展示排序用） */
const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 3,
  major: 2,
  minor: 1,
  info: 0,
};

export function severityRank(severity: FindingSeverity): number {
  return SEVERITY_ORDER[severity];
}

/** 构造 finding（强制 provenance 与时间戳，禁止拼裸对象散落各处） */
export function createFinding(input: {
  findingId: string;
  category: FindingCategory;
  severity: FindingSeverity;
  message: string;
  source: string;
  now: string;
  sectionId?: string;
  page?: number;
  chunkId?: string;
  figureEnvRef?: string;
  assetRef?: string;
  visualConfidence?: FindingVisualConfidence;
  verificationStatus?: FindingVerificationStatus;
  claimText?: string;
  suggestion?: string;
  confidence?: "high" | "medium" | "low";
  evidenceGap?: string;
  evidenceIds?: string[];
  citationIds?: string[];
  referenceId?: string;
}): ReviewFinding {
  if (
    input.sectionId === undefined &&
    input.page === undefined &&
    input.chunkId === undefined &&
    // M12.2 B3：visual 类目允许以 figureEnvRef 作为唯一 provenance
    //（图表锚本身即可定位；见 ReviewFinding.figureEnvRef 注释）
    input.figureEnvRef === undefined
  ) {
    throw new Error(
      `createFinding(${input.findingId}) 缺少 provenance：需要 sectionId / page / chunkId / figureEnvRef 至少其一`,
    );
  }
  if (input.message.trim() === "") {
    throw new Error(`createFinding(${input.findingId}) message 不能为空`);
  }
  return {
    findingId: input.findingId,
    category: input.category,
    severity: input.severity,
    ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
    ...(input.page !== undefined ? { page: input.page } : {}),
    ...(input.chunkId !== undefined ? { chunkId: input.chunkId } : {}),
    ...(input.figureEnvRef !== undefined ? { figureEnvRef: input.figureEnvRef } : {}),
    ...(input.assetRef !== undefined ? { assetRef: input.assetRef } : {}),
    ...(input.visualConfidence !== undefined ? { visualConfidence: input.visualConfidence } : {}),
    ...(input.verificationStatus !== undefined
      ? { verificationStatus: input.verificationStatus }
      : {}),
    ...(input.claimText !== undefined ? { claimText: input.claimText } : {}),
    message: input.message,
    ...(input.suggestion !== undefined ? { suggestion: input.suggestion } : {}),
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
    ...(input.evidenceGap !== undefined ? { evidenceGap: input.evidenceGap } : {}),
    ...(input.evidenceIds !== undefined && input.evidenceIds.length > 0
      ? { evidenceIds: input.evidenceIds }
      : {}),
    ...(input.citationIds !== undefined && input.citationIds.length > 0
      ? { citationIds: input.citationIds }
      : {}),
    ...(input.referenceId !== undefined ? { referenceId: input.referenceId } : {}),
    status: "open",
    source: input.source,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/**
 * 防御性读取（磁盘 JSON → ReviewFinding；结构损坏返回 undefined）。
 *
 * M12.2 B3 additive 语义：
 * - 旧 JSON（无 figureEnvRef/assetRef/visualConfidence/verificationStatus、
 *   category 不含 visual）必须原样可读——新字段全部 optional，缺省即通过；
 * - 新字段「存在但类型/枚举非法」视为结构损坏（整条丢弃并计入 readFindings
 *   的 dropped，绝不带病进聚合层）；
 * - provenance 判定同步扩展：visual 类目允许仅 figureEnvRef。
 */
export function readFinding(value: unknown): ReviewFinding | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const findingId = typeof record["findingId"] === "string" ? record["findingId"] : undefined;
  const message = typeof record["message"] === "string" ? record["message"] : undefined;
  const category = record["category"];
  const severity = record["severity"];
  const status = record["status"];
  const source = typeof record["source"] === "string" ? record["source"] : undefined;
  const createdAt = typeof record["createdAt"] === "string" ? record["createdAt"] : undefined;
  const figureEnvRef = record["figureEnvRef"];
  const assetRef = record["assetRef"];
  const visualConfidence = record["visualConfidence"];
  const verificationStatus = record["verificationStatus"];
  if (
    findingId === undefined ||
    message === undefined ||
    source === undefined ||
    createdAt === undefined ||
    !isOneOf(FINDING_CATEGORIES, category) ||
    !isOneOf(FINDING_SEVERITIES, severity) ||
    !isOneOf(FINDING_STATUSES, status) ||
    (record["sectionId"] === undefined &&
      record["page"] === undefined &&
      record["chunkId"] === undefined &&
      figureEnvRef === undefined) ||
    (figureEnvRef !== undefined && typeof figureEnvRef !== "string") ||
    (assetRef !== undefined && typeof assetRef !== "string") ||
    (visualConfidence !== undefined && !isOneOf(FINDING_VISUAL_CONFIDENCES, visualConfidence)) ||
    (verificationStatus !== undefined && !isOneOf(FINDING_VERIFICATION_STATUSES, verificationStatus)) ||
    (record["confidence"] !== undefined && !isOneOf(["high", "medium", "low"] as const, record["confidence"])) ||
    (record["evidenceGap"] !== undefined && typeof record["evidenceGap"] !== "string")
  ) {
    return undefined;
  }
  return stripInvalidGroundingFields(record, value as ReviewFinding);
}

/** grounding 结构校验（存在但非法 → undefined） */
function readFindingGrounding(value: unknown): FindingGrounding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const location = value["location"];
  const pageSource = value["pageSource"];
  const pages = value["pages"];
  const reportedPage = value["reportedPage"];
  const matchedChars = value["matchedChars"];
  if (
    typeof value["quoteLocated"] !== "boolean" ||
    typeof value["pageCorrected"] !== "boolean" ||
    !isOneOf(FINDING_GROUNDING_LOCATIONS, location) ||
    !isOneOf(FINDING_GROUNDING_PAGE_SOURCES, pageSource) ||
    !Array.isArray(pages) ||
    !pages.every((page) => typeof page === "number" && Number.isInteger(page) && page > 0) ||
    (reportedPage !== undefined && (typeof reportedPage !== "number" || !Number.isInteger(reportedPage) || reportedPage <= 0)) ||
    (matchedChars !== undefined && (typeof matchedChars !== "number" || !Number.isInteger(matchedChars) || matchedChars <= 0)) ||
    (value["chunkId"] !== undefined && typeof value["chunkId"] !== "string")
  ) {
    return undefined;
  }
  return {
    quoteLocated: value["quoteLocated"],
    pages: pages as number[],
    ...(reportedPage !== undefined ? { reportedPage } : {}),
    location,
    pageSource,
    pageCorrected: value["pageCorrected"],
    ...(value["chunkId"] !== undefined ? { chunkId: value["chunkId"] as string } : {}),
    ...(matchedChars !== undefined ? { matchedChars } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * additive grounding / 簇字段的防御处理：字段存在但非法 → 只丢弃非法标签，finding 本身保留
 * （不因标签损坏丢掉一条问题；旧 JSON 没有这些字段时原样返回）。
 */
function stripInvalidGroundingFields(record: Record<string, unknown>, finding: ReviewFinding): ReviewFinding {
  const invalid: string[] = [];
  if (record["grounding"] !== undefined && readFindingGrounding(record["grounding"]) === undefined) {
    invalid.push("grounding");
  }
  if (record["artifactSuspect"] !== undefined && typeof record["artifactSuspect"] !== "boolean") {
    invalid.push("artifactSuspect");
  }
  if (record["artifactSuspectReason"] !== undefined && !isOneOf(FINDING_ARTIFACT_SUSPECT_REASONS, record["artifactSuspectReason"])) {
    invalid.push("artifactSuspectReason");
  }
  if (record["artifactSuspectDetail"] !== undefined && typeof record["artifactSuspectDetail"] !== "string") {
    invalid.push("artifactSuspectDetail");
  }
  // 待视觉核查标记：标记本身非法 → 连同依据一起丢弃（没有标记的依据没有意义）；
  // 依据只有在标记为 true 且每个信号都是合法枚举时才保留
  const visualBasis = record["visualCheckBasis"];
  if (record["visualCheckPending"] !== undefined && typeof record["visualCheckPending"] !== "boolean") {
    invalid.push("visualCheckPending", "visualCheckBasis");
  } else if (
    visualBasis !== undefined &&
    (record["visualCheckPending"] !== true ||
      !Array.isArray(visualBasis) ||
      visualBasis.length === 0 ||
      !visualBasis.every((signal) => isOneOf(FINDING_VISUAL_CHECK_SIGNALS, signal)))
  ) {
    invalid.push("visualCheckBasis");
  }
  // 审稿方声明未能核验的标记：不是布尔 → 只丢弃该标签
  if (record["selfDeclaredUnverifiable"] !== undefined && typeof record["selfDeclaredUnverifiable"] !== "boolean") {
    invalid.push("selfDeclaredUnverifiable");
  }
  for (const key of ["clusterId", "duplicateOf"]) {
    if (record[key] !== undefined && (typeof record[key] !== "string" || record[key] === "")) {
      invalid.push(key);
    }
  }
  if (record["clusterSize"] !== undefined && (typeof record["clusterSize"] !== "number" || !Number.isInteger(record["clusterSize"]) || record["clusterSize"] < 1)) {
    invalid.push("clusterSize");
  }
  if (invalid.length === 0) {
    return finding;
  }
  const copy: Record<string, unknown> = { ...record };
  for (const key of invalid) {
    delete copy[key];
  }
  return copy as unknown as ReviewFinding;
}

/** 读取一组 finding（checkpoint / 报告 JSON），损坏条目丢弃并计数 */
export function readFindings(value: unknown): { findings: ReviewFinding[]; dropped: number } {
  if (!Array.isArray(value)) {
    return { findings: [], dropped: 0 };
  }
  const findings: ReviewFinding[] = [];
  let dropped = 0;
  for (const entry of value) {
    const finding = readFinding(entry);
    if (finding === undefined) {
      dropped += 1;
    } else {
      findings.push(finding);
    }
  }
  return { findings, dropped };
}
