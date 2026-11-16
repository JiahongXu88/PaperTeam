/**
 * Reviewer 业务角色（PRD §7.4）。
 *
 * 一个 Agent，三类 review skill（fact / academic / style），可并行 fan-out：
 *   - fact：正文 claim ↔ Evidence 核验（SUPPORTED / PARTIALLY_SUPPORTED /
 *     UNSUPPORTED / CONTRADICTED）
 *   - academic：学术质量评分（各维度 0-100）
 *   - style：AI 文风风险（0-100）
 *
 * 每个 mode 使用独立 contextScope（review/fact、review/academic、review/style），
 * 会话互不污染；输出为统一结构的 ReviewIssue，经确定性校验后落盘 reviews/。
 */

import { isPolicyDimensionId, renderDigestPolicyLines, renderUnitPolicyLines, renderWholePaperPolicy, type ReviewPolicySnapshot } from "../review/publicationPolicy.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AgentRunFailedError } from "../errors.js";
import type { ProjectStore } from "../project/ProjectStore.js";
import type { ManuscriptLanguage } from "../project/language.js";
import type { AgentRuntime } from "../runtime/types.js";
import type { EvidenceRecord } from "../evidence/EvidenceStore.js";
import { normalizeFindingVerification, type FindingVerification } from "../review/severityRubric.js";
import {
  REVIEW_CONTEXT_SNAPSHOT_SCHEMA,
  renderDependencyBlock,
  sha256Hex,
  type AttachedDependency,
  type DependencyGap,
  type SourceVerification,
} from "../review/reviewContextSnapshot.js";
import { BUDGET_RESERVED_REASON } from "../review/reviewCallBudget.js";
import {
  extractJsonObject,
  type JsonRepairKind,
  readRequiredEnum,
  StructuredOutputError,
  describeStructuredError,
} from "./outputParsing.js";
import {
  UNIT_CLAIM_CONTRACT,
  UNIT_CLAIM_MAX,
  UNIT_CLAIM_REPAIR_MAX,
  parseCrossUnitRecheckOutput,
  parseUnitClaims,
  renderCrossUnitRecheckPrompt,
  type CrossUnitRecheckItem,
  type CrossUnitRecheckResult,
  type UnitClaimExtraction,
  type UnitClaimStage,
} from "../review/claimAudit.js";
import { parseFindingRecheckOutput, renderFindingRecheckPrompt, type FindingRecheckItem, type FindingRecheckResult } from "../review/findingVerification.js";
import {
  buildStyleRewriteCheckPrompt,
  buildBatchStyleAuditPrompt,
  buildUnitStyleAuditPrompt,
  parseBatchStyleAuditOutput,
  type BatchUnitParseOutcome,
  parseStyleRewriteCheckOutput,
  parseUnitStyleAuditOutput,
  type ParsedUnitStyleAudit,
  type StyleCandidate,
  type StyleRewriteCheckItem,
  type StyleSemanticResult,
} from "../review/academicStyleAudit.js";
import {
  buildParagraphCaveatCheckPrompt,
  buildParagraphCaveatProposalPrompt,
  parseParagraphCaveatCheckOutput,
  parseParagraphCaveatProposalOutput,
  type ParagraphCaveatCheckItem,
  type ParagraphCaveatProposalInput,
  type ParagraphCaveatSemanticResult,
  type ParsedParagraphCaveatProposal,
} from "../review/paragraphCaveat.js";

export type ReviewMode = "fact" | "academic" | "style";

export const REVIEW_MODES: readonly ReviewMode[] = ["fact", "academic", "style"];

/** M14.9.5.1：单元审稿的显式上下文（隔离策略；见 review/reviewContextSnapshot.ts） */
export interface UnitReviewContext {
  policy: "isolated_no_dependencies" | "isolated_snapshot";
  /** 物理会话标签：调用方按尝试生成、全局唯一；不参与 prompt / 哈希 */
  sessionLabel: string;
  /** 附上的跨单元依赖原文（isolated_no_dependencies 恒为空） */
  dependencies: ReadonlyArray<AttachedDependency & { text: string }>;
  gaps: readonly DependencyGap[];
  sourceVerification: SourceVerification;
  dependencyFingerprint: string;
}

export interface UnitReviewResult {
  issues: ReviewIssue[];
  academicScore: number | null;
  riskScore: number | null;
  summary: string;
  taskId: string;
  /** M14.9.5.1 trace：实际送模型的 prompt 哈希、物理会话、模型与 usage（runtime 未提供则缺省） */
  promptSha256?: string;
  sessionKey?: string;
  model?: string;
  usage?: Record<string, unknown>;
  /** M15.1：extended 论断账本契约下该单元自报的 claims（结构解析结果；未请求 = 缺省） */
  claimExtraction?: UnitClaimExtraction;
  /**
   * M16 工程收口 A：输出契约观测（确定性；缺省 = 无修复、无漂移）。jsonRepairs = 顶层对象经只加转义修复后解析
   * （内容逐字保留）；languageDrift = 英文稿件下仍以中文书写的自由文本字段（只记录、不触发修复调用、不删 finding）
   */
  outputContract?: { jsonRepairs?: JsonRepairKind[]; languageDrift?: Array<"summary" | "issues" | "claims"> };
}

export type IssueSeverity = "critical" | "major" | "minor";
export type IssueCategory = "fact" | "academic" | "style" | "citation" | "evidence_gap" | "build";
export type FactVerdict = "SUPPORTED" | "PARTIALLY_SUPPORTED" | "UNSUPPORTED" | "CONTRADICTED";
/**
 * 该 finding 的修复对 Evidence 的要求（M6.7 §13 结构化输出）：
 * - required：修复必须基于现有 verified Evidence（否则只能弱化 / 删除，不允许编造）
 * - optional：有证据更好，无证据也可基于稿件内部逻辑修正
 * - none：与外部证据无关（表达 / 结构 / 编译类）
 * 模型可省略：确定性兜底按 category 推断（fact / evidence_gap → required）。
 */
export type EvidenceRequirement = "required" | "optional" | "none";

export interface ReviewIssue {
  category: IssueCategory;
  severity: IssueSeverity;
  section: string;
  description: string;
  evidenceRef?: string;
  suggestedAction?: string;
  blocking: boolean;
  /** 为什么是问题（M5.4：style / academic finding 的依据；可执行性要素之一） */
  reason?: string;
  /** 修复的 Evidence 依赖声明（M6.7 §13；缺省由 category 推断） */
  evidenceRequirement?: EvidenceRequirement;
  /**
   * M11.2.3（D-2 根因口径）：该 finding 归因到的 claimId（c-…）——fact 路按
   * Reviewer 契约为每条 UNSUPPORTED claim 配套产出 issue，同一根因不得在
   * claim 级（规则 4）与 issue 级（规则 5/6）重复计入。确定性回填（review.run
   * 的 tagIssueRootCauses），不是模型自报。
   */
  rootCauseKey?: string;
  /**
   * M11.3（Phase D）：该 finding 被确定性检测反证——build 类结构指控（截断 /
   * cite 未闭合）在真实稿件文件中不存在（review digest 视图伪影）。不计入
   * blocking / critical 口径、不派发 Writer 修复（修一个不存在的问题只会
   * 引入回归）。确定性回填（review.run 的 disconfirmBuildFindings）。
   */
  deterministicDisconfirmed?: boolean;
  /** M14.6：确定性反证理由（事实 finding 反证时写入；透明展示） */
  disconfirmReason?: string;
  /**
   * M11.4 Reliability Closure（creator-side lineage）：fact 模式下该 issue
   * 来源 claim 在同轮 claims 数组中的下标（模型创建两者时自行声明）。机器
   * 做存在性 + 弱佐证校验（resolveClaimIndexLinks）后转为 rootCauseKey——
   * 元描述型 finding（「仍声称均优于…无证据支撑」）与 claim 原文词面重叠
   * 结构性不足，文本匹配不可达（8c 实证）。非 fact 模式 / 非法下标被丢弃。
   */
  claimIndex?: number;
  /**
   * M14.1a P0-2：跨章 Finding 的双（多）位置。`section` 仍是主位置；
   * relatedSections 记录冲突对端的章节 / 文件（如「第三章符号与第五章不一致」
   * → section=第三章，relatedSections=[第五章]）。跨章冲突一律视为待核验
   * finding（blocking=false），系统不得自动将任一版本覆盖为权威事实。
   */
  relatedSections?: string[];
  /** M16 后续：finding 来源通道（缺省 = 单元 / digest 审稿）；whole_paper_synthesis = 实验性整稿综合审查（恒 L2 待核验） */
  origin?: "whole_paper_synthesis";
  /** 发表目标审稿政策维度（review/publicationPolicy registry id；只是归类，不改变 severity / blocking 语义） */
  policyDimension?: string;
  /**
   * M14.1b P1：Reviewer 从被审原文逐字摘出的定位片段（≥12 字）。revision.plan 用它
   * 在被审修订快照中做唯一定位并投影为 targetQuote；不唯一 / 不存在 = 不投影。
   */
  quote?: string;
  /** M14.1b P1：单元审查模式下的来源文件（review.run 附加，模型不产出） */
  file?: string;
  /** M14.1b P1：单元审查模式下的章节 span id（review.run 附加，模型不产出） */
  logicalSection?: string;
  /**
   * M14.9.5：该问题能否只凭本文确认（review/severityRubric 口径）。目前只有已发表论文只读口径的 prompt
   * 要求模型给出；缺省 = 未声明。生产 Gate 计数不读本字段。
   */
  verification?: FindingVerification;
  /**
   * M14.9.5.4：确定性实验论断复算矛盾（experiments/claimChecks；review.run 生成，模型不产出）——数据出处、
   * 稿件值与复算值随 finding 可追溯（账本 reviews/claim-checks-r{round}.json）。
   */
  claimCheck?: { id: string; verdict: "CONTRADICTED"; manuscriptValue: number; derivedValue: number | null; ledgerHash: string; dataSha256: string | null };
  /**
   * M17.2：实验事实快照确定性核查（review/experimentFactAudit；review.run 生成，模型不产出）——快照版本、对比 id 与
   * 操作数来源定位随 finding 可追溯（账本 reviews/experiment-fact-audit-r{round}.json）。
   */
  experimentFact?: { findingId: string; code: string; snapshotId: string; snapshotContentHash: string; comparisonIds: string[]; operandLocators: string[]; claimedValue?: number; claimedKind?: "pp" | "percent" };
  /**
   * M17.1：风格类 finding 的机器侧严重度政策（ReviewAggregator 写入，模型不产出）。style 是建议性 / 可修复问题：
   * 模型给出的 critical / major / blocking 原样保留在 modelSeverity / modelBlocking，计数口径钳为 minor、非 blocking——
   * 不靠提示词，也不让风格建议变成科学正确性硬 FAIL。
   */
  modelSeverity?: IssueSeverity;
  modelBlocking?: boolean;
  severityPolicy?: "style_advisory/v1";
}

/**
 * PaperTeam 不做 AI detector：Reviewer 输出中任何「AI 概率 / 人类概率 / 检测器
 * 分数」字段一律丢弃，不解析、不落盘、不展示（riskScore 是模板化 / 机械化表达
 * 风险的工程口径，不是生成来源判断）。
 */
export const FORBIDDEN_DETECTOR_FIELDS: readonly string[] = [
  "aiProbability",
  "ai_probability",
  "aiGeneratedProbability",
  "humanProbability",
  "human_probability",
  "detectorScore",
  "detector_score",
  "aiScore",
  "aiLikelihood",
];

export interface FactClaimCheck {
  section: string;
  claim: string;
  verdict: FactVerdict;
  evidenceId?: string;
  note?: string;
  /** M15.1 extended 契约（可选）：原文逐字片段与核对记录（缺省 = 旧契约，claim 可能是复述） */
  quote?: string;
  claimType?: string;
  linkedRefs?: string[];
  counterpartQuote?: string;
  claimValue?: string;
  counterpartValue?: string;
}

export interface ModeReviewResult {
  mode: ReviewMode;
  taskId: string;
  /** fact 模式：逐 claim 核验 */
  claims?: FactClaimCheck[];
  /** academic 模式：维度评分 */
  scores?: Record<string, number>;
  overallScore?: number;
  /** style 模式：AI 文风风险 0-100 */
  riskScore?: number;
  issues: ReviewIssue[];
  summary: string;
  /**
   * 结构化输出修复诊断（M9.7.4）：attempts = 首次输出未通过校验后执行的
   * error-feedback repair 调用次数（0 次不写字段）；errors = 被修复掉的
   * 校验错误（人读描述）。随 saveReport 落盘 reviews/review-r*-*.json。
   */
  repair?: { attempts: number; errors: string[] };
}

export interface ReviewerServiceOptions {
  runtime: AgentRuntime;
  agentId: string;
  projects: ProjectStore;
  /** 逐 run 执行超时覆盖（毫秒；长论文阶段口径，见 config.pi.longRunTimeoutMs）；缺省沿用 Runtime 默认 */
  runTimeoutMs?: number;
  log?: (message: string) => void;
}

const SEVERITIES: readonly IssueSeverity[] = ["critical", "major", "minor"];
const CATEGORIES: readonly IssueCategory[] = [
  "fact",
  "academic",
  "style",
  "citation",
  "evidence_gap",
  "build",
];
const VERDICTS: readonly FactVerdict[] = [
  "SUPPORTED",
  "PARTIALLY_SUPPORTED",
  "UNSUPPORTED",
  "CONTRADICTED",
];

/**
 * 结构化输出修复上限（M9.7.4）：original attempt + 最多 2 次错误反馈修复。
 * 有界：绝不无限重试；全部失败仍如实抛错。
 */
export const REVIEW_REPAIR_MAX_ATTEMPTS = 2;

export class ReviewerService {
  private readonly runtime: AgentRuntime;
  private readonly agentId: string;
  private readonly projects: ProjectStore;
  private readonly log: (message: string) => void;
  private readonly timeoutOverride: { timeoutMs: number } | Record<string, never>;

  constructor(options: ReviewerServiceOptions) {
    this.runtime = options.runtime;
    this.agentId = options.agentId;
    this.projects = options.projects;
    this.log = options.log ?? (() => {});
    this.timeoutOverride = options.runTimeoutMs !== undefined ? { timeoutMs: options.runTimeoutMs } : {};
  }

  /** 并行 fan-out 三类 review skill（Promise.all；各 mode 独立会话） */
  async reviewAll(params: {
    projectId: string;
    manuscriptDigest: string;
    evidence: EvidenceRecord[];
    targetProfile?: string;
    /** 稿件语言（M9.7.4；en 时不注入 zh-only style skill + prompt 语言化） */
    language?: ManuscriptLanguage;
    citationDigest?: string;
    /** M11.2：Survey Review Profile（academic 模式换综述 rubric；fact/style 不变） */
    reviewProfile?: "survey";
    /** M11.2：综述确定性 metrics digest（写作 invariants + metrics 的渲染行） */
    surveyDigest?: string;
    /**
     * M12 A9：目标带数值期望块（target/promptBlocks.renderTargetExpectationsBlock
     * 产物；仅 academic 模式注入）。undefined → 各模式 prompt 与旧版逐字节一致。
     */
    targetExpectations?: string;
    /** Workflow stage cancellation scope shared by every mode in this review round. */
    signal?: AbortSignal;
    /**
     * M13.6：实验数据使用口径（renderExperimentPolicyLines 产物，范围级授权
     * 视图、无具体数值）。三路模式共享——审稿对「实验数据可用性」的判断与
     * Writer / Feasibility 同一口径（无授权范围的数值表述 = 实验支撑缺口）。
     */
    experimentPolicyLines?: string[];
    /**
     * M13.7.10：跨章节学术重复只读观察（academicRedundancyClassifier 的有界 digest）。
     * 仅注入 style 模式，作为辅助信号——不是缺陷判定，不进 Gate，不触发自动删改。
     */
    redundancyDigest?: string;
    /**
     * M13 Final Closure（A4）：多 key 引用归因只读观察（multiKeyAttribution 的有界 digest）。
     * 仅注入 fact 模式——提示逐句核对「一篇文献的机制 / 数值是否被归给了整组」；不是缺陷判定。
     */
    attributionDigest?: string;
    /** M14.9.1：元数据中立条款（实验开关） */
    neutralityPolicy?: boolean;
    /**
     * M14.9.3：第三方已发表论文只读评估口径（review/reviewPurpose 渲染）。提供时替代 Experiment Policy；
     * 缺省 undefined → prompt 逐字节不变。
     */
    publishedAssessmentLines?: string[];
    /** M14.9.5.4：预先登记的实验论断复算结果块（experiments/claimChecks 渲染；undefined → prompt 逐字节不变） */
    claimCheckLines?: string[];
    /** M15.1：digest fact 路追加论断账本扩展字段（quote / claimType / linkedRefs / 对照）；缺省 → prompt 逐字节不变 */
    claimAuditContract?: boolean;
    /** 发表目标审稿政策快照（run 冻结；null / 缺省或未设置目标 → academic prompt 逐字节不变） */
    reviewPolicy?: ReviewPolicySnapshot | null;
  }): Promise<ModeReviewResult[]> {
    const roundController = new AbortController();
    const abortRound = () => roundController.abort();
    if (params.signal?.aborted) {
      roundController.abort();
    } else {
      params.signal?.addEventListener("abort", abortRound, { once: true });
    }

    const reviews = REVIEW_MODES.map(async (mode) => {
      try {
        return await this.reviewMode({ ...params, signal: roundController.signal, mode });
      } catch (error) {
        // A failed mode must stop its siblings. allSettled below waits for their
        // runtime cancellation and bookkeeping cleanup before the stage retries.
        roundController.abort();
        throw error;
      }
    });
    const settled = await Promise.allSettled(reviews);
    params.signal?.removeEventListener("abort", abortRound);
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (rejected !== undefined) {
      throw rejected.reason;
    }
    const results = settled.map((item) => (item as PromiseFulfilledResult<ModeReviewResult>).value);
    this.log(
      `[reviewer] projectId=${params.projectId} 三路 review 完成：issues=${results.reduce(
        (sum, result) => sum + result.issues.length,
        0,
      )}`,
    );
    return results;
  }

  /**
   * 单个 review mode（独立 contextScope，会话隔离）。
   *
   * M9.7.4 Structured Output Repair：输出已产生但未通过结构化校验
   * （缺 riskScore / scores、JSON 无法解析等）时，不做原样重跑——把具体
   * 校验错误 + 上一轮输出回馈给模型做**有界修复**（≤ REVIEW_REPAIR_MAX_ATTEMPTS
   * 次），修复成功则保留审稿内容并记录 repair 诊断；全部失败才抛错（由
   * Stage 层 transient retry 兜底）。任务本身失败（status != completed，
   * 模型 / 网络问题）不进入 repair——那是 Runtime 层 transient。
   * 纪律：缺失的语义字段（riskScore / scores / verdict）只能由模型补齐，
   * 代码绝不填默认值（Quality Gate 可信度红线）。
   */
  async reviewMode(params: {
    projectId: string;
    mode: ReviewMode;
    manuscriptDigest: string;
    evidence: EvidenceRecord[];
    targetProfile?: string;
    /** 稿件语言（M9.7.4；en 时不注入 zh-only style skill + prompt 语言化） */
    language?: ManuscriptLanguage;
    citationDigest?: string;
    /** M11.2：Survey Review Profile（缺省 = 普通论文 rubric，行为与旧版一致） */
    reviewProfile?: "survey";
    /** M11.2：综述确定性 metrics digest */
    surveyDigest?: string;
    /** M12 A9：目标带数值期望块（仅 academic 模式注入；undefined → prompt 不变） */
    targetExpectations?: string;
    /** Shared review-round cancellation scope, inherited from the workflow stage. */
    signal?: AbortSignal;
    /** M13.6：实验数据使用口径（范围级授权视图；undefined → prompt 不变） */
    experimentPolicyLines?: string[];
    /** M13.7.10：跨章节重复只读 digest（仅 style 模式注入；undefined → prompt 不变） */
    redundancyDigest?: string;
    /** M13 Final Closure（A4）：多 key 引用归因只读 digest（仅 fact 模式注入；undefined → prompt 不变） */
    attributionDigest?: string;
    /** M14.9.1：元数据中立条款（实验开关） */
    neutralityPolicy?: boolean;
    /** M14.9.3：第三方已发表论文只读评估口径（undefined → prompt 不变） */
    publishedAssessmentLines?: string[];
    /** M14.9.5.4：实验论断复算结果块（undefined → prompt 不变） */
    claimCheckLines?: string[];
    /** M15.1：digest fact 路追加论断账本扩展字段（quote / claimType / linkedRefs / 对照）；缺省 → prompt 逐字节不变 */
    claimAuditContract?: boolean;
    /** 发表目标审稿政策快照（见 reviewAll） */
    reviewPolicy?: ReviewPolicySnapshot | null;
  }): Promise<ModeReviewResult> {
    const contextScope = `review/${params.mode}`;
    let lastOutput = "";
    const validationErrors: string[] = [];
    let lastError: AgentRunFailedError | undefined;

    for (let attempt = 0; attempt <= REVIEW_REPAIR_MAX_ATTEMPTS; attempt += 1) {
      if (params.signal?.aborted) {
        throw new AgentRunFailedError(`Review（${params.mode}）已取消`);
      }
      const task = await this.runtime.runAgent({
        agentId: this.agentId,
        ...this.timeoutOverride,
        task:
          attempt === 0
            ? buildReviewPrompt(params)
            : buildReviewRepairPrompt(params.mode, lastOutput, validationErrors),
        projectId: params.projectId,
        contextScope,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.language !== undefined ? { language: params.language } : {}),
        metadata: {
          role: "reviewer",
          skill: params.mode,
          ...(attempt > 0 ? { structuredRepairAttempt: attempt } : {}),
        },
      });
      if (task.status !== "completed") {
        // 模型 / 网络层失败不是结构化违约：直接抛出，交给 Stage transient retry
        throw new AgentRunFailedError(
          task.error ?? `Review（${params.mode}）任务以 ${task.status} 状态结束`,
        );
      }
      lastOutput = task.output ?? "";
      try {
        const parsed = extractJsonObject(lastOutput, `Review（${params.mode}）结果`);
        const result = parseModeReview(params.mode, parsed);
        if (attempt > 0) {
          result.repair = { attempts: attempt, errors: [...validationErrors] };
          this.log(
            `[reviewer] projectId=${params.projectId} mode=${params.mode} 结构化修复成功（第 ${attempt} 次修复）：${validationErrors.length} 项校验错误已补齐`,
          );
        }
        this.log(
          `[reviewer] projectId=${params.projectId} mode=${params.mode} issues=${result.issues.length}`,
        );
        return result;
      } catch (error) {
        if (!(error instanceof AgentRunFailedError)) {
          throw error;
        }
        lastError = error;
        validationErrors.push(describeStructuredError(error));
        this.log(
          `[reviewer] projectId=${params.projectId} mode=${params.mode} 第 ${attempt + 1} 次输出未通过结构化校验：${error.message}`,
        );
      }
    }
    // 有界耗尽：如实失败（禁止伪造默认字段值）
    throw new AgentRunFailedError(
      `Review（${params.mode}）结构化输出在 ${REVIEW_REPAIR_MAX_ATTEMPTS + 1} 次尝试（含 ${REVIEW_REPAIR_MAX_ATTEMPTS} 次错误反馈修复）后仍未通过校验：` +
        `${lastError !== undefined ? lastError.message : "未知校验错误"}（修复历史：${validationErrors.join("；")}）`,
    );
  }

  /**
   * M14.1a P0-2：单个 Review Unit 的有界全文审查（长文档模式）。
   *
   * 输入是一个编辑单元的**完整**文本（不截断——单元尺寸由 coverageLedger 的
   * partition 有界保证），外加章节标题、单元序号与全文档章节索引（只读导航，
   * 不含其他章节正文）。输出契约与三路 review 同一 ReviewIssue 形态，另附该
   * 单元的 academicScore / riskScore（0-100，供确定性加权聚合为全文档分数；
   * 代码不填默认值）。跨章问题在本单元视角只报单侧位置，跨章冲突由
   * reviewCrossChapter 专门产出（双位置）。
   */
  async reviewUnit(params: {
    projectId: string;
    unit: { unitId: string; file: string; heading: string; unitIndex: number; unitCount: number; text: string };
    paperTitle?: string;
    chapterIndex: string[];
    evidenceDigest?: string[];
    citationDigest?: string;
    /** M13.6/M14.5：实验数据使用口径 + 学位论文已确认事实表（undefined → prompt 不变） */
    experimentPolicyLines?: string[];
    language?: ManuscriptLanguage;
    signal?: AbortSignal;
    /** M14.9.1：元数据中立条款（实验开关） */
    neutralityPolicy?: boolean;
    /** M14.9.3：第三方已发表论文只读评估口径（undefined → prompt 不变） */
    publishedAssessmentLines?: string[];
    /** M14.9.5.4：论断原文落在本单元的实验论断复算结果块（undefined → prompt 与请求指纹逐字节不变） */
    claimCheckLines?: string[];
    /**
     * M15.1：单元审稿追加论断账本契约（unit-claims/v1）；缺省 → prompt 与请求指纹逐字节不变。
     * M15.2：stage = "separate"（缺省）时单元审稿 prompt 与无契约口径逐字节一致，论断账本由紧随其后的独立 sealed 调用抽取
     * （G5：契约内联时同输入重复采样下真实 major 根因被稳定漏掉 / 降级）；"inline" = M15.1 口径（A/B 对照用）。
     */
    claimAudit?: { contract: typeof UNIT_CLAIM_CONTRACT; stage?: UnitClaimStage };
    /**
     * M14.9.5.1 单元上下文策略（review.unitContextPolicy）。undefined = shared_session：同项目全部单元共用
     * review/academic/unit 会话，prompt 与会话派生与 2df31cf 逐字节一致。给出时：每次尝试一个全新物理会话
     * （sessionLabel 由调用方生成且每次尝试唯一）+ sealed 工具（不可读工作区稿件，prompt 即完整上下文）；
     * isolated_snapshot 另把确定性解析出的跨单元依赖（表 / 图 / 公式原文）与未能附上的缺口写进 prompt。
     */
    unitContext?: UnitReviewContext;
    /**
     * M16 工程收口 B：论断修复调用的准入（缺省恒放行）。返回 false = 为必需阶段预留调用额度：不发修复，
     * 账本如实保持 ABSENT / INVALID 并记 repairSkippedReason。不进入 prompt / 请求指纹。
     */
    admitClaimRepair?: () => boolean;
    /** 发表目标审稿政策快照（run 冻结；active=false / 缺省 → prompt 与请求指纹逐字节不变） */
    reviewPolicy?: ReviewPolicySnapshot | null;
  }): Promise<UnitReviewResult> {
    const prompt = buildUnitReviewPrompt(params);
    const sessionKey = params.unitContext !== undefined ? this.unitSessionKey(params.projectId, params.unitContext.sessionLabel) : undefined;
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      ...(sessionKey !== undefined ? { sessionKey, toolPolicy: "sealed" as const } : {}),
      contextScope: "review/academic/unit",
      ...(params.language !== undefined ? { language: params.language } : {}),
      metadata: { role: "reviewer", skill: "unit", unit: params.unit.unitId },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `Review unit（${params.unit.unitId}）任务以 ${task.status} 状态结束`);
    }
    let jsonRepairs: JsonRepairKind[] | undefined;
    const parsed = extractJsonObject(task.output ?? "", `Review unit（${params.unit.unitId}）结果`, {
      expectAnyKey: UNIT_REVIEW_KEYS,
      onRepair: (kinds) => { jsonRepairs = kinds; },
    });
    const issues = parseIssues(parsed, `Review unit（${params.unit.unitId}）`);
    const score = (field: string): number | null => {
      const value = parsed[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
      return Math.round(value);
    };
    const metaSessionKey = task.metadata?.["sessionKey"];
    const metaModel = task.metadata?.["model"];
    // M15.1：论断账本（extended 契约）。claims 缺失 / 非数组只做 ≤ UNIT_CLAIM_REPAIR_MAX 次有界结构化修复（同一会话、
    // 只补 claims，不重做审稿）；修复失败如实记 ABSENT / INVALID——不阻断单元，也不伪造空账本为「已抽取」。
    // M15.2 separate：审稿调用不含契约（与无契约口径逐字节一致）；账本由独立 sealed 会话抽取（prompt = 单元原文 + 契约 + 只读 issues 列表）
    let claimExtraction: UnitClaimExtraction | undefined;
    if (params.claimAudit !== undefined) {
      const separate = params.claimAudit.stage === "separate";
      const claimSessionKey = separate
        ? `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/unit-claims/${sha256Hex(params.unit.unitId).slice(0, 10)}-${randomUUID().slice(0, 8)}`
        : sessionKey;
      let stageTask: { taskId: string; promptSha256: string; usage?: Record<string, unknown>; status: string } | undefined;
      let extraction: Omit<UnitClaimExtraction, "repairAttempts">;
      if (separate) {
        const claimPrompt = buildUnitClaimExtractionPrompt(params, issues);
        const claimTask = await this.runtime.runAgent({
          agentId: this.agentId,
          ...this.timeoutOverride,
          signal: params.signal,
          task: claimPrompt,
          projectId: params.projectId,
          sessionKey: claimSessionKey!,
          toolPolicy: "sealed",
          contextScope: "review/academic/unit-claims",
          ...(params.language !== undefined ? { language: params.language } : {}),
          metadata: { role: "reviewer", skill: "unit-claims", unit: params.unit.unitId },
        }).catch((error: unknown) => ({ status: "failed" as const, taskId: "(claims-stage-error)", output: "", error: error instanceof Error ? error.message : String(error) }));
        stageTask = { taskId: claimTask.taskId, promptSha256: sha256Hex(claimPrompt), status: claimTask.status, ...("usage" in claimTask && claimTask.usage !== undefined ? { usage: claimTask.usage as unknown as Record<string, unknown> } : {}) };
        if (claimTask.status !== "completed") {
          extraction = { status: "ABSENT", contract: UNIT_CLAIM_CONTRACT, claims: [], errors: [`论断抽取调用失败：${String(("error" in claimTask ? claimTask.error : undefined) ?? claimTask.status).slice(0, 160)}`] };
        } else {
          try {
            extraction = parseUnitClaims(extractJsonObject(claimTask.output ?? "", `Review unit（${params.unit.unitId}）论断抽取`, { expectAnyKey: ["claims"] }));
          } catch (error) {
            extraction = { status: "INVALID", contract: UNIT_CLAIM_CONTRACT, claims: [], errors: [`论断抽取输出无法解析：${error instanceof Error ? error.message.slice(0, 120) : String(error)}`] };
          }
        }
      } else {
        extraction = parseUnitClaims(parsed);
      }
      let repairAttempts = 0;
      let repairSkippedReason: typeof BUDGET_RESERVED_REASON | undefined;
      while ((extraction.status === "ABSENT" || extraction.status === "INVALID") && repairAttempts < UNIT_CLAIM_REPAIR_MAX && params.signal?.aborted !== true && !(separate && stageTask?.status !== "completed")) {
        if (params.admitClaimRepair !== undefined && !params.admitClaimRepair()) {
          repairSkippedReason = BUDGET_RESERVED_REASON;
          break;
        }
        repairAttempts += 1;
        const repair = await this.runtime.runAgent({
          agentId: this.agentId,
          ...this.timeoutOverride,
          signal: params.signal,
          task: buildUnitClaimRepairPrompt(params.unit.heading, extraction.errors),
          projectId: params.projectId,
          ...(claimSessionKey !== undefined ? { sessionKey: claimSessionKey, toolPolicy: "sealed" as const } : {}),
          contextScope: separate ? "review/academic/unit-claims" : "review/academic/unit",
          ...(params.language !== undefined ? { language: params.language } : {}),
          metadata: { role: "reviewer", skill: separate ? "unit-claims" : "unit", unit: params.unit.unitId, structuredRepairAttempt: repairAttempts, repairField: "claims" },
        }).catch(() => null);
        if (repair === null || repair.status !== "completed") break;
        try {
          const retried = parseUnitClaims(extractJsonObject(repair.output ?? "", `Review unit（${params.unit.unitId}）claims 修复`, { expectAnyKey: ["claims"] }));
          extraction = retried.status === "EXTRACTED" ? retried : { ...retried, errors: [...extraction.errors, ...retried.errors] };
        } catch (error) {
          extraction = { ...extraction, errors: [...extraction.errors, `修复输出无法解析：${error instanceof Error ? error.message.slice(0, 120) : String(error)}`] };
        }
      }
      claimExtraction = { ...extraction, repairAttempts, ...(repairSkippedReason !== undefined ? { repairSkippedReason } : {}), ...(separate ? { stage: "separate" as const, ...(stageTask !== undefined ? { stageTask } : {}) } : {}) };
    }
    const languageDrift = params.language === "en" ? detectUnitLanguageDrift(parsed, issues, claimExtraction) : [];
    const outputContract = jsonRepairs !== undefined || languageDrift.length > 0
      ? { ...(jsonRepairs !== undefined ? { jsonRepairs } : {}), ...(languageDrift.length > 0 ? { languageDrift } : {}) }
      : undefined;
    return {
      issues,
      academicScore: score("academicScore"),
      riskScore: score("riskScore"),
      summary: typeof parsed["summary"] === "string" ? parsed["summary"].slice(0, 400) : "",
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaSessionKey === "string" ? { sessionKey: metaSessionKey } : sessionKey !== undefined ? { sessionKey } : {}),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
      ...(claimExtraction !== undefined ? { claimExtraction } : {}),
      ...(outputContract !== undefined ? { outputContract } : {}),
    };
  }

  /**
   * M15.1：有界跨单元论断复核（一次调用一批；全新 sealed 会话，prompt 即全部材料）。候选片段由确定性查找给出，
   * 返回的 counterpartQuote 由调用方逐字核对是否落在片段中；本方法不判定状态。
   */
  async recheckClaimsCrossUnit(params: {
    projectId: string;
    items: readonly CrossUnitRecheckItem[];
    sessionLabel: string;
    language?: ManuscriptLanguage;
    signal?: AbortSignal;
  }): Promise<{ results: CrossUnitRecheckResult[]; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = renderCrossUnitRecheckPrompt(params.items);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/claim-recheck/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/academic/claim-recheck",
      ...(params.language !== undefined ? { language: params.language } : {}),
      metadata: { role: "reviewer", skill: "claim-recheck", items: params.items.length },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `跨单元论断复核任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "跨单元论断复核结果");
    const metaModel = task.metadata?.["model"];
    return {
      results: parseCrossUnitRecheckOutput(parsed, new Set(params.items.map((item) => item.claimId))),
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M15.2：有界 finding 定向复核（一次调用一批；全新 sealed 会话，prompt 即全部材料）。候选片段由确定性查找给出，
   * 返回的 evidenceQuote 由调用方逐字核对是否落在片段中；本方法不判定结论、不改 finding。
   */
  async recheckFindingsCrossUnit(params: {
    projectId: string;
    items: readonly FindingRecheckItem[];
    sessionLabel: string;
    language?: ManuscriptLanguage;
    signal?: AbortSignal;
  }): Promise<{ results: FindingRecheckResult[]; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = renderFindingRecheckPrompt(params.items);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/finding-recheck/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/academic/finding-recheck",
      ...(params.language !== undefined ? { language: params.language } : {}),
      metadata: { role: "reviewer", skill: "finding-recheck", items: params.items.length },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `finding 定向复核任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "finding 定向复核结果");
    const metaModel = task.metadata?.["model"];
    return {
      results: parseFindingRecheckOutput(parsed, new Set(params.items.map((item) => item.findingId))),
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M17.1：单个 Review Unit 的学术写作风格 / 过度防御性表达审查（默认必检；全新 sealed 会话，prompt 即单元全文）。
   * 走 review/style 路由（academic-style-zh），与学术单元审稿相互独立——不改变 review/academic/unit 的 prompt 与请求指纹。
   * styleFindings 缺失 / 非数组即结构违约（抛出，由调用方有界重试后记 FAILED），绝不把非法输出当作「已审无问题」。
   */
  async auditUnitStyle(params: {
    projectId: string;
    unit: { unitId: string; file: string; heading: string; unitIndex: number; unitCount: number; text: string };
    paperTitle?: string;
    candidates: readonly StyleCandidate[];
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ parsed: ParsedUnitStyleAudit; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = buildUnitStyleAuditPrompt(params);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/style/unit/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/style/unit",
      language: "zh",
      metadata: { role: "reviewer", skill: "style-unit", unit: params.unit.unitId },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `风格审查（${params.unit.unitId}）任务以 ${task.status} 状态结束`);
    }
    const parsed = parseUnitStyleAuditOutput(
      extractJsonObject(task.output ?? "", `风格审查（${params.unit.unitId}）结果`, { expectAnyKey: ["styleFindings"] }),
      params.unit.text,
      `风格审查（${params.unit.unitId}）`,
    );
    const metaModel = task.metadata?.["model"];
    return {
      parsed,
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M17.1B：短单元批量风格审查（一次 sealed 调用审多个单元；规则与单单元 prompt 同源）。
   * 返回每个标签的独立解析结果；调用方对失败 / 缺失的单元回退单单元调用（失败隔离）。
   */
  async auditUnitStylesBatch(params: {
    projectId: string;
    units: ReadonlyArray<{ label: string; unitId: string; file: string; heading: string; unitIndex: number; unitCount: number; text: string; candidates: readonly StyleCandidate[] }>;
    paperTitle?: string;
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ outcomes: Map<string, BatchUnitParseOutcome>; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = buildBatchStyleAuditPrompt({ units: params.units, ...(params.paperTitle !== undefined ? { paperTitle: params.paperTitle } : {}) });
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/style/unit/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/style/unit",
      language: "zh",
      metadata: { role: "reviewer", skill: "style-unit-batch", units: params.units.map((unit) => unit.unitId) },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `批量风格审查任务以 ${task.status} 状态结束`);
    }
    const outcomes = parseBatchStyleAuditOutput(
      extractJsonObject(task.output ?? "", "批量风格审查结果", { expectAnyKey: ["units"] }),
      params.units,
      "批量风格审查",
    );
    const metaModel = task.metadata?.["model"];
    return {
      outcomes,
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M17.1：风格改写的语义复核（一批 ≤ STYLE_REWRITE_CHECK_BATCH 条；全新 sealed 会话）。只可否决：
   * 调用方只把 EQUIVALENT 视为可落盘，CHANGED / UNSURE / 缺失 / 调用失败一律保留原文。
   */
  async checkStyleRewrites(params: {
    projectId: string;
    items: readonly StyleRewriteCheckItem[];
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ verdicts: Map<string, StyleSemanticResult>; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = buildStyleRewriteCheckPrompt(params.items);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/style/rewrite-check/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/style/rewrite-check",
      language: "zh",
      metadata: { role: "reviewer", skill: "style-rewrite-check", items: params.items.length },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `风格改写语义复核任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "风格改写语义复核结果", { expectAnyKey: ["checks"] });
    const metaModel = task.metadata?.["model"];
    return {
      verdicts: parseStyleRewriteCheckOutput(parsed, new Set(params.items.map((item) => item.id))),
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M17.1C：段落级「同一命题的重复限定」合并提案（一批 ≤ PARAGRAPH_CAVEAT_BATCH 段；全新 sealed 会话）。
   * 只是**提案**：返回按标签解析的结果；确定性守卫、独立语义复核与提交边界在 workflow 侧。paragraphs 缺失即结构违约（抛出）。
   */
  async proposeParagraphCaveats(params: {
    projectId: string;
    paragraphs: readonly ParagraphCaveatProposalInput[];
    paperTitle?: string;
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ proposals: Map<string, ParsedParagraphCaveatProposal>; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = buildParagraphCaveatProposalPrompt({ paragraphs: params.paragraphs, ...(params.paperTitle !== undefined ? { paperTitle: params.paperTitle } : {}) });
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/style/paragraph-caveat/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/style/paragraph-caveat",
      language: "zh",
      metadata: { role: "reviewer", skill: "style-paragraph-caveat", paragraphs: params.paragraphs.length },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `段落重复限定提案任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "段落重复限定提案结果", { expectAnyKey: ["paragraphs"] });
    const metaModel = task.metadata?.["model"];
    return {
      proposals: parseParagraphCaveatProposalOutput(parsed, params.paragraphs.map((paragraph) => paragraph.label)),
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M17.1C：段落重复限定合并的独立语义复核（只可否决；全新 sealed 会话，不复用提案会话）。
   * 调用方只把 EQUIVALENT + lostInformation 为空 + FLUENT 视为可落盘。
   */
  async checkParagraphCaveats(params: {
    projectId: string;
    items: readonly ParagraphCaveatCheckItem[];
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ verdicts: Map<string, ParagraphCaveatSemanticResult>; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const prompt = buildParagraphCaveatCheckPrompt(params.items);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/style/paragraph-check/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/style/paragraph-check",
      language: "zh",
      metadata: { role: "reviewer", skill: "style-paragraph-check", items: params.items.length },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `段落重复限定复核任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "段落重复限定复核结果", { expectAnyKey: ["checks"] });
    const metaModel = task.metadata?.["model"];
    return {
      verdicts: parseParagraphCaveatCheckOutput(parsed, new Set(params.items.map((item) => item.id))),
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /**
   * M15.4.3（P1）CandidateProposer Shadow 的单次提案调用（sealed，prompt 即全部材料；一次一 claim）。
   * 只返回原始文本 + trace——解析与确定性核验在 candidateShadow.ts（不在本方法判定任何结论）。
   * 与 claim-recheck / finding-recheck 同一 runtime 通道：复用排队 / 超时 / 取消管理，不新建 Key 存储。
   */
  async proposeClaimCandidate(params: {
    projectId: string;
    prompt: string;
    sessionLabel: string;
    signal?: AbortSignal;
  }): Promise<{ text: string; taskId: string; promptSha256: string; model?: string; usage?: Record<string, unknown> }> {
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: params.prompt,
      projectId: params.projectId,
      sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/candidate-shadow/${params.sessionLabel}`,
      toolPolicy: "sealed",
      contextScope: "review/academic/candidate-shadow",
      metadata: { role: "reviewer", skill: "candidate-shadow", claims: 1 },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `CandidateProposer shadow 任务以 ${task.status} 状态结束`);
    }
    const metaModel = task.metadata?.["model"];
    return {
      text: task.output ?? "",
      taskId: task.taskId,
      promptSha256: sha256Hex(params.prompt),
      ...(typeof metaModel === "string" ? { model: metaModel } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /** M14.9.5.1：隔离策略下单元审查的物理会话 key（与 reviewUnit 派生规则一致；trace 用） */
  unitSessionKey(projectId: string, sessionLabel: string): string {
    return `agent:${this.agentId}:paperteam-${projectId}--review/academic/unit/${sessionLabel}`;
  }

  /**
   * M14.9.5.1：单元审查输入的可复现描述——规范化 prompt 的 sha256、上下文快照哈希（schema + 策略 + prompt +
   * 依赖指纹 + 模型 / Skill）与跨轮缓存用的请求指纹。物理会话标签不参与任何哈希：重试 / 换会话 / 进程恢复后
   * 同一冻结输入得到同一组哈希。
   */
  async describeUnitInput(params: Parameters<ReviewerService["reviewUnit"]>[0]): Promise<{
    promptSha256: string; contextSnapshotHash: string; requestFingerprint: string | null; model: string | null; skills: unknown;
  }> {
    const prompt = buildUnitReviewPrompt(params);
    const context = await this.runtime.describeAgentContext?.({
      contextScope: "review/academic/unit",
      ...(params.language !== undefined ? { language: params.language } : {}),
    }).catch(() => undefined);
    const model = context === undefined || context.model.trim() === "" ? null : context.model;
    const promptSha256 = sha256Hex(prompt);
    const contextSnapshotHash = sha256Hex(JSON.stringify({
      schema: REVIEW_CONTEXT_SNAPSHOT_SCHEMA,
      agentId: this.agentId,
      policy: params.unitContext?.policy ?? "shared_session",
      promptSha256,
      dependencyFingerprint: params.unitContext?.dependencyFingerprint ?? null,
      model,
      skills: context?.skills ?? null,
    }));
    const requestFingerprint = model === null ? null : createHash("sha256").update(JSON.stringify({
      schema: "review-unit-request-v1",
      agentId: this.agentId,
      model,
      skills: context!.skills,
      prompt,
      // M14.9.5.1：隔离会话的审查与共享会话（以及不同上下文策略之间）不可互为缓存（共享会话缺省不出现该键，指纹不变）
      ...(params.unitContext !== undefined ? { contextPolicy: params.unitContext.policy } : {}),
      // M15.2：separate 口径的审稿 prompt 与无契约口径相同，但记录里带独立抽取的账本——不可与无契约记录互为缓存
      ...(params.claimAudit?.stage === "separate" ? { claimStage: `${params.claimAudit.contract}:separate:${UNIT_CLAIM_EXTRACTION_PROMPT_VERSION}` } : {}),
    })).digest("hex");
    return { promptSha256, contextSnapshotHash, requestFingerprint, model, skills: context?.skills ?? null };
  }

  /**
   * M14.8.1-MOT：单元审查的**请求指纹**——完整 prompt（含单元原文、章节索引、证据 / 引用
   * 摘要、实验口径、语言）+ 实际将使用的模型 + 注入 Skill 版本 + agentId 的 sha256。
   * 指纹相同 = 同一审稿请求，既往完成审查可作为合法缓存复用；任一输入变化即失效。
   * Runtime 无法证明模型 / Skill 一致时返回 null（调用方必须禁用复用）。
   */
  async unitRequestFingerprint(params: Parameters<ReviewerService["reviewUnit"]>[0]): Promise<string | null> {
    return (await this.describeUnitInput(params)).requestFingerprint;
  }

  /**
   * M14.1a P0-2：跨章一致性审查（长文档模式，单次有界调用）。
   *
   * 输入是各章的短摘要 digest（不含全文——成本与 60k 预算约束），专门找
   * 符号 / 定义 / 数值 / 贡献表述的跨章冲突。每条冲突 issue 必须携带
   * relatedSections（双位置）；这些是**待核验** finding：调用方强制
   * blocking=false，不触发自动修订，任何一侧都不被系统当作权威版本。
   */
  async reviewCrossChapter(params: {
    projectId: string;
    chapters: ReadonlyArray<{ heading: string; file: string; digest: string }>;
    /** M14.6：实验数据使用口径 + 学位论文已确认事实表（undefined → prompt 不变） */
    experimentPolicyLines?: string[];
    language?: ManuscriptLanguage;
    signal?: AbortSignal;
    /** M14.9.1：元数据中立条款（实验开关） */
    neutralityPolicy?: boolean;
    /** M14.9.3：第三方已发表论文只读评估口径（undefined → prompt 不变） */
    publishedAssessmentLines?: string[];
    /** M14.9.5.1：隔离上下文策略下的全新物理会话 + sealed 工具（undefined → 会话派生与 prompt 不变） */
    isolation?: { sessionLabel: string };
  }): Promise<{ issues: ReviewIssue[]; summary: string; taskId: string; promptSha256?: string; sessionKey?: string; usage?: Record<string, unknown> }> {
    const prompt = buildCrossChapterPrompt(params);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      ...(params.isolation !== undefined
        ? { sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/consistency/${params.isolation.sessionLabel}`, toolPolicy: "sealed" as const }
        : {}),
      contextScope: "review/academic/consistency",
      ...(params.language !== undefined ? { language: params.language } : {}),
      metadata: { role: "reviewer", skill: "consistency" },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `跨章一致性审查任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "跨章一致性审查结果", { expectAnyKey: ["issues", "summary"] });
    const issues = parseIssues(parsed, "跨章一致性审查").map((issue) => ({
      ...issue,
      // 待核验：跨章冲突不阻断、不自动修订（只记录双位置，留给作者裁决）
      blocking: false,
      ...(issue.relatedSections !== undefined && issue.relatedSections.length > 0 ? {} : { relatedSections: [] as string[] }),
    }));
    const metaSessionKey = task.metadata?.["sessionKey"];
    return {
      issues: issues.filter((issue) => (issue.relatedSections ?? []).length > 0),
      summary: typeof parsed["summary"] === "string" ? parsed["summary"].slice(0, 400) : "",
      taskId: task.taskId,
      ...(params.isolation !== undefined
        ? {
            promptSha256: sha256Hex(prompt),
            ...(typeof metaSessionKey === "string" ? { sessionKey: metaSessionKey } : {}),
            ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
          }
        : {}),
    };
  }

  /**
   * M16 后续（实验开关 PAPERTEAM_REVIEW_WHOLE_PAPER，缺省关闭）：整稿综合审查——单次有界调用，补单元审稿结构性看不到的
   * 整稿问题（研究问题 / 贡献与证据断裂 / 最近强基线 / 实验充分性 / 跨章论证闭环）。局部细节（公式、数值、引用、措辞）
   * 留给单元审稿与确定性核验。输入模式如实返回：FULL_TEXT = 被审全文逐字；GLOBAL_DIGEST = 超出字符上限时的各章摘要
   * （只能声称「全局摘要评估」）。所有 finding：origin=whole_paper_synthesis、blocking=false、verification=AUTHOR_CHECK_REQUIRED。
   */
  async reviewWholePaper(params: {
    projectId: string;
    text: string;
    inputMode: "FULL_TEXT" | "GLOBAL_DIGEST";
    language?: ManuscriptLanguage;
    signal?: AbortSignal;
    isolation?: { sessionLabel: string };
    maxIssues?: number;
    reviewPolicy?: ReviewPolicySnapshot | null;
  }): Promise<{ issues: ReviewIssue[]; summary: string; taskId: string; promptSha256: string; sessionKey?: string; usage?: Record<string, unknown> }> {
    const prompt = buildWholePaperPrompt(params);
    const task = await this.runtime.runAgent({
      agentId: this.agentId,
      ...this.timeoutOverride,
      signal: params.signal,
      task: prompt,
      projectId: params.projectId,
      ...(params.isolation !== undefined
        ? { sessionKey: `agent:${this.agentId}:paperteam-${params.projectId}--review/academic/whole-paper/${params.isolation.sessionLabel}`, toolPolicy: "sealed" as const }
        : {}),
      contextScope: "review/academic/whole-paper",
      ...(params.language !== undefined ? { language: params.language } : {}),
      metadata: { role: "reviewer", skill: "whole-paper" },
    });
    if (task.status !== "completed") {
      throw new AgentRunFailedError(task.error ?? `整稿综合审查任务以 ${task.status} 状态结束`);
    }
    const parsed = extractJsonObject(task.output ?? "", "整稿综合审查结果", { expectAnyKey: ["issues", "summary"] });
    const issues = parseIssues(parsed, "整稿综合审查")
      .filter((issue) => issue.category !== "style" && issue.category !== "build")
      .slice(0, params.maxIssues ?? 8)
      .map((issue) => ({ ...issue, origin: "whole_paper_synthesis" as const, blocking: false, verification: "AUTHOR_CHECK_REQUIRED" as const }));
    const metaSessionKey = task.metadata?.["sessionKey"];
    return {
      issues,
      summary: typeof parsed["summary"] === "string" ? parsed["summary"].slice(0, 400) : "",
      taskId: task.taskId,
      promptSha256: sha256Hex(prompt),
      ...(typeof metaSessionKey === "string" ? { sessionKey: metaSessionKey } : {}),
      ...(task.usage !== undefined ? { usage: task.usage as unknown as Record<string, unknown> } : {}),
    };
  }

  /** 落盘单个 mode 的报告（reviews/review-<round>-<mode>.json） */
  async saveReport(projectId: string, round: number, result: ModeReviewResult): Promise<string> {
    const dir = this.projects.reviewsDir(projectId);
    await mkdir(dir, { recursive: true });
    const file = `review-r${round}-${result.mode}.json`;
    await writeFile(
      join(dir, file),
      JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2) + "\n",
      "utf8",
    );
    return `reviews/${file}`;
  }
}

/**
 * fact verdict 的近似值归一（M5.6 真实验收：模型两次输出 "CONTRADICTION" 而非 CONTRADICTED，
 * 整条 review.run 因此结构化失败）。只承认大小写 / 分隔符差异与少数同义写法，语义不放宽：
 * 其余值仍按 readRequiredEnum 严格拒绝。
 */
const VERDICT_ALIASES: Readonly<Record<string, FactVerdict>> = {
  CONTRADICTION: "CONTRADICTED",
  CONTRADICTORY: "CONTRADICTED",
  CONTRADICTS: "CONTRADICTED",
  PARTIAL: "PARTIALLY_SUPPORTED",
  PARTIALLY: "PARTIALLY_SUPPORTED",
  PARTIAL_SUPPORT: "PARTIALLY_SUPPORTED",
  PARTIALLY_SUPPORT: "PARTIALLY_SUPPORTED",
  SUPPORT: "SUPPORTED",
  NOT_SUPPORTED: "UNSUPPORTED",
  UNSUPPORT: "UNSUPPORTED",
};

export function normalizeFactVerdict(value: unknown): FactVerdict | null {
  if (typeof value !== "string") {
    return null;
  }
  const canonical = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if ((VERDICTS as readonly string[]).includes(canonical)) {
    return canonical as FactVerdict;
  }
  return VERDICT_ALIASES[canonical] ?? null;
}

function readFactVerdict(record: Record<string, unknown>, context: string): FactVerdict {
  const normalized = normalizeFactVerdict(record["verdict"]);
  if (normalized !== null) {
    return normalized;
  }
  return readRequiredEnum(record, "verdict", VERDICTS, context); // 抛出统一的结构化错误
}

/**
 * summary 是展示性自由文本（不参与任何 Gate 判定）。真实运行（2026-09-16 A10/B8，
 * glm-5.3 两臂、不同 lens）出现模型省略 summary 导致整轮 review 失败——与 A7 的
 * verdict 近似值同类的「模型输出契约漂移」。处置同先例：展示性字段做确定性兜底
 * （从 issues 计数派生），语义字段（verdict / scores / riskScore / issues）保持严格。
 */
function readSummaryOrFallback(parsed: Record<string, unknown>, issues: ReviewIssue[]): string {
  const value = parsed["summary"];
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  const counts = issues.reduce(
    (acc, issue) => {
      acc[issue.severity] = (acc[issue.severity] ?? 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );
  const parts = ["critical", "major", "minor"].map((severity) => `${counts[severity] ?? 0} ${severity}`);
  return `（模型未提供总体评价；确定性兜底）审阅完成：${issues.length} 项 finding（${parts.join(" / ")}）`;
}

/** 解析并校验单个 mode 的结构化输出 */
export function parseModeReview(
  mode: ReviewMode,
  parsed: Record<string, unknown>,
): ModeReviewResult {
  const context = `Review（${mode}）结果`;
  const issues = parseIssues(parsed, context);
  const base: ModeReviewResult = {
    mode,
    taskId: "",
    issues,
    summary: readSummaryOrFallback(parsed, issues),
  };
  if (mode === "fact") {
    const claims = parseClaims(parsed, context);
    return { ...base, claims };
  }
  if (mode === "academic") {
    const scores: Record<string, number> = {};
    const rawScores = parsed["scores"];
    if (typeof rawScores === "object" && rawScores !== null) {
      for (const [dimension, value] of Object.entries(rawScores as Record<string, unknown>)) {
        if (typeof value === "number" && value >= 0 && value <= 100) {
          scores[dimension] = Math.round(value);
        }
      }
    }
    if (Object.keys(scores).length === 0) {
      // M9.7.4：分类为结构化错误（缺失 / 非法），供 error-feedback repair
      throw new StructuredOutputError(
        `${context}：缺少合法的 scores（各维度 0-100，形如 {"问题定义": 82, "方法合理性": 75, "实验充分性": 68, "论证逻辑": 80, "写作质量": 85}）`,
        rawScores === undefined ? "missing_field" : "wrong_type",
        "scores",
      );
    }
    const overall =
      typeof parsed["overallScore"] === "number" && parsed["overallScore"] >= 0 && parsed["overallScore"] <= 100
        ? Math.round(parsed["overallScore"])
        : Math.round(Object.values(scores).reduce((a, b) => a + b, 0) / Object.values(scores).length);
    return { ...base, scores, overallScore: overall };
  }
  // style（AI 概率类字段不进入结果：parseModeReview 只挑选已知字段，
  // FORBIDDEN_DETECTOR_FIELDS 列出的键即使出现也被丢弃）
  const risk = parsed["riskScore"];
  if (typeof risk !== "number" || risk < 0 || risk > 100) {
    // M9.7.4：分类为结构化错误（缺失 / 非法），供 error-feedback repair
    throw new StructuredOutputError(
      `${context}：缺少合法的 riskScore（0-100 的数字，模板化 / 机械化表达风险的工程口径）`,
      risk === undefined ? "missing_field" : "invalid_value",
      "riskScore",
    );
  }
  return { ...base, riskScore: Math.round(risk) };
}

/** 输出中是否出现了被禁止的检测器字段（诊断 / 测试用；解析结果本身不会携带它们） */
export function containsForbiddenDetectorFields(parsed: Record<string, unknown>): string[] {
  return FORBIDDEN_DETECTOR_FIELDS.filter((field) => field in parsed);
}

function parseIssues(parsed: Record<string, unknown>, context: string): ReviewIssue[] {
  const raw = parsed["issues"];
  if (raw === undefined || raw === null) {
    // 真实模型偶发省略 issues 字段（如学术维度给了评分但无逐条发现）——
    // 按「无发现」处理，不作废整轮昂贵审稿；字段存在但不是数组仍是结构
    // 错误（拒绝，不猜）。2026-09-10 真实 Improvement smoke 曾因此 2/2 失败。
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new StructuredOutputError(`${context}：issues 不是数组`, "wrong_type", "issues");
  }
  const issues: ReviewIssue[] = [];
  for (const item of raw.slice(0, 100)) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const description =
      typeof record["description"] === "string" ? record["description"].trim() : "";
    if (description === "") {
      continue;
    }
    issues.push({
      category: readRequiredEnum(record, "category", CATEGORIES, context),
      severity: readRequiredEnum(record, "severity", SEVERITIES, context),
      section: typeof record["section"] === "string" && record["section"].trim() !== ""
        ? record["section"].trim()
        : "(unknown)",
      description,
      ...(typeof record["evidenceRef"] === "string" && record["evidenceRef"].trim() !== ""
        ? { evidenceRef: record["evidenceRef"].trim() }
        : {}),
      ...(typeof record["suggestedAction"] === "string" && record["suggestedAction"].trim() !== ""
        ? { suggestedAction: record["suggestedAction"].trim() }
        : typeof record["proposedAction"] === "string" && record["proposedAction"].trim() !== ""
          ? { suggestedAction: record["proposedAction"].trim() }
          : {}),
      ...(typeof record["reason"] === "string" && record["reason"].trim() !== ""
        ? { reason: record["reason"].trim() }
        : {}),
      ...(readEvidenceRequirement(record) !== undefined
        ? { evidenceRequirement: readEvidenceRequirement(record) }
        : {}),
      blocking: record["blocking"] === true,
      // M14.9.5：可核验性声明（非法值视为未声明，不整条拒绝）
      ...(normalizeFindingVerification(record["verification"]) !== undefined
        ? { verification: normalizeFindingVerification(record["verification"]) }
        : {}),
      // M14.1b P1：原文定位片段（≥12 字才有定位价值；更短的丢弃）
      ...(typeof record["quote"] === "string" && record["quote"].trim().replace(/\s+/g, "").length >= 12
        ? { quote: record["quote"].trim().slice(0, 400) }
        : {}),
      // M11.4 Reliability Closure：creator-side claim lineage（仅 fact 模式有
      // claims 数组；非法值静默丢弃——弱佐证校验在 resolveClaimIndexLinks）
      ...(typeof record["claimIndex"] === "number" && Number.isInteger(record["claimIndex"]) && record["claimIndex"] >= 0
        ? { claimIndex: record["claimIndex"] as number }
        : {}),
      // 发表目标审稿政策维度（只接受 registry 中的 id；非法 / 缺省丢弃，不整条拒绝）
      ...(isPolicyDimensionId(record["policyDimension"]) ? { policyDimension: record["policyDimension"] } : {}),
      ...(Array.isArray(record["relatedSections"]) && record["relatedSections"].length > 0
        ? {
            relatedSections: (record["relatedSections"] as unknown[])
              .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
              .slice(0, 4)
              .map((entry) => entry.trim()),
          }
        : {}),
    });
  }
  return issues;
}

/** evidenceRequirement 解析（M6.7 §13）：非法值丢弃（category 兜底），不整条拒绝 */
function readEvidenceRequirement(record: Record<string, unknown>): EvidenceRequirement | undefined {
  const value = record["evidenceRequirement"];
  if (value === "required" || value === "optional" || value === "none") {
    return value;
  }
  return undefined;
}

function parseClaims(parsed: Record<string, unknown>, context: string): FactClaimCheck[] {
  const raw = parsed["claims"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const claims: FactClaimCheck[] = [];
  for (const item of raw.slice(0, 100)) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const claim = typeof record["claim"] === "string" ? record["claim"].trim() : "";
    if (claim === "") {
      continue;
    }
    claims.push({
      section: typeof record["section"] === "string" ? record["section"].trim() : "(unknown)",
      claim,
      verdict: readFactVerdict(record, context),
      ...(typeof record["evidenceId"] === "string" && record["evidenceId"].trim() !== ""
        ? { evidenceId: record["evidenceId"].trim() }
        : {}),
      ...(typeof record["note"] === "string" ? { note: record["note"].trim() } : {}),
      // M15.1 extended 契约字段（旧输出没有这些键 → 结果与旧版逐字段一致）
      ...readOptionalStrings(record, ["quote", "claimType", "counterpartQuote", "claimValue", "counterpartValue"]),
      ...(Array.isArray(record["linkedRefs"])
        ? { linkedRefs: (record["linkedRefs"] as unknown[]).filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim()).slice(0, 8) }
        : {}),
    });
  }
  return claims;
}

function readOptionalStrings(record: Record<string, unknown>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") out[key] = value.trim().slice(0, 600);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = String(value);
  }
  return out;
}

// ---- Prompt ----

/**
 * M14.9.1（实验开关 PAPERTEAM_REVIEW_NEUTRALITY_POLICY，缺省关闭）：元数据 / 投稿格式中立条款。
 * 依据：M14.9.1 影子 A/B——同一 MOT 稿件的原始 LaTeX 两次采样都因题头的作者单位 / 邮箱占位
 * 产出 build 类 major，结构化盲化输入两次均未出现（科研内容逐项等价）。条款只划清评审范围，
 * 不改分数口径与 Gate；未经独立 A/B 复核前不得默认启用。
 */
export const REVIEW_NEUTRALITY_CLAUSE =
  "评审范围（中立条款）：作者署名、单位、通信邮箱、基金 / 致谢、投稿元数据（分类号、收稿日期等）与期刊排版要求（Word 模板、双栏、字体、页数、题名字数）不属于学术质量评审——" +
  "不得因此降低 scores / overallScore / academicScore，也不得据此给出 critical 或 major；如发现投稿材料问题，只能记为 minor、category=style，description 以「投稿清单：」开头。" +
  "正文的学术表达、术语一致性、论证结构，以及公式、表格、图注的可读性仍属于评审范围。";

/**
 * M6.6 Evidence 消费模式（§M6.6-7）：Reviewer 的 fact 判定从「依赖 workflow
 * 塞入的静态 digest」升级为「主动查询」——digest 仍作为初始上下文（兼容），
 * 但逐 claim 核验时 Reviewer 应通过 evidence_query 查询证据库（§M6.6-10：
 * 只有 verified 且带 chunk 锚点的记录可作为 SUPPORTED 依据），必要时用
 * get_chunk 回查原文。
 */
const FACT_EVIDENCE_TOOL_GUIDANCE = [
  "证据核验工具（evidence_query / get_chunk）：上方 Evidence 只是初始快照；",
  "逐条 claim 判定时应先用 evidence_query 按 claim 关键词（claimContains）或 sourceId 查询证据库，",
  "只有 verificationStatus=verified（已核验）的证据才能作为 SUPPORTED / PARTIALLY_SUPPORTED 的依据；",
  "需要核对原文时用行内 chunk 锚点调用 get_chunk 回取逐字原文；",
  "unverified 记录只是待核验线索，不得据此给出 SUPPORTED。",
].join("");

export function buildReviewPrompt(params: {
  projectId: string;
  mode: ReviewMode;
  manuscriptDigest: string;
  evidence: EvidenceRecord[];
  targetProfile?: string;
  /** 稿件语言（M9.7.4；en 时 style 检查项以英文表述、finding 用英文撰写） */
  language?: ManuscriptLanguage;
  citationDigest?: string;
  /** M11.2：Survey Review Profile（academic rubric 切换为综述口径） */
  reviewProfile?: "survey";
  /** M11.2：综述确定性 metrics digest（写作 invariants 渲染行） */
  surveyDigest?: string;
  /**
   * M12 A9：目标带数值期望块（renderTargetExpectationsBlock 产物）。仅注入
   * academic 模式的 rubric；undefined → 全部模式 prompt 与旧版逐字节一致
   * （回归测试锁定）。
   */
  targetExpectations?: string;
  /** M13.6：实验数据使用口径（范围级授权视图、无具体数值；undefined → 不注入） */
  experimentPolicyLines?: string[];
  /** M13.7.10：跨章节学术重复只读 digest（仅 style 模式注入） */
  redundancyDigest?: string;
  /** M13 Final Closure（A4）：多 key 引用归因只读 digest（仅 fact 模式注入） */
  attributionDigest?: string;
  /** M14.9.1：元数据中立条款（实验开关；false / 缺省 → prompt 逐字节不变） */
  neutralityPolicy?: boolean;
  /** M14.9.3：第三方已发表论文只读评估口径（undefined → prompt 逐字节不变） */
  publishedAssessmentLines?: string[];
  /** M14.9.5.4：实验论断复算结果块（undefined → prompt 逐字节不变） */
  claimCheckLines?: string[];
  /** M15.1：digest fact 路追加论断账本扩展字段（quote / claimType / linkedRefs / 对照）；缺省 → prompt 逐字节不变 */
  claimAuditContract?: boolean;
  /** 发表目标审稿政策快照：设置了目标时替代旧的「目标档次」行（只影响 academic 模式） */
  reviewPolicy?: ReviewPolicySnapshot | null;
}): string {
  // 发表目标政策：未设置目标 → null，academic 模式沿用旧「目标档次」行（逐字节不变）
  const policyLines = renderDigestPolicyLines(params.reviewPolicy ?? null);
  const evidenceLines = params.evidence
    .slice(0, 20)
    .map(
      (record) =>
        `- [${record.id}] ${record.claim.slice(0, 140)}（${record.verificationStatus}${record.supportStrength ? `/${record.supportStrength}` : ""}；level=${record.verificationLevel ?? "unknown"}；source=${record.source?.sourceId ?? "unknown"}${record.location?.chunk ? `；chunk: ${record.location.chunk.slice(0, 60)}` : ""}）${record.quote ? ` quote: ${record.quote.slice(0, 2000)}` : ""}`,
    );

  // M9.7.4：style lens 的检查项语言化——英文稿件配中文检查文案 + zh-only
  // skill（M9.7.3 归因环境）是结构化输出漂移的温床；fact/academic 的指令
  // 仍为中文（对英文稿件工作正常），仅要求 finding 文本跟随稿件语言。
  const languageDirective =
    params.language === "en"
      ? `Manuscript language: English. Write the "summary" and every issue's "description" / "suggestedAction" / "reason" in English. The JSON contract below is unchanged.`
      : params.language === "zh"
        ? `稿件语言：中文。summary 与 issue 的 description / suggestedAction / reason 用中文撰写。`
        : "";
  const styleSpec =
    params.language === "en"
      ? [
          "You are using the style review skill (academic writing quality, NOT AI detection): check for vague summaries, repetitive phrasing, mechanical parallelism, over-templated structure, vague attribution, overstated significance, promotional wording, unnatural or translationese-like expression, overly uniform paragraph rhythm, redundant transitions, and terminology drift.",
          "Every issue must include: section (location), description (the problem, quoting a fragment of the original sentence), reason (why it is a problem: contradicts surrounding logic / evaluative wording without numerical support / Nth repetition in the same section, etc.), suggestedAction (a concrete sentence-level fix or deletion), severity (expression issues are usually minor; major only when they cause real ambiguity).",
          "Connectives such as 'Moreover / However / Therefore / Meanwhile' are normal in academic writing: do not report them merely for occurring; flag a redundant transition only when the logical relation does not hold or consecutive sentences in one paragraph open mechanically with them. A well-written academic paragraph should have zero or very few issues.",
          "Do NOT output any AI-probability / human-probability / detector-score fields; do not judge the authors; no holistic impressionistic comments.",
          "Output the additional field riskScore: 0-100 (engineering measure of templated / mechanical writing risk; higher = more templated; NOT a provenance judgment).",
        ]
      : [
          "你使用 style review skill（中文学术表达质量，不是 AI 检测）：检查空泛总结、重复表达、机械排比、过度模板化、模糊归因、夸大意义、宣传式措辞、翻译腔 / 不自然表达、段落节奏过度一致、冗余过渡、术语漂移。检查内部工作流注记污染正文（本轮检索、作者确认、尚未核验、待补实验）、跨章节重复免责和将未来实验当作已完成贡献。",
          "必要科研限制、负结果、来源范围不得删除；建议将内部状态转换为准确的科学局限并集中表述。若改变证据强度或结论方向，归 fact/academic 问题，不能作为 style-only 自动改写。",
          "每条 issue 必须同时给出：section（位置）、description（问题，引用原句片段 ≤ 60 字）、reason（为什么是问题：与前后句逻辑不符 / 评价词无数字支撑 / 同段第 N 次重复 等）、suggestedAction（具体到句的改法或删除）、severity（表达问题通常 minor；只有造成理解歧义才 major）。",
          "「此外 / 然而 / 因此 / 同时」在学术写作中是正常用法：不得仅因出现就报告；只有逻辑关系不符或同段连续多句机械开头才算冗余过渡。正常的中文学术段落应当零或极少 issue。",
          "禁止输出 AI 概率 / 人类概率 / 检测器分数等字段；不评价作者，不做整体印象式泛评。",
          "输出额外字段 riskScore: 0-100（模板化 / 机械化表达风险的工程口径，越高表示模板化越重；不是生成来源判断）。",
        ];

  const academicSpec =
    params.reviewProfile === "survey"
      ? [
          "你使用 academic review skill（Survey Review Profile——审稿对象是综述论文，不是原创算法论文）：",
          "不要用「研究空白 / 创新点 / 实验充分性」的原创论文标准；按综述质量维度评审：",
          "1. 覆盖完整性：是否遗漏主要方法路线 / 重要文献家族（对照下方综述确定性指标的家族覆盖）；",
          "2. 分类体系（taxonomy）质量：方法分类是否合理、粒度是否恰当、与正文组织是否一致；",
          "3. 文献均衡性：seminal（奠基性）/ representative（代表性）/ recent（近期）工作是否兼顾；时间线覆盖是否失衡；",
          "4. 方法比较公正性：横向比较是否真实存在（不是逐篇罗列 A…B…C…）、比较维度是否公平呈现双方；",
          "5. 引用支撑：综合结论是否有多源引用支撑（两篇论文的共识不得叫「领域共识」）；speculative 内容是否被写成既定事实；",
          "6. research gap 是否有 synthesis / 文献依据（Writer 不得自造 gap）；future direction 是否区分 grounded 与 speculative；",
          "7. 是否退化成 literature listing（逐篇摘要式罗列）；synthesis → 正文是否发生语义漂移（正文表述超出综合结论的范围）。",
          ...(policyLines ?? [`结合目标档次标准执行（目标档次：${params.targetProfile ?? "未指定"}）。`]),
          "输出额外字段 scores: {覆盖完整性: 0-100, 分类与组织: 0-100, 文献均衡性: 0-100, 比较与论证: 0-100, 引用支撑: 0-100, 写作质量: 0-100} 与 overallScore。",
          // M12 A9：目标带数值期望（benchmark 观测）——academic 模式专有注入
          ...(params.targetExpectations !== undefined
            ? ["", params.targetExpectations]
            : []),
        ]
      : [
          "你使用 academic review skill：从问题定义、方法合理性、实验充分性、论证逻辑、写作质量评审。",
          ...(policyLines ?? [`结合目标档次标准执行（目标档次：${params.targetProfile ?? "未指定"}）。`]),
          "输出额外字段 scores: {问题定义: 0-100, 方法合理性: 0-100, 实验充分性: 0-100, 论证逻辑: 0-100, 写作质量: 0-100} 与 overallScore。",
          ...(params.targetExpectations !== undefined
            ? ["", params.targetExpectations]
            : []),
        ];

  const modeSpecs: Record<ReviewMode, string[]> = {
    fact: [
      "你使用 fact checking skill：把正文拆分为 factual claims，逐条对照 Evidence 判定：",
      "SUPPORTED / PARTIALLY_SUPPORTED / UNSUPPORTED / CONTRADICTED。",
      FACT_EVIDENCE_TOOL_GUIDANCE,
      "背景引用只评价真实性与相关性，不应因没有 Verified Evidence 就生成关键事实缺口，也不能因此标成 SUPPORTED；具体机制、数值和被引观点仍须逐条核对。对比文献可以反对本文，核验的是归因准确性。",
      "partial Evidence 不能作为完整 SUPPORTED 的依据，必须核对 quote 实际覆盖的子命题；Evidence.claim 不是已完整证明的命题。外部论文不能支撑本文实验结果，作者实验只消费已授权观测。",
      "审核/检索/授权状态只属于内部记录。修复建议不得要求在各章重复「尚未核验」「作者确认」「待补实验」；保留具体科研限制和负结果，不能靠免责语句使未支持事实通过。",
      ...(params.reviewProfile === "survey"
        ? [
            "综述语境：正文的综合结论（机制、对比、趋势、共识）属于事实性 claim，同样逐条核验；",
            "literature_cited 口径的弱表述（「多项工作表明」）按其较弱强度评价，不要求逐字证据；",
            "speculative 内容出现在非展望章节或以确定语气呈现时，报 UNSUPPORTED（升级了 claim 强度）。",
          ]
        : []),
      "输出额外字段 claims: [{section, claim, verdict, evidenceId?, note?}]；",
      ...(params.claimAuditContract === true ? DIGEST_CLAIM_AUDIT_LINES : []),
      "无已核验（verified）证据支撑的关键论断必须是 UNSUPPORTED 并生成 critical/major issue（blocking 视严重度）。",
      "issue 若源自某条 claim 的核验结论，在该 issue 中填写 claimIndex（该 claim 在 claims 数组中的 0 基下标）——用于确定性地把 finding 归因到其来源 claim。",
    ],
    academic: academicSpec,
    style: styleSpec,
  };

  return [
    `你是一名论文审稿人（Reviewer）。请对下面的论文稿件执行 ${params.mode} 审查。`,
    ...(languageDirective !== "" ? ["", languageDirective] : []),
    "",
    ...modeSpecs[params.mode],
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏），公共字段：",
    "{",
    '  "summary": "总体评价（100 字内）",',
    '  "issues": [{"category": "fact|academic|style|citation|evidence_gap|build",',
    '    "severity": "critical|major|minor", "section": "sections/xxx.tex、abstract（摘要问题归这里）或章节名",',
    '    "description": "问题描述", "evidenceRef": "E001（如有）",',
    '    "suggestedAction": "修改建议", "evidenceRequirement": "required|optional|none",',
    params.publishedAssessmentLines !== undefined
      ? '    "reason": "为什么是问题（可选）", "verification": "VERIFIED_IN_TEXT|AUTHOR_CHECK_REQUIRED|EXTERNAL_DATA_REQUIRED", "blocking": false}]'
      : '    "reason": "为什么是问题（可选）", "blocking": false}]',
    "}",
    "evidenceRequirement：该问题修复是否必须依赖已核验 Evidence——required（修复只能基于现有 verified Evidence，否则弱化/删除）/ optional（有证据更好）/ none（表达/结构/编译类，与外部证据无关）。fact / evidence_gap 类问题应给 required。",
    "纪律：不虚构问题；问题描述必须可定位；确属阻断级（如关键论断无证据、引用不存在）才设 blocking=true。",
    ...(params.neutralityPolicy === true ? [REVIEW_NEUTRALITY_CLAUSE] : []),
    "审稿意见是修改方向，不是事实证据：description / suggestedAction 中不得引入上方 Evidence 清单之外的具名文献、作者、年份、实验结果或机制描述并要求写入正文；"
      + "覆盖面 / 文献缺口类意见只以类别或维度描述缺口（如「缺少阈值类实验工作的讨论」）并把 evidenceRequirement 设为 required——Writer 只能用现有 Evidence 回应，不能凭审稿意见补写事实。",
    "",
    "===== 论文稿件（结构化摘要）=====",
    params.manuscriptDigest,
    "",
    "===== 可用 Evidence（初始快照；正式证据 = verified）=====",
    ...(evidenceLines.length > 0
      ? [
          ...evidenceLines,
          ...(params.mode === "fact" ? [`（${FACT_EVIDENCE_TOOL_GUIDANCE}）`] : []),
        ]
      : params.mode === "fact"
        ? [params.publishedAssessmentLines !== undefined
            ? "（无已核验（verified）Evidence：引用他人文献的论断可用 evidence_query 核对；论文作者自报的本研究结果不需要外部 Evidence，不得因此判 UNSUPPORTED）"
            : "（无已核验（verified）Evidence：正文中所有强论断都应标记 UNSUPPORTED，可用 evidence_query 查询证据库确认后）"]
        : ["（无已核验（verified）Evidence）"]),
    ...(params.citationDigest
      ? ["", "===== 引用核验摘要 =====", params.citationDigest]
      : []),
    ...(params.experimentPolicyLines !== undefined
      ? [
          ...params.experimentPolicyLines,
          "审稿口径：稿件中的具体实验数值只可能来自「已授权进入工作流」的实验范围或上述研究输入已确认事实；与已确认事实一致的数值不得判为「无实验数据 / 未授权 / 仅见于外部来源」，只核验其指标口径与表述；其余不在授权范围内的数值表述按实验支撑缺口如实报告（不要推测数值来源，也不要因授权存在而降低其他维度的审稿标准）。",
        ]
      : []),
    ...(params.publishedAssessmentLines !== undefined ? params.publishedAssessmentLines : []),
    ...(params.claimCheckLines ?? []),
    ...(params.surveyDigest !== undefined
      ? ["", "===== 综述确定性指标（机器可算信号；评审时对照使用）=====", params.surveyDigest]
      : []),
    ...(params.mode === "fact" && params.attributionDigest !== undefined
      ? [
          "",
          "===== 多 key 引用归因观察（确定性词面信号；只读，供逐句核验归因）=====",
          params.attributionDigest,
          "使用口径：对列出的句子核对每个被引文献的证据是否真的覆盖该句的具体机制 / 数值；若只有一篇覆盖而其它文献被「等」字或并列引用带入，按归因不准确给出 fact issue（建议拆分引用或改为只引覆盖该内容的文献）；不得据此否定该句的事实本身。",
        ]
      : []),
    ...(params.mode === "style" && params.redundancyDigest !== undefined
      ? [
          "",
          "===== 跨章节学术重复观察（确定性词面 / 位置规则的只读信号；辅助定位，不是缺陷判定）=====",
          params.redundancyDigest,
          "使用口径：只把其中确属无新增信息的完整重述、位置不当的重复免责或模板化路标句写成 minor style issue（引用原句片段，建议压缩为一句承接）；比较节的必要机制提醒、结论的必要概括、孤立的科学限制句不是问题；uncertain 条目不得直接判为问题。",
          "建议的承接必须是直接点出对象或差异的半句，不得写成「见第 N 节」「详见某节」这类指向其他章节的路标（路标句本身就是被观察的重复形态之一）；压缩重复免责时只去掉重复展开的理由，不得建议删除「仅摘要 / 无本文实验 / 不可直接比较 / 不支持排序」等科研限制与来源范围词——这些是必须逐项保留的受保护内容。",
        ]
      : []),
  ].join("\n");
}

/**
 * M9.7.4 结构化修复 prompt：复用同一 reviewer 会话（contextScope 不变，
 * 原审稿任务在会话上下文中），显式注入上一轮输出与具体校验错误——
 * 修复输出协议，不重做审稿（review 内容保留）。
 */
export function buildReviewRepairPrompt(
  mode: ReviewMode,
  previousOutput: string,
  validationErrors: readonly string[],
): string {
  return [
    `你上一轮的 Review（${mode}）输出未通过结构化校验，需要修复。`,
    "",
    "校验错误（逐条修复）：",
    ...validationErrors.map((error) => `- ${error}`),
    "",
    "要求：",
    "1. 保留上一轮输出中已有的审稿内容（issues / claims / summary 等一律不重写、不删减），只补齐或修正违反校验的字段。",
    "2. 不要重新执行整篇审稿，除非修复该字段必需。",
    "3. 只输出修复后的完整 JSON 对象（必须包含上一轮已有的全部字段），不要 Markdown 围栏、不要解释文字。",
    "",
    "===== 上一轮输出 =====",
    previousOutput,
  ].join("\n");
}

/**
 * M15.1 单元论断账本契约（unit-claims/v1）：只在 claimAudit 给出时注入（缺省口径 prompt 逐字节不变）。
 * claims 是核对记录，不替代 issues；账本状态由 review/claimAudit 确定性判定，模型自报的 check 只是输入。
 */
const UNIT_CLAIM_CONTRACT_LINES: readonly string[] = [
  `论断账本（claims，${UNIT_CLAIM_CONTRACT}）：另列出本单元中重要的事实性论断（数值结果与比较、数据集 / 实验设置、方法事实、文献归因、核心结论；一般背景句不列；最多 ${UNIT_CLAIM_MAX} 条）。每条：`,
  "- quote：从本单元原文逐字摘出的论断片段（≥12 字，不改写、不拼接，必须能在本单元原文中逐字找到）；",
  "- claimType：own_result | method | dataset | literature_attribution | comparison | statistic | conclusion | definition | UNKNOWN（不确定就填 UNKNOWN）；",
  "- linkedRefs：论断依赖的表 / 图 / 公式 / 引文 / 章节，按原文写法（如 \"Table 2\"、\"\\\\ref{tab:main}\"、\"式(3)\"、\"[12]\"、\"Smith et al. 2020\"）；",
  "- check：CONSISTENT（已用本消息中的原文核对且一致）| INCONSISTENT（已核对且不一致）| NEEDS_OTHER_SECTION（核对需要本消息之外的章节 / 表格）| NEEDS_AUTHOR_DATA | NEEDS_EXTERNAL_SOURCE | NOT_CHECKED；",
  "- counterpartQuote：核对所依据的另一处原文（逐字；没有就省略）；claimValue / counterpartValue：数值核对时分别照原文写论断中的数值与对照处的数值（含单位；派生量不要自行换算后填写）；",
  "- issueIndex：该论断若对应上方 issues 中的某条问题，填其 0 基下标；note：一句话说明核对过程。",
  "只有真正对照过原文才写 CONSISTENT / INCONSISTENT；看不到依据时写 NEEDS_OTHER_SECTION 或 NOT_CHECKED，不要猜。发现的问题仍须写进 issues。",
];

const UNIT_CLAIM_JSON_TEMPLATE =
  '  "claims": [{"quote": "逐字论断片段", "claimType": "own_result|...|UNKNOWN", "linkedRefs": ["Table 2"], "check": "CONSISTENT|INCONSISTENT|NEEDS_OTHER_SECTION|NEEDS_AUTHOR_DATA|NEEDS_EXTERNAL_SOURCE|NOT_CHECKED", "counterpartQuote": "（可选）", "claimValue": "（可选）", "counterpartValue": "（可选）", "issueIndex": 0, "note": "（可选）"}],';

/** M15.1 digest fact 路的论断账本扩展字段（只在 claimAuditContract 时注入） */
const DIGEST_CLAIM_AUDIT_LINES: readonly string[] = [
  "论断账本扩展（M15.1）：每条 claim 另给 quote（从稿件原文逐字摘出的论断片段，≥12 字，不改写）、claimType（own_result|method|dataset|literature_attribution|comparison|statistic|conclusion|definition|UNKNOWN）、linkedRefs（依赖的表 / 图 / 公式 / 引文，按原文写法）；",
  "数值核对时再给 counterpartQuote（对照处逐字原文）与 claimValue / counterpartValue（照原文写，含单位）。没有找到证据时 verdict 仍按上面的规则填写，但这只表示「无已核验证据」，不要写成论断已被证伪。",
];

/** M15.2 separate 口径：独立论断抽取调用的 prompt 版本（进入请求指纹） */
export const UNIT_CLAIM_EXTRACTION_PROMPT_VERSION = "unit-claims-extraction/v1";

/**
 * M15.2 separate 口径的独立论断抽取（审稿之后、独立 sealed 会话）：只给单元原文 + 章节索引 + 契约 + 审稿已列 issues（只读，供 issueIndex 关联）。
 * 不重新审稿、不新增问题；账本状态仍由 review/claimAudit 确定性判定。
 */
function buildUnitClaimExtractionPrompt(
  params: { unit: { heading: string; file: string; unitIndex: number; unitCount: number; text: string }; chapterIndex: string[]; paperTitle?: string },
  issues: ReadonlyArray<Pick<ReviewIssue, "severity" | "description" | "quote">>,
): string {
  return [
    "你是学术审稿人。下面是长篇论文中一个章节片段（编辑单元）的完整原文，以及审稿时已对它列出的问题（只读）。",
    "本次只为这个单元建立论断账本：不要重新审稿，不要新增或改写问题。",
    ...(params.paperTitle !== undefined ? [`论文题目：${params.paperTitle}`] : []),
    `章节：「${params.unit.heading}」（文件 ${params.unit.file}；第 ${params.unit.unitIndex}/${params.unit.unitCount} 单元）`,
    "全文档章节索引（只读导航，不含其他章节正文）：",
    ...params.chapterIndex.map((entry, index) => `  ${index + 1}. ${entry}`),
    "",
    ...UNIT_CLAIM_CONTRACT_LINES,
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    "{",
    UNIT_CLAIM_JSON_TEMPLATE.replace(/,$/, ""),
    "}",
    "",
    "===== 审稿已列出的问题（只读；issueIndex 指这里的 0 基下标）=====",
    ...(issues.length === 0 ? ["（无）"] : issues.map((issue, index) => `${index}. [${issue.severity}] ${issue.description.slice(0, 240)}${issue.quote !== undefined ? ` 「${issue.quote.slice(0, 120)}」` : ""}`)),
    "",
    `===== 单元原文（${params.unit.file} · ${params.unit.heading} · ${params.unit.unitIndex}/${params.unit.unitCount}，完整无截断）=====`,
    params.unit.text,
  ].join("\n");
}

function buildUnitClaimRepairPrompt(heading: string, errors: readonly string[]): string {
  return [
    `你上一条对章节「${heading}」的审查输出缺少合法的 claims 论断账本（${errors.slice(0, 3).join("；")}）。`,
    "不要重新审稿、不要重复 issues；只按上一条消息中的 claims 契约补出本单元的论断账本。",
    `只输出一个 JSON 对象（不要 Markdown 围栏）：{"claims": [...]}——每条含 quote（本单元原文逐字片段）、claimType、linkedRefs、check，可选 counterpartQuote / claimValue / counterpartValue / issueIndex / note；没有可列的论断时输出 {"claims": []}。`,
  ].join("\n");
}

/** M14.1a P0-2：单元审查 prompt（长文档模式；输出契约与三路 review 同构） */
/** 英文稿件 unit 审稿的输出语言指令（与 digest 模式 languageDirective 同一契约；引文仍逐字取自原文） */
// M16 工程收口 A：旧指令只点名 issue 字段、漏了最先输出的 "summary"——M16 留出集 12 篇英文稿 153 个单元中 summary 写成中文
// 50 次、description 中文 14 次，且从未出现「summary 英文而 description 中文」：中文 summary 先行、shared_session 下逐单元延续。
// 现与 digest 模式（languageDirective）同口径点名 summary 与 claims 的 note；中文 / 未指定语言的 prompt 不变。
export const UNIT_EN_OUTPUT_DIRECTIVE =
  `Manuscript language: English. Write the "summary", every issue's free-text fields ("description" / "suggestedAction" / "reason") and every claim's "note" in English; quotes stay verbatim from the unit text. The JSON contract below is unchanged.`;

/** 单元审稿合法输出至少含其一的顶层键（拒绝错误体 / 内层碎片被当成整份输出） */
const UNIT_REVIEW_KEYS = ["summary", "issues", "academicScore", "riskScore", "claims"] as const;

/** 自由文本「以中文书写」的确定性判据：CJK 字符占比 > 15%（逐字引文 quote 不计——它照原文） */
function isMostlyCjk(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 8) return false;
  const cjk = (compact.match(/[一-鿿]/g) ?? []).length;
  return cjk / compact.length > 0.15;
}

/** M16 工程收口 A：英文稿件单元输出的语言契约检查（只观测：不改写、不翻译、不删 finding、不花修复调用） */
export function detectUnitLanguageDrift(
  parsed: Record<string, unknown>,
  issues: readonly ReviewIssue[],
  claims: UnitClaimExtraction | undefined,
): Array<"summary" | "issues" | "claims"> {
  const drift: Array<"summary" | "issues" | "claims"> = [];
  if (typeof parsed["summary"] === "string" && isMostlyCjk(parsed["summary"])) drift.push("summary");
  const issueText = issues.map((issue) => [issue.description, issue.suggestedAction ?? "", issue.reason ?? ""].join(" ")).join(" ");
  if (isMostlyCjk(issueText)) drift.push("issues");
  const noteText = (claims?.claims ?? []).map((claim) => claim.note ?? "").join(" ");
  if (isMostlyCjk(noteText)) drift.push("claims");
  return drift;
}

function buildUnitReviewPrompt(params: {
  unit: { unitId: string; file: string; heading: string; unitIndex: number; unitCount: number; text: string };
  paperTitle?: string;
  chapterIndex: string[];
  evidenceDigest?: string[];
  citationDigest?: string;
  experimentPolicyLines?: string[];
  language?: ManuscriptLanguage;
  neutralityPolicy?: boolean;
  publishedAssessmentLines?: string[];
  claimCheckLines?: string[];
  /** M15.1：单元审稿追加论断账本契约（unit-claims/v1）；缺省 → prompt 与请求指纹逐字节不变 */
  claimAudit?: { contract: typeof UNIT_CLAIM_CONTRACT; stage?: UnitClaimStage };
  unitContext?: Pick<UnitReviewContext, "policy" | "dependencies" | "gaps" | "sourceVerification">;
  /** 发表目标审稿政策快照（active=false / 缺省 → prompt 与请求指纹逐字节不变） */
  reviewPolicy?: ReviewPolicySnapshot | null;
}): string {
  const policyLines = renderUnitPolicyLines(params.reviewPolicy ?? null, params.language === "en" ? "en" : params.language === "zh" ? "zh" : undefined);
  const dependencyBlock = params.unitContext?.policy === "isolated_snapshot"
    ? renderDependencyBlock({ attached: params.unitContext.dependencies, gaps: params.unitContext.gaps, sourceVerification: params.unitContext.sourceVerification })
    : [];
  // M14.9.5.1：隔离策略下的上下文纪律条款（共享会话缺省不出现，prompt 逐字节不变）
  const hasAnchor = dependencyBlock.length > 0 && (params.unitContext?.dependencies ?? []).some((dep) => dep.kind === "abstract");
  const hasRefBlock = dependencyBlock.some((line) => line.startsWith("===== 跨单元依赖"));
  // M14.9.5.4：隐式依赖（其他章节已给出定义 / 口径 / 解读的最小片段）
  const hasContextBlock = dependencyBlock.some((line) => line.startsWith("===== 相关上下文"));
  const readOnlyRefs = [...(hasAnchor ? ["「论文摘要」"] : []), ...(hasRefBlock ? ["「跨单元依赖」"] : []), ...(hasContextBlock ? ["「相关上下文」"] : [])];
  let clause = params.neutralityPolicy === true ? 6 : 5;
  const contextClauses = params.unitContext === undefined
    ? []
    : [
        `${clause++}. 本次审查只依据本消息给出的材料（单元原文${readOnlyRefs.length > 0 ? `，以及下方${readOnlyRefs.join("与")}只读参考` : ""}）；不要读取工作区文件，也不要依赖其他对话的记忆。`,
        ...(hasRefBlock
          ? [`${clause++}. 「跨单元依赖」只用于核对本单元对这些表格 / 图 / 公式的引述（数值、显著性、方向、口径）：问题必须能在本单元原文中定位，quote 只从本单元原文摘取；不要单独报告参考内容自身的问题（由其所在单元审查）。`]
          : []),
        ...(hasAnchor
          ? [`${clause++}. 「论文摘要」只用于判断本单元的问题是否使摘要所述的某个核心结论不可依赖（blocking 口径）；摘要本身由其所在单元审查，不要单独报告摘要的问题。`]
          : []),
        ...(hasContextBlock
          ? [`${clause++}. 「相关上下文」是按共有数值 / 标识符或反向引用确定性选出的其他章节原文片段，只用于判断本单元的说法是否已在别处定义、解释或给出数据；问题仍须在本单元原文中定位，不要报告片段自身的问题。`]
          : []),
        // M14.9.5.4：局部「找不到出处」≠ 全局「论文没有出处」
        `${clause++}. 若某个问题的判断需要本消息之外的章节内容（定义、口径、数据来源、表格），而上述材料没有给出：不要断言「论文没有说明 / 没有出处 / 前后矛盾」；在 description 开头写「【需结合其他章节核对】」并说明需要核对哪类信息，severity 只按本单元已能确认的部分判断。`,
      ];
  return [
    "你是一名学术审稿人（Reviewer）。请审查长篇论文中一个章节片段（编辑单元）的完整原文。",
    // M16 收口：unit 模式补齐 digest 模式（M9.7.4）的输出语言契约——英文稿 finding 用英文；
    // 中文 / 未指定语言的 prompt 逐字节不变
    ...(params.language === "en"
      ? ["稿件语言以该单元原文为准。", UNIT_EN_OUTPUT_DIRECTIVE]
      : params.language !== undefined ? ["稿件语言以该单元原文为准。"] : []),
    ...(params.paperTitle !== undefined ? [`论文题目：${params.paperTitle}`] : []),
    "",
    `章节：「${params.unit.heading}」（文件 ${params.unit.file}；第 ${params.unit.unitIndex}/${params.unit.unitCount} 单元）`,
    "全文档章节索引（只读导航，不含其他章节正文）：",
    ...params.chapterIndex.map((entry, index) => `  ${index + 1}. ${entry}`),
    "",
    "审查要求：",
    "1. 只报告能在**本单元原文**中定位的问题；其他章节的问题留给它们自己的单元。",
    "2. 问题覆盖：事实表述与证据支撑、学术逻辑与论证、引用正确性、表达与结构。不虚构问题。",
    "3. evidenceRequirement：fact / evidence_gap 类问题应给 required。",
    "4. 本单元视角发现疑似跨章冲突（与索引中其他章节的符号 / 定义 / 数值 / 表述不一致）时，先记为问题并在 description 中写明冲突章节名，但不要凭单侧文本下结论。",
    ...(params.neutralityPolicy === true ? [`5. ${REVIEW_NEUTRALITY_CLAUSE}`] : []),
    ...contextClauses,
    ...(params.claimAudit !== undefined && params.claimAudit.stage !== "separate" ? UNIT_CLAIM_CONTRACT_LINES : []),
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    "{",
    '  "summary": "本单元总体评价（80 字内）",',
    '  "issues": [{"category": "fact|academic|style|citation|evidence_gap|build",',
    '    "severity": "critical|major|minor", "section": "' + params.unit.heading + '",',
    '    "description": "问题描述（必须可在本单元原文中定位）", "quote": "从本单元原文逐字摘出的定位片段（≥12 字，不改写）",',
    '    "evidenceRef": "E001（如有）",',
    '    "suggestedAction": "修改建议", "evidenceRequirement": "required|optional|none",',
    // M14.9.5：只读口径的 JSON 模板显式列出 verification（缺省口径模板逐字节不变）
    params.publishedAssessmentLines !== undefined
      ? '    "reason": "为什么是问题（可选）", "verification": "VERIFIED_IN_TEXT|AUTHOR_CHECK_REQUIRED|EXTERNAL_DATA_REQUIRED", "blocking": false}],'
      : '    "reason": "为什么是问题（可选）", "blocking": false}],',
    ...(params.claimAudit !== undefined && params.claimAudit.stage !== "separate" ? [UNIT_CLAIM_JSON_TEMPLATE] : []),
    '  "academicScore": 0-100（本单元学术质量）,',
    '  "riskScore": 0-100（本单元 AI 文风风险）',
    "}",
    "",
    ...(params.evidenceDigest !== undefined && params.evidenceDigest.length > 0
      ? ["===== Verified Evidence（已核验证据摘要）=====", ...params.evidenceDigest.slice(0, 15)]
      : []),
    ...(params.citationDigest !== undefined ? ["", `引用统计：${params.citationDigest}`] : []),
    ...(params.experimentPolicyLines !== undefined
      ? [
          ...params.experimentPolicyLines,
          "审稿口径：稿件中的具体实验数值只可能来自「已授权进入工作流」的范围或上述已确认研究输入事实；其余具体数值按实验支撑缺口如实报告。",
        ]
      : []),
    ...(params.publishedAssessmentLines !== undefined ? params.publishedAssessmentLines : []),
    ...(params.claimCheckLines ?? []),
    ...(policyLines.length > 0 ? ["", ...policyLines] : []),
    "",
    ...dependencyBlock,
    `===== 单元原文（${params.unit.file} · ${params.unit.heading} · ${params.unit.unitIndex}/${params.unit.unitCount}，完整无截断）=====`,
    params.unit.text,
  ].join("\n");
}

/** M14.1a P0-2：跨章一致性审查 prompt（各章短摘要；冲突 finding 必须带双位置） */
export function buildWholePaperPrompt(params: { text: string; inputMode: "FULL_TEXT" | "GLOBAL_DIGEST"; language?: ManuscriptLanguage; isolation?: { sessionLabel: string }; maxIssues?: number; reviewPolicy?: ReviewPolicySnapshot | null }): string {
  const max = params.maxIssues ?? 8;
  // 发表目标审稿政策：active=false / 缺省 → null（下面两种语言的 prompt 逐字节不变）。active 时按稿件类型替换问题类别清单
  //（综述 / 学位论文不再套用研究论文的基线 / 消融口径），并附冻结目标与纪律条款
  const policy = renderWholePaperPolicy(params.reviewPolicy ?? null, params.language === "en" ? "en" : "zh");
  if (params.language === "en") {
    return [
      "You are a senior reviewer for this paper's venue. Section-level reviewers have already checked local details (equations, numbers, citations, wording).",
      params.inputMode === "FULL_TEXT"
        ? "Below is the COMPLETE paper text. Judge the paper as a whole."
        : "Below are per-section DIGESTS (the full text did not fit). You have NOT read the full paper: only report issues the digests clearly support.",
      "",
      `Report at most ${max} paper-level weaknesses a strong reviewer would raise, most important first. Only these kinds:`,
      ...(policy !== null
        ? policy.kinds
        : [
            "- the research question or claimed contribution is unclear, overstated, or not supported by the evidence presented;",
            "- missing comparison with a specific strong or recent baseline / prior method (name it if you can);",
            "- experimental adequacy: missing ablations, datasets, settings, variance / significance, or scale that the claims require;",
            "- the argument does not close: conclusions or abstract claim more than the experiments show, or sections contradict each other.",
          ]),
      ...(policy !== null ? policy.extra : []),
      "Do NOT report typos, notation, formatting, single-number mismatches, or citation formatting. Be specific to THIS paper: name the claim, table, experiment or baseline; generic advice is not acceptable.",
      "If you cite text, \"quote\" must be copied verbatim from the paper (12-200 characters); leave it empty for absence-type issues.",
      ...(params.isolation !== undefined ? ["Use only the text in this message; do not read workspace files or rely on other conversations."] : []),
      "",
      "Output exactly one JSON object (no Markdown fences):",
      "{",
      '  "summary": "overall assessment in <= 60 words",',
      '  "issues": [{"category": "academic", "severity": "major|minor", "section": "most relevant section title or \'Whole paper\'",',
      '    "description": "specific weakness", "reason": "why it matters for the paper\'s claims", "suggestedAction": "what the authors should do",',
      policy !== null
        ? '    "quote": "verbatim excerpt or empty", "policyDimension": "kind id", "blocking": false}]'
        : '    "quote": "verbatim excerpt or empty", "blocking": false}]',
      "}",
      "",
      params.inputMode === "FULL_TEXT" ? "===== PAPER =====" : "===== SECTION DIGESTS =====",
      params.text,
    ].join("\n");
  }
  return [
    "你是该论文目标期刊 / 会议的资深审稿人。章节审稿人已经检查了局部细节（公式、数值、引用、措辞）。",
    params.inputMode === "FULL_TEXT" ? "下面是论文完整正文，请从整篇论文角度判断。" : "下面是各章摘要（全文超出长度上限）。你没有通读全文：只报告摘要明确支持的问题。",
    "",
    `最多报告 ${max} 条整稿层面的主要问题，按重要性排序，只限以下几类：`,
    ...(policy !== null
      ? policy.kinds
      : [
          "- 研究问题或声称的贡献不清楚、夸大，或没有被文中证据支持；",
          "- 缺少与具体的强基线 / 最新方法的比较（能点名就点名）；",
          "- 实验充分性：论断所需的消融、数据集、设置、方差 / 显著性或规模缺失；",
          "- 论证不闭合：摘要或结论的论断超出实验所示，或章节之间相互矛盾。",
        ]),
    ...(policy !== null ? policy.extra : []),
    "不要报告错别字、符号、格式、单个数值不符、引用格式。必须针对本文：点名具体论断、表格、实验或基线；泛泛建议不可接受。",
    "如引用原文，quote 必须逐字摘自论文（12–200 字）；缺失类问题 quote 留空。",
    ...(params.isolation !== undefined ? ["本次审查只依据本消息给出的文本；不要读取工作区文件，也不要依赖其他对话的记忆。"] : []),
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    "{",
    '  "summary": "总体评价（80 字内）",',
    '  "issues": [{"category": "academic", "severity": "major|minor", "section": "最相关章节标题或「全文」",',
    '    "description": "具体问题", "reason": "为什么影响论文论断", "suggestedAction": "作者应当做什么",',
    policy !== null
      ? '    "quote": "逐字摘录或留空", "policyDimension": "类别 id", "blocking": false}]'
      : '    "quote": "逐字摘录或留空", "blocking": false}]',
    "}",
    "",
    params.inputMode === "FULL_TEXT" ? "===== 论文全文 =====" : "===== 各章摘要 =====",
    params.text,
  ].join("\n");
}

function buildCrossChapterPrompt(params: {
  chapters: ReadonlyArray<{ heading: string; file: string; digest: string }>;
  experimentPolicyLines?: string[];
  language?: ManuscriptLanguage;
  neutralityPolicy?: boolean;
  publishedAssessmentLines?: string[];
  isolation?: { sessionLabel: string };
}): string {
  return [
    "你是一名学术审稿人（Reviewer）。请检查这篇长论文各章节之间的**一致性问题**。",
    "",
    "只报告跨章（至少两章）问题，例如：",
    "- 第三章的符号记号与第五章不一致；",
    "- 第二章的方法定义与第四章的实现描述矛盾；",
    "- 不同章节引用同一实验结果但数值不同；",
    "- 各章对同一贡献的表述不一致。",
    "",
    "纪律：",
    "1. 只报告能在摘要中定位依据的冲突；证据不足时不要报。",
    "2. 每条 issue 的 section 填冲突的**主**章节（标题或文件名），relatedSections 数组填**对端**章节（至少 1 个）。没有对端位置的不算跨章问题，不要报。",
    "3. 这些冲突是**待核验**发现：不要建议直接改写任何一侧；suggestedAction 给核验步骤（如「核对两处数值，以实验记录为准」）。",
    ...(params.neutralityPolicy === true ? [REVIEW_NEUTRALITY_CLAUSE] : []),
    ...(params.isolation !== undefined ? ["本次审查只依据本消息给出的各章摘要；不要读取工作区文件，也不要依赖其他对话的记忆。"] : []),
    ...(params.experimentPolicyLines !== undefined
      ? [
          "4. 多章复述同一已确认研究输入事实（数值一致）不是冲突，不要报；只有数值 / 口径不一致才报。",
          ...params.experimentPolicyLines,
        ]
      : []),
    ...(params.publishedAssessmentLines !== undefined ? params.publishedAssessmentLines : []),
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    "{",
    '  "summary": "跨章一致性总体评价（80 字内）",',
    '  "issues": [{"category": "academic", "severity": "major|minor",',
    '    "section": "主章节标题", "relatedSections": ["对端章节标题"],',
    '    "description": "冲突描述（含两侧的关键表述/数值）",',
    params.publishedAssessmentLines !== undefined
      ? '    "suggestedAction": "核验步骤", "verification": "VERIFIED_IN_TEXT|AUTHOR_CHECK_REQUIRED|EXTERNAL_DATA_REQUIRED", "blocking": false}]'
      : '    "suggestedAction": "核验步骤", "blocking": false}]',
    "}",
    "",
    "===== 各章摘要 =====",
    ...params.chapters.flatMap((chapter) => [
      `--- ${chapter.heading}（${chapter.file}）---`,
      chapter.digest,
    ]),
  ].join("\n");
}
