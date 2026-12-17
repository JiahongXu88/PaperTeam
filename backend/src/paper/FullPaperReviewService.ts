/**
 * FullPaperReviewService（M15.12 B2）：全文级 Goal–Method–Claim–Evidence 审查 pass。
 *
 * 背景（M15.11 结论）：分节审阅与 one-shot 全文审稿的共同盲区 = 整稿级 meta 批评
 * （目标-方法错位、claim-evidence 支撑不足、过度声称 vs 实际交付范围）——这类判断
 * 需要跨节综合；分节上下文（导航 ≤3000 字符）与单次全文调用都难以稳定做出。
 *
 * 机制：两次有界调用，判断可追溯到真实被审文本：
 *   1. extract（scope review/fullpaper/extract）：论文概览 + 全节导航摘要索引（放宽带宽，
 *      带论文印刷的节号）+ 关键节全文（按角色选：引言 / 结论 / 贡献 / 讨论与局限，中英文
 *      都认；关键节带下级节；逐节与总量预算，截断 / 未纳入都登记）→ 论证结构 JSON
 *      （研究目标/任务/贡献声称/方法模块/关键 claims/证据映射，带 sectionId 锚）。
 *   2. critique（scope review/fullpaper/critique）：概览 + 论证图 + 被引用节全文
 *      （抽取输出提到的 sectionId 并集，按输出顺序，超限截断如实登记）+ 保底的关键节
 *      （抽取没有引用的引言 / 结论 / 局限等；与前者不重复）+ 既有分节 findings 摘要
 *      （去重聚焦，不重复报告）→ 全局 findings。
 *
 * 两次调用实际发了什么由纯函数 buildExtractPrompt / buildCritiquePrompt 组装
 * （buildFullPaperPrompts 是二者的合成入口）：服务、测试与离线重放走同一路径。
 *
 * 纪律（与 SectionReviewService 同源）：
 * - 每次调用一个短生命周期任务（独立 contextScope），不建长会话；
 * - 输出必须解析为结构化 findings（sectionId 必须存在于文档——createFinding 级
 *   provenance 硬约束）；解析失败/非法条目如实计数（dropped），不带病入报告；
 * - 证据不足写 INSUFFICIENT_EVIDENCE / AUTHOR_DECISION_REQUIRED 语义，不伪造论文内容；
 * - 未覆盖部分（索引/引用节截断）显式登记，绝不冒充全文已读。
 */

import { AgentRunFailedError } from "../errors.js";
import type { AgentRuntime } from "../runtime/types.js";
import {
  createFinding,
  FINDING_CATEGORIES,
  FINDING_SEVERITIES,
  severityRank,
  type FindingCategory,
  type FindingSeverity,
  type ReviewFinding,
} from "../review/finding.js";
import { descendantSectionIds, sectionSubtree, selectKeySections, type KeySection } from "./keySections.js";
import { buildSectionNumberIndex, printedNumberOf } from "./sectionNumbering.js";
import type { PaperDocument, PaperMap } from "./types.js";
import type { PaperStore } from "./PaperStore.js";

/** 概览（标题+摘要）截断 */
const OVERVIEW_MAX_CHARS = 2000;
/** 导航摘要索引：单条/总量截断（分节审阅为 400/3000——全局 pass 放宽以修复长文可见性偏倚） */
const INDEX_ENTRY_MAX_CHARS = 600;
const INDEX_TOTAL_MAX_CHARS = 12_000;
/** 关键节（引言 / 结论 / …）全文：单节截断 */
const KEY_SECTION_MAX_CHARS = 10_000;
/** 关键节合计上限（抽取调用）：按优先级装，装不下的登记为未纳入 */
const KEY_SECTIONS_TOTAL_MAX_CHARS = 30_000;
/** critique 调用：章节全文总量上限（被引用节 + 保底关键节） */
const REFERENCED_TOTAL_MAX_CHARS = 35_000;
/** critique 调用：保底关键节的合计上限——不超过批判预算的一半，给模型引用的证据节留出空间 */
const KEY_SECTION_CRITIQUE_MAX_CHARS = Math.floor(REFERENCED_TOTAL_MAX_CHARS / 2);
/** 剩余预算低于这个数就不再塞截断的残片 */
const MIN_USEFUL_CHARS = 200;
/** critique 调用：论证图回注上限 */
const EXTRACTION_MAX_CHARS = 8000;
/** critique 调用：分节 findings 摘要（条数×单条字符） */
const FINDINGS_DIGEST_MAX_ITEMS = 60;
const FINDINGS_DIGEST_ITEM_CHARS = 150;
/**
 * 解析失败的有界重试上限（含首次共 2 次调用）。M15.12 fam-cand-23 教训：
 * critique 长输出 JSON 解析失败当时只能离线人工修复——同输入重跑即成功
 * （瞬态格式漂移，非确定性截断）。重试是物理调用，如实计入 telemetry.calls。
 */
const PARSE_ATTEMPTS = 2;
/** 重试时附加的最小格式修复指令（只在上一次输出不可解析时出现） */
const FORMAT_REMINDER =
  "注意：上一次输出无法解析为 JSON。请严格输出单个 JSON 对象：不要代码围栏、不要 JSON 之外的任何文字，也不要在对象内部留注释。";

export interface FullPaperReviewServiceOptions {
  store: PaperStore;
  runtime: AgentRuntime;
  reviewerAgentId: string;
  /** 逐 run 执行超时覆盖（毫秒；缺省沿用 Runtime 默认） */
  runTimeoutMs?: number;
  now?: () => Date;
}

export interface FullPaperCoverageLedger {
  /** 导航索引：总节数 / 实际纳入数（截断或预算耗尽时 included < total） */
  indexEntriesTotal: number;
  indexEntriesIncluded: number;
  /** 进入抽取调用的关键节数 */
  keySectionsIncluded: number;
  /** 关键节明细（角色 / 纳入字符 / 是否截断；优先级序） */
  keySections?: Array<{ sectionId: string; role: KeySection["role"]; chars: number; truncated: boolean }>;
  /** 因关键节总预算未进入抽取调用的关键节 */
  keySectionsOmitted?: string[];
  /** critique：抽取引用、且正文在批判调用里的节数（下级节正文已含在上级的块里也算） */
  referencedSections: number;
  /** critique：作为关键节保底补入、抽取没有引用的节数 */
  reservedKeySections?: number;
  /** critique：既没被抽取引用、又因保底预算未补入的关键节 */
  reservedKeySectionsOmitted?: string[];
  /** critique：实际纳入字符（含截断标记） */
  referencedChars: number;
  referencedTruncated: boolean;
  /** critique：因预算未纳入的被引用节 */
  referencedOmitted?: string[];
  /** 分节 findings 摘要：纳入条数 / 总条数 */
  findingsDigestIncluded: number;
  findingsDigestTotal: number;
}

export interface FullPaperReviewOutcome {
  findings: ReviewFinding[];
  /** 任一调用整体解析失败（两次尝试后仍失败才置 true；findings 可能为空） */
  extractParseFailed: boolean;
  critiqueParseFailed: boolean;
  /** 解析失败触发过重试（第一次失败、第二次成功时 false 失败标志 + true 重试标志） */
  extractRetried: boolean;
  critiqueRetried: boolean;
  /** 结构非法被丢弃的 finding 条数 */
  dropped: number;
  telemetry: { calls: number; failed: number; totalMs: number; approxPromptChars: number; outputChars: number };
  coverage: FullPaperCoverageLedger;
  /** extract 调用的解析结果（审计/复现用；不进入 findings） */
  extraction: unknown;
}

/** critique finding 候选（解析后、锚校验前；sectionId 为必填——provenance 硬约束） */
export interface ParsedFullPaperFinding {
  category: FindingCategory;
  severity: FindingSeverity;
  message: string;
  sectionId: string;
  claimText?: string;
  evidenceGap?: string;
  confidence?: "high" | "medium" | "low";
  suggestion?: string;
}

const VALID_CATEGORIES: ReadonlySet<string> = new Set(FINDING_CATEGORIES);
const VALID_SEVERITIES: ReadonlySet<string> = new Set(FINDING_SEVERITIES);
const VALID_CONFIDENCES = new Set(["high", "medium", "low"]);

function stripCodeFence(text: string): string {
  const fenced = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(text);
  return fenced !== null ? fenced[1] ?? text : text;
}

/** 宽容 JSON 提取（围栏/前后噪声；与 parseSectionFindingsOutput 同容忍度） */
function parseLenientJson(raw: string): unknown | undefined {
  const text = raw.trim();
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(stripCodeFence(text));
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) {
      return undefined;
    }
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

/** critique 输出 → finding 候选（纯函数；非法条目计入 dropped） */
export function parseFullPaperFindingsOutput(raw: string): {
  findings: ParsedFullPaperFinding[];
  dropped: number;
  parseFailed: boolean;
} {
  const parsed = parseLenientJson(raw);
  if (parsed === undefined) {
    return { findings: [], dropped: 0, parseFailed: true };
  }
  const container = parsed as { findings?: unknown };
  const list = Array.isArray(container?.findings) ? container.findings : undefined;
  if (list === undefined) {
    return { findings: [], dropped: 0, parseFailed: true };
  }
  const findings: ParsedFullPaperFinding[] = [];
  let dropped = 0;
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) {
      dropped += 1;
      continue;
    }
    const record = entry as Record<string, unknown>;
    const category = record["category"];
    const severity = record["severity"];
    const message = typeof record["message"] === "string" ? record["message"].trim() : "";
    const sectionId = typeof record["sectionId"] === "string" ? record["sectionId"].trim() : undefined;
    if (
      typeof category !== "string" ||
      !VALID_CATEGORIES.has(category) ||
      typeof severity !== "string" ||
      !VALID_SEVERITIES.has(severity) ||
      message === "" ||
      sectionId === undefined ||
      sectionId === ""
    ) {
      // sectionId 为 provenance 硬约束（createFinding 级）：缺失即整条非法
      dropped += 1;
      continue;
    }
    const confidence = record["confidence"];
    findings.push({
      category: category as FindingCategory,
      severity: severity as FindingSeverity,
      message: message.slice(0, 2000),
      sectionId: sectionId.slice(0, 64),
      ...(typeof record["claimText"] === "string" && record["claimText"].trim() !== ""
        ? { claimText: record["claimText"].trim().slice(0, 1000) }
        : {}),
      ...(typeof record["evidenceGap"] === "string" && record["evidenceGap"].trim() !== ""
        ? { evidenceGap: record["evidenceGap"].trim().slice(0, 1000) }
        : {}),
      ...(typeof confidence === "string" && VALID_CONFIDENCES.has(confidence)
        ? { confidence: confidence as "high" | "medium" | "low" }
        : {}),
      ...(typeof record["suggestion"] === "string" && record["suggestion"].trim() !== ""
        ? { suggestion: record["suggestion"].trim().slice(0, 1000) }
        : {}),
    });
  }
  return { findings, dropped, parseFailed: false };
}

/** 从抽取输出中收集被引用的 sectionId（确定性：字段值以 sec 开头） */
export function collectReferencedSectionIds(extraction: unknown): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const match = /^(sec\d+)$/i.exec(value.trim());
      if (match !== null) {
        found.push(match[1]!.toUpperCase());
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value as Record<string, unknown>)) {
        visit(item);
      }
    }
  };
  visit(extraction);
  return Array.from(new Set(found));
}

const EXTRACT_INSTRUCTION = [
  "你是论文审稿助手。先只做客观抽取（不评价、不建议）：从下面给出的材料中提取论文自身的论证结构。",
  "材料包含：论文概览、全部章节的导航摘要索引、以及关键章节（引言 / 结论 / 贡献 / 局限等）的全文；标明「已截断」的章节只给出了开头部分。",
  "输出一个 JSON 对象（不要代码围栏、不要多余文字），字段：",
  '{"research_goal": "论文声称的研究目标/要解决的问题（尽量贴近作者原话）",',
  ' "task_definition": "论文实际使用的评测任务",',
  ' "claimed_contributions": ["各条贡献声称（简短转述）"],',
  ' "method_modules": [{"name": "方法模块名", "claimed_mechanism": "论文声称其起作用的机制", "sectionId": "所在章节 id"}],',
  ' "key_claims": [{"claim": "结果/性能/适用性声称", "where": "声称位置（引用或定位）", "sectionId": "所在章节 id"}],',
  ' "evidence_map": [{"claim": "对应声称", "evidence": "论文提供的实验/基线/消融/数据集/指标（或 none stated）", "sectionId": "证据所在章节 id"}]}',
  "只写材料中明确陈述的内容；材料未覆盖的部分不要臆造；sectionId 用导航索引给出的章节 id（如 SEC03），无法确定时省略该字段。",
  "导航索引里的「节号 N」是论文印刷的节号，与章节 id 是两套编号，不是位置对应关系；输出一律使用章节 id。",
].join("\n");

const CRITIQUE_INSTRUCTION = [
  "你是论文审稿 Agent。基于下面给出的材料做全文级（跨章节）学术审查。",
  "材料包含：论文概览、第一步抽取的论证结构（EXTRACTION）、被引用章节的全文（REFERENCED SECTIONS）、关键章节全文（KEY SECTIONS：引言 / 结论 / 局限等；抽取没有引用的章节，已在前者出现的不重复）、以及既有分节审阅已报告的问题摘要（EXISTING SECTION FINDINGS）。",
  "聚焦以下全局问题（分节审阅难以覆盖的整稿级判断）：",
  "1. 目标-方法-任务一致性：论文声称的研究目标与评测任务是否一致；提出的方法是否真正针对该目标，论证是否循环或跳步；",
  "2. claim-evidence 支撑：摘要/引言/结论中的关键声称是否被实验对照、消融、数据集、指标充分支撑；证据是否真的回答了研究问题；",
  "3. 过度声称：声称的适用范围/性能是否超出实际交付与实验覆盖；",
  "4. 跨节矛盾：不同章节的声称或与报告结果之间的不一致。",
  "规则：",
  "- 只报告能在材料中定位的问题；每条 finding 给出 sectionId（问题锚定的章节，优先用声称所在章节）；无法核验的内容在 message 中明确写「无法核验」；",
  "- 稿件材料不足以判断某点时，在该条 message 中写 INSUFFICIENT_EVIDENCE 并说明缺什么，不要臆断；需要作者决策的写 AUTHOR_DECISION_REQUIRED；",
  "- 不要重复 EXISTING SECTION FINDINGS 已覆盖的具体问题（可做跨节综合后引用性地上位概括）；不要报告纯排版/错字问题；",
  "- 不发明材料中不存在的引用或事实；不得建议伪造实验——缺实验就是 evidence gap。",
  "输出一个 JSON 对象（不要代码围栏、不要多余文字）：",
  '{"findings": [{"category": "fact|academic|style|citation|consistency|visual", "severity": "critical|major|minor|info",',
  ' "sectionId": "SEC01", "claimText": "相关原文论断（可空）", "message": "问题描述（中文，1-3 句，具体可定位）",',
  ' "evidenceGap": "缺失/不足的证据（可空）", "confidence": "high|medium|low", "suggestion": "建议作者做什么（可空）"}]}',
  '按严重程度从高到低排序；没有可报告的全局问题输出 {"findings": []}。',
].join("\n");

// ---- 事实源组装（纯函数；服务 / 测试 / 离线重放同一路径）----

/** 概览：标题 + 摘要（截断如实标注） */
function buildOverview(map: Pick<PaperMap, "documentTitle" | "abstract">): string {
  const parts: string[] = [];
  if (map.documentTitle !== undefined) {
    parts.push(`标题：${map.documentTitle}`);
  }
  if (map.abstract !== undefined && map.abstract !== "") {
    parts.push(`摘要：${map.abstract.slice(0, OVERVIEW_MAX_CHARS)}${map.abstract.length > OVERVIEW_MAX_CHARS ? "…（概览摘要截断）" : ""}`);
  }
  return parts.join("\n");
}

/** 导航摘要索引：每节一行，标题不带节号的章节括号里给出论文印刷的节号 */
function buildSectionIndex(map: PaperMap, document: Pick<PaperDocument, "sections" | "chunks">): { text: string; included: number } {
  const numbers = buildSectionNumberIndex(map.sections, document.chunks);
  const lines: string[] = [];
  let chars = 0;
  let included = 0;
  let numbered = 0;
  for (const entry of map.sections) {
    const summary = entry.summary;
    const summaryText = summary !== undefined && summary.status === "ok" && summary.summary ? summary.summary : "（摘要未生成）";
    const printed = printedNumberOf(entry, numbers);
    if (printed !== undefined) {
      numbered += 1;
    }
    const line = `- ${entry.sectionId} ${entry.title}（p${entry.pageStart}-${entry.pageEnd}${printed !== undefined ? `；节号 ${printed}` : ""}）：${summaryText}`.slice(
      0,
      INDEX_ENTRY_MAX_CHARS,
    );
    if (chars + line.length > INDEX_TOTAL_MAX_CHARS) {
      break;
    }
    lines.push(line);
    chars += line.length;
    included += 1;
  }
  if (numbered > 0) {
    lines.push("（「节号 N」是论文印刷的节号，与章节 id（SECxx）是两套编号；不是位置对应关系）");
  }
  return { text: lines.join("\n"), included };
}

interface KeySectionBlock {
  section: KeySection;
  header: string;
  text: string;
  truncated: boolean;
}

/** 章节块标题：完整 →「全文」；带下级节 / 截断时在括号里说明 */
function sectionHeader(sectionId: string, title: string, descendantIds: readonly string[], truncatedChars?: number): string {
  const notes = [
    ...(descendantIds.length > 0 ? [`含下级节 ${descendantIds.join("、")}`] : []),
    ...(truncatedChars !== undefined ? [`前 ${truncatedChars} 字，已截断`] : []),
  ];
  return `【${sectionId} ${title} 全文${notes.length > 0 ? `（${notes.join("；")}）` : ""}】`;
}

/**
 * 关键节块（抽取调用与批判调用的保底共用）：单节上限 + 合计上限，按优先级装；
 * 装不下的返回在 omitted 里（不静默丢弃）。
 */
function renderKeySectionBlocks(
  document: PaperDocument,
  selected: readonly KeySection[],
  totalCap: number,
  stage: "extract" | "critique",
): { blocks: KeySectionBlock[]; omitted: KeySection[] } {
  const blocks: KeySectionBlock[] = [];
  const omitted: KeySection[] = [];
  let used = 0;
  for (const section of selected) {
    const { text: full, descendantIds } = sectionSubtree(document, section.sectionId);
    const perSection = section.role === "abstract" ? OVERVIEW_MAX_CHARS : KEY_SECTION_MAX_CHARS;
    const available = Math.min(perSection, totalCap - used);
    // 没有正文、或剩余预算连残片都放不下 → 不纳入（登记）；短章节本身不受影响
    if (full.length === 0 || available < MIN_USEFUL_CHARS) {
      omitted.push(section);
      continue;
    }
    const chars = Math.min(full.length, available);
    const truncated = chars < full.length;
    const cutBySectionCap = truncated && chars >= perSection;
    const marker =
      !truncated ? "" : cutBySectionCap ? `\n…（关键节截断：单节预算 ${perSection} 字）` : stage === "extract" ? "\n…（关键节截断：关键节总预算已用尽）" : "\n…（关键节截断：批判调用的关键节预算已用尽）";
    const text = `${full.slice(0, chars)}${marker}`;
    blocks.push({
      section,
      header: sectionHeader(section.sectionId, section.title, descendantIds, truncated ? chars : undefined),
      text,
      truncated,
    });
    used += text.length;
  }
  return { blocks, omitted };
}

export interface KeySectionPlan {
  /** 选中的关键节（优先级序：引言 / 摘要 / 结论 / 贡献 / 讨论与局限） */
  selected: KeySection[];
  /** 进入抽取调用的块 */
  blocks: KeySectionBlock[];
  /** 因总预算未进入抽取调用的关键节 */
  omitted: KeySection[];
}

function planKeySections(document: PaperDocument, map: Pick<PaperMap, "abstract">): KeySectionPlan {
  const selected = selectKeySections(document, map);
  const { blocks, omitted } = renderKeySectionBlocks(document, selected, KEY_SECTIONS_TOTAL_MAX_CHARS, "extract");
  return { selected, blocks, omitted };
}

export interface ExtractPromptBuild {
  prompt: string;
  keyPlan: KeySectionPlan;
  indexIncluded: number;
}

/** 抽取调用的 prompt（概览 + 导航索引 + 关键节全文） */
export function buildExtractPrompt(document: PaperDocument, map: PaperMap): ExtractPromptBuild {
  const overview = buildOverview(map);
  const sectionIndex = buildSectionIndex(map, document);
  const keyPlan = planKeySections(document, map);
  const keyBlocks = keyPlan.blocks.map((block) => `${block.header}\n${block.text}`);
  if (keyPlan.omitted.length > 0) {
    keyBlocks.push(
      `（关键节未纳入：${keyPlan.omitted.map((section) => `${section.sectionId} ${section.title}`).join("、")}——关键节总预算 ${KEY_SECTIONS_TOTAL_MAX_CHARS} 字已用尽）`,
    );
  }
  const prompt = [
    ...(overview !== "" ? [`【论文概览】\n${overview}`] : []),
    `【全文导航（全部章节摘要索引）】\n${sectionIndex.text}`,
    ...(keyBlocks.length > 0 ? [`【关键章节全文】\n${keyBlocks.join("\n\n")}`] : []),
    `【任务】\n${EXTRACT_INSTRUCTION}`,
  ].join("\n\n");
  return { prompt, keyPlan, indexIncluded: sectionIndex.included };
}

interface CritiqueBlock {
  header: string;
  text: string;
  truncated: boolean;
  /** 这个块里已包含正文的章节（自己 + 下级节） */
  covered: ReadonlySet<string>;
}

export interface CritiquePromptInput {
  document: PaperDocument;
  map: PaperMap;
  sectionFindings: readonly ReviewFinding[];
  /** 抽取调用的解析结果；undefined = 没有可用输出（解析失败 → 关键节全文确定性回退） */
  extraction: unknown;
  keyPlan: KeySectionPlan;
  indexIncluded: number;
}

/**
 * 批判调用的 prompt 与覆盖台账。
 *   1. 保底：抽取没有引用的关键节（优先级序，合计不超过批判预算的一半）；
 *   2. 抽取引用的节（输出顺序）：正文已在别的块里（含下级节）的不重复发送，但计入已覆盖；
 *      预算不够的登记在 referencedOmitted。
 * 抽取没有可用输出时，引用节 = 全部关键节（确定性回退），走第 2 步的全额预算。
 */
export function buildCritiquePrompt(input: CritiquePromptInput): { prompt: string; coverage: FullPaperCoverageLedger } {
  const { document, map } = input;
  const fallback = input.extraction === undefined;
  const referencedIds = fallback ? input.keyPlan.selected.map((section) => section.sectionId) : collectReferencedSectionIds(input.extraction);
  const entryOf = new Map(map.sections.map((entry) => [entry.sectionId, entry]));
  const coverOf = (sectionId: string): ReadonlySet<string> =>
    new Set([sectionId, ...descendantSectionIds(document.sections, sectionId)]);
  const referenced: CritiqueBlock[] = [];
  const reserved: CritiqueBlock[] = [];
  const referencedOmitted: string[] = [];
  let referencedCovered = 0;
  let referencedTruncated = false;
  let used = 0;
  let reservedOmitted: string[] = [];

  if (!fallback) {
    // 1) 保底关键节：只补抽取没有引用的
    const rendered = renderKeySectionBlocks(
      document,
      input.keyPlan.selected.filter((section) => !referencedIds.includes(section.sectionId)),
      KEY_SECTION_CRITIQUE_MAX_CHARS,
      "critique",
    );
    for (const block of rendered.blocks) {
      reserved.push({ header: block.header, text: block.text, truncated: block.truncated, covered: coverOf(block.section.sectionId) });
      used += block.text.length;
    }
    reservedOmitted = rendered.omitted.map((section) => section.sectionId);
  }

  // 2) 抽取引用的节
  for (const sectionId of referencedIds) {
    const entry = entryOf.get(sectionId);
    if (entry === undefined) {
      continue; // 抽取给了不存在的章节 id：锚校验时同样会被丢弃
    }
    if ([...referenced, ...reserved].some((block) => block.covered.has(sectionId))) {
      referencedCovered += 1;
      continue;
    }
    const { text: full, descendantIds } = sectionSubtree(document, sectionId);
    const remaining = REFERENCED_TOTAL_MAX_CHARS - used;
    // 没有正文、或剩余预算连残片都放不下 → 未纳入（登记）；短章节本身不受影响
    if (full.length === 0 || remaining < MIN_USEFUL_CHARS) {
      referencedOmitted.push(sectionId);
      continue;
    }
    const chars = Math.min(full.length, remaining);
    const truncated = chars < full.length;
    const text = truncated ? `${full.slice(0, chars)}\n…（章节截断：批判调用预算已用尽）` : full;
    referenced.push({ header: sectionHeader(sectionId, entry.title, descendantIds, truncated ? chars : undefined), text, truncated, covered: coverOf(sectionId) });
    used += text.length;
    referencedCovered += 1;
    referencedTruncated = referencedTruncated || truncated;
  }

  const extractionJson = fallback ? "" : JSON.stringify(input.extraction).slice(0, EXTRACTION_MAX_CHARS);
  const orderedFindings = [...input.sectionFindings].sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity) || a.findingId.localeCompare(b.findingId),
  );
  const digestTotal = orderedFindings.length;
  const digest = orderedFindings
    .slice(0, FINDINGS_DIGEST_MAX_ITEMS)
    .map((finding) => `- [${finding.severity}/${finding.category}] ${finding.message.replace(/\s+/g, " ")}`.slice(0, FINDINGS_DIGEST_ITEM_CHARS))
    .join("\n");
  const digestIncluded = Math.min(digestTotal, FINDINGS_DIGEST_MAX_ITEMS);

  const budgetNotes: string[] = [];
  if (referencedOmitted.length > 0) {
    budgetNotes.push(`（另有 ${referencedOmitted.length} 个被引用章节因批判调用预算未纳入：${referencedOmitted.join("、")}；这些章节的内容不在材料里）`);
  }
  if (reservedOmitted.length > 0) {
    budgetNotes.push(`（关键节 ${reservedOmitted.join("、")} 既未被抽取引用、也因预算未补入；这些章节只有导航摘要）`);
  }
  const prompt = [
    ...(buildOverview(map) !== "" ? [`【论文概览】\n${buildOverview(map)}`] : []),
    ...(extractionJson !== "" ? [`【EXTRACTION（第一步抽取的论证结构）】\n${extractionJson}`] : []),
    ...(referenced.length > 0 ? [`【REFERENCED SECTIONS（被引用章节全文）】\n${referenced.map((block) => `${block.header}\n${block.text}`).join("\n\n")}`] : []),
    ...(reserved.length > 0
      ? [`【KEY SECTIONS（关键章节全文：抽取没有引用的引言 / 结论 / 局限等）】\n${reserved.map((block) => `${block.header}\n${block.text}`).join("\n\n")}`]
      : []),
    ...budgetNotes,
    ...(digest !== "" ? [`【EXISTING SECTION FINDINGS（分节审阅已报告问题摘要，仅去重参考）】\n${digest}`] : []),
    `【任务】\n${CRITIQUE_INSTRUCTION}`,
  ].join("\n\n");

  return {
    prompt,
    coverage: {
      indexEntriesTotal: map.sections.length,
      indexEntriesIncluded: input.indexIncluded,
      keySectionsIncluded: input.keyPlan.blocks.length,
      keySections: input.keyPlan.blocks.map((block) => ({
        sectionId: block.section.sectionId,
        role: block.section.role,
        chars: block.text.length,
        truncated: block.truncated,
      })),
      keySectionsOmitted: input.keyPlan.omitted.map((section) => section.sectionId),
      referencedSections: referencedCovered,
      reservedKeySections: reserved.length,
      reservedKeySectionsOmitted: reservedOmitted,
      referencedChars: used,
      referencedTruncated,
      referencedOmitted,
      findingsDigestIncluded: digestIncluded,
      findingsDigestTotal: digestTotal,
    },
  };
}

export interface FullPaperPromptInput {
  document: PaperDocument;
  map: PaperMap;
  sectionFindings: readonly ReviewFinding[];
  /** 抽取调用的解析结果；省略 = 没有可用输出 */
  extraction?: unknown;
}

/**
 * 两次调用的 prompt 与覆盖台账（不调用模型）。给定抽取输出即可离线复现批判调用的输入。
 */
export function buildFullPaperPrompts(input: FullPaperPromptInput): { extractPrompt: string; critiquePrompt: string; coverage: FullPaperCoverageLedger } {
  const extract = buildExtractPrompt(input.document, input.map);
  const critique = buildCritiquePrompt({
    document: input.document,
    map: input.map,
    sectionFindings: input.sectionFindings,
    extraction: input.extraction,
    keyPlan: extract.keyPlan,
    indexIncluded: extract.indexIncluded,
  });
  return { extractPrompt: extract.prompt, critiquePrompt: critique.prompt, coverage: critique.coverage };
}

/** 全文级 pass：两步调用 → 全局 ReviewFinding[] */
export class FullPaperReviewService {
  private readonly store: PaperStore;
  private readonly runtime: AgentRuntime;
  private readonly reviewerAgentId: string;
  private readonly now: () => Date;
  private readonly timeoutOverride: { timeoutMs: number } | Record<string, never>;

  constructor(options: FullPaperReviewServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.reviewerAgentId = options.reviewerAgentId;
    this.now = options.now ?? (() => new Date());
    this.timeoutOverride = options.runTimeoutMs !== undefined ? { timeoutMs: options.runTimeoutMs } : {};
  }

  async reviewFullPaper(input: {
    projectId: string;
    runId: string;
    /** 既有分节审阅 findings（摘要注入 critique，聚焦去重） */
    sectionFindings: readonly ReviewFinding[];
    signal?: AbortSignal;
  }): Promise<FullPaperReviewOutcome> {
    const document = await this.store.loadDocument(input.projectId);
    const map = await this.store.loadMap(input.projectId);
    if (document === null || map === null) {
      throw new AgentRunFailedError("尚未构建 PaperMap（先完成 paper.ensure）");
    }

    // ---- Call 1：论证结构抽取（解析失败有界重试 1 次） ----
    const telemetry = { calls: 0, failed: 0, totalMs: 0, approxPromptChars: 0, outputChars: 0 };
    const callAgent = async (args: { prompt: string; contextScope: string; pass: string }): Promise<string> => {
      const prompt = args.prompt;
      telemetry.calls += 1;
      telemetry.approxPromptChars += prompt.length;
      const startedAt = Date.now();
      const task = await this.runtime.runAgent({
        agentId: this.reviewerAgentId,
        ...this.timeoutOverride,
        projectId: input.projectId,
        contextScope: args.contextScope,
        task: prompt,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        metadata: { role: "reviewer", pass: args.pass },
      });
      const output = task.status === "completed" ? task.output ?? "" : "";
      telemetry.totalMs += Date.now() - startedAt;
      telemetry.outputChars += output.length;
      if (output.trim() === "") {
        telemetry.failed += 1;
      }
      return output;
    };

    const extractPrompt = buildExtractPrompt(document, map);
    const extractOutcome = await this.withParseRetry(
      (retry) =>
        callAgent({
          prompt: retry ? `${extractPrompt.prompt}\n\n${FORMAT_REMINDER}` : extractPrompt.prompt,
          contextScope: "review/fullpaper/extract",
          pass: "fullpaper-extract",
        }),
      (output) => parseLenientJson(output),
    );
    const extraction = extractOutcome.value;
    const extractParseFailed = extractOutcome.parseFailed;

    // ---- Call 2：全局批判（被引用节全文 + 保底关键节 + 分节 findings 摘要） ----
    const critiquePrompt = buildCritiquePrompt({
      document,
      map,
      sectionFindings: input.sectionFindings,
      extraction,
      keyPlan: extractPrompt.keyPlan,
      indexIncluded: extractPrompt.indexIncluded,
    });
    const critiqueOutcome = await this.withParseRetry(
      (retry) =>
        callAgent({
          prompt: retry ? `${critiquePrompt.prompt}\n\n${FORMAT_REMINDER}` : critiquePrompt.prompt,
          contextScope: "review/fullpaper/critique",
          pass: "fullpaper-critique",
        }),
      (output) => {
        const parsed = parseFullPaperFindingsOutput(output);
        return parsed.parseFailed ? undefined : parsed;
      },
    );
    const parsed = critiqueOutcome.value ?? { findings: [], dropped: 0, parseFailed: true };

    const validSectionIds = new Set(map.sections.map((entry) => entry.sectionId));
    const findings: ReviewFinding[] = [];
    let dropped = parsed.dropped;
    const timestamp = this.now().toISOString();
    for (const candidate of parsed.findings) {
      if (!validSectionIds.has(candidate.sectionId)) {
        // provenance 锚校验：sectionId 不存在于文档 → 整条丢弃（如实计数）
        dropped += 1;
        continue;
      }
      const base = createFinding({
        findingId: `f-${input.runId}-fullpaper-${findings.length + 1}`.toLowerCase(),
        category: candidate.category,
        severity: candidate.severity,
        message: candidate.message,
        source: "fullpaper-review",
        now: timestamp,
        sectionId: candidate.sectionId,
        ...(candidate.claimText !== undefined ? { claimText: candidate.claimText } : {}),
        ...(candidate.suggestion !== undefined ? { suggestion: candidate.suggestion } : {}),
      });
      findings.push({
        ...base,
        ...(candidate.evidenceGap !== undefined ? { evidenceGap: candidate.evidenceGap } : {}),
        ...(candidate.confidence !== undefined ? { confidence: candidate.confidence } : {}),
      });
    }

    return {
      findings,
      extractParseFailed,
      critiqueParseFailed: parsed.parseFailed,
      extractRetried: extractOutcome.retried,
      critiqueRetried: critiqueOutcome.retried,
      dropped,
      telemetry,
      coverage: critiquePrompt.coverage,
      extraction,
    };
  }

  /**
   * 解析失败的有界重试（PARSE_ATTEMPTS=2）：第一次输出不可解析（含 agent
   * 失败/空输出）→ 同输入 + FORMAT_REMINDER 再试一次；两次都失败才置
   * parseFailed（如实降级，绝不把失败静默记为成功）。取消信号经 runAgent
   * 自然上抛（不吞）。每次调用都是物理调用（由 callAgent 计入 telemetry）。
   */
  private async withParseRetry<T>(
    call: (retryAttempt: boolean) => Promise<string>,
    parse: (output: string) => T | undefined,
  ): Promise<{ value: T | undefined; parseFailed: boolean; retried: boolean }> {
    let retried = false;
    for (let attempt = 1; attempt <= PARSE_ATTEMPTS; attempt += 1) {
      const isRetry = attempt > 1;
      const value = parse(await call(isRetry));
      if (value !== undefined) {
        return { value, parseFailed: false, retried: isRetry || retried };
      }
      retried = retried || isRetry;
    }
    return { value: undefined, parseFailed: true, retried };
  }
}
