/**
 * 正文覆盖清单 + 能力边界（existing_paper_review 聚合报告的 additive coverage 块；纯确定性）。
 *
 * 纪律：
 * - 按字符记账，而不是按章节计数：reviewed + skipped + failed = total（不变量）；
 * - 未审阅的章节逐条列出原因，不把「跳过 / 失败 / 未排期」混成一个数字；
 * - 显式声明未评估的内容（图表等视觉内容）与本次 run 真实的能力边界
 *   （引用语义核验模式 / 是否接入研究证据 / 视觉内容是否评估）；
 * - 章节计数与解析质量（extractionQuality）都不等于文本覆盖率——渲染端必须分开表述。
 */

import type { PaperDocument } from "./types.js";

export const REVIEW_TEXT_COVERAGE_REASONS = [
  /** 参考文献章节按设计不审（当前调度并未排除参考文献——只有真的未审时才使用） */
  "references-not-reviewed-by-design",
  /** 正文不足最小镇字符数（只有标题 / 极短章节） */
  "below-min-chars",
  /** 模型调用失败（节内重试耗尽） */
  "review-failed",
  /** 本轮未排期（超出单轮章节上限等） */
  "not-scheduled",
  /** 没有任何文本 chunk（纯标题章节） */
  "no-text-content",
] as const;
export type ReviewTextCoverageReason = (typeof REVIEW_TEXT_COVERAGE_REASONS)[number];

export const REVIEW_TEXT_COVERAGE_REASON_LABELS: Record<ReviewTextCoverageReason, string> = {
  "references-not-reviewed-by-design": "参考文献按设计不审阅",
  "below-min-chars": "低于最小镇字符数",
  "review-failed": "审阅失败",
  "not-scheduled": "本轮未排期（超出单轮章节上限）",
  "no-text-content": "没有正文文本",
};

export interface ReviewTextCoverageEntry {
  sectionId: string;
  title: string;
  chars: number;
  reason: ReviewTextCoverageReason;
}

export interface ReviewTextCoverage {
  /** 全文文本层总字符数（全部 chunk 文本） */
  totalTextChars: number;
  reviewedChars: number;
  skippedChars: number;
  failedChars: number;
  /** 未审阅（跳过 / 失败 / 未排期）的章节清单与原因，按文档顺序 */
  unreviewed: ReviewTextCoverageEntry[];
  /** reviewed 集合的来源：stage-result（逐节终态）/ derived（旧 checkpoint 缺逐节记录，按同一筛选规则推导） */
  basis: "stage-result" | "derived";
}

/** 本工作流恒不评估的内容（文本层审阅的范围之外） */
export const REVIEW_NOT_EVALUATED = ["visual-content"] as const;
export type ReviewNotEvaluatedItem = (typeof REVIEW_NOT_EVALUATED)[number];

export const REVIEW_NOT_EVALUATED_LABELS: Record<ReviewNotEvaluatedItem, string> = {
  "visual-content": "图表等视觉内容（图像、版式、渲染效果）",
};

export type ReviewCitationSemanticVerification = "off" | "contradiction_only" | "full";

/** 本次 run 真实的能力边界（渲染端原样呈现，不夸大也不隐瞒） */
export interface ReviewCapabilityBoundary {
  citationSemanticVerification: ReviewCitationSemanticVerification;
  /** existing_paper_review 不连接研究证据 / 证据库——恒为 false */
  researchEvidenceConnected: false;
  /** 分章节审阅只看 PDF 文本层——视觉内容恒未评估 */
  visualContentEvaluated: false;
}

export const REVIEW_CAPABILITY_STATEMENTS = {
  citationSemanticVerification: (mode: ReviewCitationSemanticVerification): string =>
    mode === "off"
      ? "引用语义核验：未开启（off；本轮没有判断被引文献是否支持正文论断）"
      : mode === "contradiction_only"
        ? "引用语义核验：仅检查明显冲突（contradiction_only；不判断引用是否充分支持论断）"
        : "引用语义核验：完整核验（full；请求判断被引文献是否支持论断，实际范围以记录为准）",
  researchEvidenceConnected: (_connected: false): string => "研究证据：未接入（本工作流不连接证据库 / 外部研究证据，不做证据核验）",
  visualContentEvaluated: (_evaluated: false): string => "视觉内容：未评估（只审阅 PDF 文本层；图像、版式与渲染效果不在范围内）",
} as const;

export function capabilityBoundary(citationSemanticMode: string | undefined): ReviewCapabilityBoundary {
  const mode: ReviewCitationSemanticVerification =
    citationSemanticMode === "off" || citationSemanticMode === "contradiction_only" ? citationSemanticMode : "full";
  return { citationSemanticVerification: mode, researchEvidenceConnected: false, visualContentEvaluated: false };
}

/** 能力边界的人读陈述（报告 / CLI 用） */
export function capabilityStatements(boundary: ReviewCapabilityBoundary): string[] {
  return [
    REVIEW_CAPABILITY_STATEMENTS.citationSemanticVerification(boundary.citationSemanticVerification),
    REVIEW_CAPABILITY_STATEMENTS.researchEvidenceConnected(boundary.researchEvidenceConnected),
    REVIEW_CAPABILITY_STATEMENTS.visualContentEvaluated(boundary.visualContentEvaluated),
  ];
}

export interface BuildTextCoverageInput {
  document: Pick<PaperDocument, "sections" | "chunks" | "referencesSectionId"> | null;
  /** review.sections stage 结果里的逐节终态（reviewedSections；旧 checkpoint 可能没有） */
  reviewedSectionIds: readonly string[] | undefined;
  failedSectionIds: readonly string[];
  /** 与 reviewSectionsStage 同一门槛与上限（reviewed 缺省时按同一规则推导） */
  minSectionChars: number;
  sectionLimit: number;
}

/** 按字符记账的正文覆盖清单；document 不可用时返回 undefined（调用方省略该块） */
export function buildTextCoverage(input: BuildTextCoverageInput): ReviewTextCoverage | undefined {
  const document = input.document;
  if (document === null) {
    return undefined;
  }
  const charsBySection = new Map<string, number>();
  for (const chunk of document.chunks) {
    charsBySection.set(chunk.sectionId, (charsBySection.get(chunk.sectionId) ?? 0) + chunk.text.length);
  }
  const failed = new Set(input.failedSectionIds);
  let reviewed: Set<string>;
  let basis: ReviewTextCoverage["basis"];
  if (input.reviewedSectionIds !== undefined) {
    reviewed = new Set(input.reviewedSectionIds);
    basis = "stage-result";
  } else {
    // 与 reviewSectionsStage 同一筛选规则：有文本且 ≥ 最小镇字符数，按文档顺序取前 sectionLimit 个
    const scopes = document.sections.filter((section) => (charsBySection.get(section.sectionId) ?? 0) >= input.minSectionChars);
    reviewed = new Set(scopes.slice(0, Math.max(0, input.sectionLimit)).map((section) => section.sectionId));
    basis = "derived";
  }
  const coverage: ReviewTextCoverage = { totalTextChars: 0, reviewedChars: 0, skippedChars: 0, failedChars: 0, unreviewed: [], basis };
  for (const section of document.sections) {
    const chars = charsBySection.get(section.sectionId) ?? 0;
    coverage.totalTextChars += chars;
    if (failed.has(section.sectionId)) {
      coverage.failedChars += chars;
      coverage.unreviewed.push({ sectionId: section.sectionId, title: section.title, chars, reason: "review-failed" });
      continue;
    }
    if (reviewed.has(section.sectionId)) {
      coverage.reviewedChars += chars;
      continue;
    }
    coverage.skippedChars += chars;
    // 当前调度并不排除参考文献章节（≥ 最小镇字符数即审阅），所以这里不会出现「按设计不审」；
    // 该原因保留在枚举里供其他产生方 / 渲染端使用。
    const reason: ReviewTextCoverageReason = chars === 0 ? "no-text-content" : chars < input.minSectionChars ? "below-min-chars" : "not-scheduled";
    coverage.unreviewed.push({ sectionId: section.sectionId, title: section.title, chars, reason });
  }
  return coverage;
}
