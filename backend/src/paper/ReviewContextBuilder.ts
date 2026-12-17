/**
 * ReviewContextBuilder：section review 的受控上下文组装。
 *
 * 给任何 section review 任务组装且仅组装：
 *   1. 论文概览（标题 + 摘要，截断）
 *   2. 全文导航（每个章节的 id / 标题 / 层级 / 页范围 / 字数必列；摘要只在显式预算内，
 *      被省略 / 截断的摘要如实标注——绝不静默丢章节、绝不静默截断；绝不包含其他 section 全文）
 *   3. 跨章节引用材料（当前章节提到的、位于其他章节的表 / 图 / 式 / 节：题注 + 表行 / 公式文本 /
 *      节摘要或开头摘录，逐项与总量都有硬预算；优先用 chunk.units 的版面角色，无 units 时退回文本正则）
 *   4. 术语定义（其他章节中对本节所用术语的定义句，有界条数）
 *   5. 当前 section 的完整 chunks
 *   6. 相关引用记录（可选注入；状态带解释——字段差异 / 检索覆盖 / 未完成 ≠ 未找到）
 *   7. 审阅要求（skill 名称 / 指令）
 *
 * 每次构建都从磁盘事实源（parsed 产物 + paper-map）重新组装——
 * Runtime Session 删除后 context 完全可重建；同一 section 重建结果确定。
 * budget 显式分项，可估算、可审计；ledger 记录各部分实际字数、预算、截断 / 省略与检索失败。
 * 全程零模型调用（front-matter 合成章节没有摘要，用固定描述列出）。
 */

import type { ProjectStore } from "../project/ProjectStore.js";
import { BusinessError } from "../errors.js";
import { containsTerm, sentenceAt } from "../review/claimAuditText.js";
import type { PaperChunk } from "./types.js";
import type { PaperStore } from "./PaperStore.js";
import { titleLanguageNote } from "../citation/titleLanguage.js";
import { buildSectionNumberIndex, printedNumberOf, resolveSectionNumber, type SectionNumberIndex } from "./sectionNumbering.js";

/**
 * 各部分预算（字符）——超限截断 / 省略并在 ledger 中如实反映。
 * 导航的 id / 标题 / 层级 / 页范围 / 字数永远全列，预算只约束摘要部分。
 */
export const REVIEW_CONTEXT_BUDGET = {
  abstractChars: 1500,
  navigationSummaryChars: 3000,
  navigationPerSummaryChars: 400,
  crossReferenceItemChars: 1200,
  /** 「第 N 节」目标章节无可用摘要时的开头摘录上限 */
  sectionExcerptChars: 400,
  crossReferenceTotalChars: 6000,
  definitionItemChars: 320,
  definitionTotalChars: 2400,
  definitionMaxItems: 8,
  citationsTotalChars: 2500,
  citationEntryChars: 600,
} as const;

export interface CitationContextEntry {
  referenceId: string;
  rawText: string;
  status?: string;
  /** 以下均为 additive：只用于在上下文里解释状态（字段差异 / 检索覆盖 / 失败原因），不改变核验语义 */
  mismatches?: ReadonlyArray<{ field: string; expected?: string; actual?: string; note?: string; kind?: string }>;
  /** 题名的语言维度（v6；bilingual_verified 的 VERIFIED 条目也带，避免被当成题名不符） */
  titleLanguage?: { kind: string; aliases?: string[] };
  lookupCoverage?: {
    outcome: string;
    notFoundProviders?: number;
    erroredProviders?: number;
    rejectedProviders?: number;
    note: string;
  };
  attempts?: ReadonlyArray<{ provider: string; outcome: string }>;
  error?: string;
  probableFabrication?: boolean;
}

export type CrossReferenceKind = "table" | "figure" | "equation" | "section";

/** context ledger：一次组装的实际字数 / 预算 / 截断与省略 / 检索失败（additive，随 journal 持久化） */
export interface ReviewContextLedger {
  version: 1;
  budgets: {
    abstractChars: number;
    navigationSummaryChars: number;
    navigationPerSummaryChars: number;
    crossReferenceItemChars: number;
    sectionExcerptChars: number;
    crossReferenceTotalChars: number;
    definitionItemChars: number;
    definitionTotalChars: number;
    definitionMaxItems: number;
    citationsTotalChars: number;
    citationEntryChars: number;
  };
  parts: {
    overviewChars: number;
    sectionChars: number;
    navigationChars: number;
    crossReferenceChars: number;
    definitionsChars: number;
    citationsChars: number;
    instructionChars: number;
    totalChars: number;
  };
  overview: { abstractTruncated: boolean };
  navigation: {
    sectionsTotal: number;
    sectionsListed: number;
    summariesIncluded: number;
    summariesTruncated: number;
    summariesOmitted: number;
    summaryBudgetExhausted: boolean;
    missingSummaries: number;
    frontMatterSections: number;
    /** 能确定印刷节号的章节数（additive；0 = 文档没有可识别的印刷节号） */
    sectionsNumbered?: number;
  };
  crossReference: {
    /** referenced：当前章节提到的全部目标；found = 在语料中定位到；inPrompt = 目标就在本次 prompt 的章节里 */
    referenced: Array<{
      kind: CrossReferenceKind;
      label: string;
      found: boolean;
      inPrompt?: boolean;
      /** 「第 N 节」未定位的原因：not_numbered = 论文的章节编号里没有这个节号；ambiguous = 同一节号对应多个章节 */
      reason?: "not_numbered" | "ambiguous";
    }>;
    included: Array<{
      kind: CrossReferenceKind;
      label: string;
      sectionId?: string;
      chunkId?: string;
      chars: number;
      truncated: boolean;
      /** 「第 N 节」目标是按位置推断的（章节标题没有编号） */
      inferred?: boolean;
    }>;
    omitted: Array<{ label: string; reason: string }>;
  };
  definitions: { candidates: number; included: number; omitted: number };
  citations: { total: number; included: number; omitted: number };
  /** 组装过程中的失败（目前只可能来自读取摘要 / 定位异常）——空数组 = 无失败 */
  failures: string[];
}

export interface SectionReviewContext {
  contextScope: string;
  sectionId: string;
  /** 本次调用覆盖的全部章节（单节路径 = [sectionId]；M15.13 批式 >1） */
  sectionIds: string[];
  sectionTitle: string;
  paperTitle: string | undefined;
  chunks: PaperChunk[];
  /** 组装后的完整 prompt（review task 的任务文本） */
  prompt: string;
  budget: {
    paperOverviewChars: number;
    sectionIndexChars: number;
    currentSectionChars: number;
    citationsChars: number;
    /** additive：跨章节引用材料 / 术语定义的实际字数 */
    crossReferenceChars: number;
    definitionsChars: number;
    totalChars: number;
  };
  /** additive：本次组装的 ledger（旧调用方手工构造的 context 可无此字段） */
  ledger?: ReviewContextLedger;
}

export interface ReviewContextBuilderOptions {
  projects: ProjectStore;
  store: PaperStore;
}

const NAVIGATION_HEADING = "【全文导航（其他章节摘要，不含全文）】";
const CROSS_REFERENCE_HEADING = "【跨章节引用材料（当前章节提到的表 / 图 / 式 / 节；有界摘录，不含全文）】";
const DEFINITIONS_HEADING = "【术语定义（来自其他章节；有界摘录）】";
const FRONT_MATTER_DESCRIPTION = "前置部分：题名 / 摘要 / 关键词（无章节摘要）";
const SUMMARY_OMITTED = "（摘要未纳入本次上下文：导航摘要预算已用尽）";
const SUMMARY_MISSING = "（摘要未生成）";
const LOCAL_UNVERIFIABLE_HINT = "需要时请按「局部无法验证」提出，不要断言缺失";

// ---- 跨章节引用：正文里的引用标记 ----

interface ReferenceMention {
  kind: CrossReferenceKind;
  number: string;
  label: string;
  index: number;
}

const REFERENCE_PATTERNS: Array<{ kind: CrossReferenceKind; regex: RegExp }> = [
  // 复合词里的「表」（列表 / 报表 / 课表 / 年表 / 时刻表 / 代表 / 表达 / 曲线表）不是图表引用
  { kind: "table", regex: /(?<![列报课年时代表达曲])表\s*(\d{1,3}(?:\.\d{1,2})?)/g },
  { kind: "table", regex: /\b(?:Table|TABLE|Tab\.?|TAB\.?)\s*(\d{1,3}(?:\.\d{1,2})?)(?!\d)(?!\.\d)/g },
  { kind: "figure", regex: /(?<![地试])图\s*(\d{1,3}(?:\.\d{1,2})?)/g },
  { kind: "figure", regex: /\b(?:Fig(?:ure)?s?\.?|FIG\.?)\s*(\d{1,3}(?:\.\d{1,2})?)(?!\d)(?!\.\d)/g },
  { kind: "equation", regex: /公式\s*[（(]?\s*(\d{1,3}(?:\.\d{1,2})?)\s*[）)]?/g },
  // 「方式 / 形式 / 格式 (N)」不是公式引用
  { kind: "equation", regex: /(?<![方形格模程公])式\s*[（(]?\s*(\d{1,3}(?:\.\d{1,2})?)\s*[）)]?/g },
  { kind: "equation", regex: /\b(?:Eq(?:uation|n)?\.?|EQ\.?)\s*[（(]\s*(\d{1,3}(?:\.\d{1,2})?)\s*[）)]/g },
  { kind: "section", regex: /第\s*(\d{1,2}(?:\.\d{1,2})?)\s*[节章]/g },
  { kind: "section", regex: /(?<![共前后各本该上下两几\d.])\s(\d{1,2}(?:\.\d{1,2})?)\s*节/g },
  { kind: "section", regex: /\bSections?\s+(\d{1,2}(?:\.\d{1,2})?)(?!\d)(?!\.\d)/g },
  { kind: "section", regex: /§\s*(\d{1,2}(?:\.\d{1,2})?)/g },
];

function referenceLabel(kind: CrossReferenceKind, number: string): string {
  switch (kind) {
    case "table":
      return `表 ${number}`;
    case "figure":
      return `图 ${number}`;
    case "equation":
      return `式 (${number})`;
    default:
      return `第 ${number} 节`;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 题注开头的正则（N 不得被更长编号续上：表 1 ≠ 表 1.2） */
function captionRegExp(kind: "table" | "figure", number: string): RegExp {
  const n = escapeRegExp(number);
  const tail = "(?![\\d])(?!\\.\\d)";
  return kind === "table"
    ? new RegExp(`^(?:表|Table|TABLE|Tab\\.?|TAB\\.?)\\s*${n}${tail}`)
    : new RegExp(`^(?:图|Fig(?:ure)?s?\\.?|FIG\\.?)\\s*${n}${tail}`, "i");
}

/** 公式编号在单元 / 行末尾：「… (3)」 */
function equationNumberRegExp(number: string): RegExp {
  return new RegExp(`[（(]\\s*${escapeRegExp(number)}\\s*[）)]\\s*$`);
}

/** 节标题的编号前缀：「3 实验与结果」「3.2 消融」「第 3 节 …」 */
function sectionTitleRegExp(number: string): RegExp {
  return new RegExp(`^(?:第\\s*)?${escapeRegExp(number)}(?:\\s|$|[、.．:：,，节章])`);
}

/** 当前章节文本里引用了哪些表 / 图 / 式 / 节（按首次出现排序，同一目标只记一次） */
export function findReferenceMentions(text: string): ReferenceMention[] {
  const mentions: ReferenceMention[] = [];
  const seen = new Set<string>();
  for (const pattern of REFERENCE_PATTERNS) {
    for (const match of text.matchAll(pattern.regex)) {
      const number = match[1];
      if (number === undefined) {
        continue;
      }
      const key = `${pattern.kind}:${number}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      mentions.push({ kind: pattern.kind, number, label: referenceLabel(pattern.kind, number), index: match.index ?? 0 });
    }
  }
  return mentions.sort((a, b) => a.index - b.index);
}

interface LocatedText {
  text: string;
  truncated: boolean;
}

function truncateWithMarker(text: string, maxChars: number, marker: string): LocatedText {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, maxChars)}\n…${marker}`, truncated: true };
}

interface ChunkExcerpt {
  sectionId: string;
  chunkId?: string;
  text: string;
  truncated: boolean;
}

/** 在单个 chunk 内定位题注（优先 units 角色，其次整行文本）；表格附上表行 */
function locateCaptionInChunk(chunk: PaperChunk, kind: "table" | "figure", number: string, maxChars: number): LocatedText | undefined {
  const captionRe = captionRegExp(kind, number);
  const units = chunk.units ?? [];
  if (units.length > 0) {
    for (const [index, unit] of units.entries()) {
      const text = chunk.text.slice(unit.start, unit.end).trim();
      if (!captionRe.test(text) || !(unit.role === "caption" || unit.role === kind || unit.role === undefined)) {
        continue;
      }
      if (kind === "figure") {
        return truncateWithMarker(text, maxChars, `（题注截断：单项预算 ${maxChars} 字）`);
      }
      // 表格：题注之后（否则之前）连续的 table 角色单元 = 表行
      const rows: string[] = [];
      for (let j = index + 1; j < units.length && units[j]!.role === "table"; j += 1) {
        rows.push(chunk.text.slice(units[j]!.start, units[j]!.end));
      }
      if (rows.length === 0) {
        for (let j = index - 1; j >= 0 && units[j]!.role === "table"; j -= 1) {
          rows.unshift(chunk.text.slice(units[j]!.start, units[j]!.end));
        }
      }
      if (rows.length === 0 && unit.role === "table") {
        rows.push(chunk.text.slice(unit.start, unit.end));
      }
      return truncateWithMarker([text, ...rows].join("\n"), maxChars, `（表格截断：单项预算 ${maxChars} 字）`);
    }
  }
  // 文本兜底：题注行 + 其后的表行（空行 / 下一个题注行为界）
  const lines = chunk.text.split("\n");
  const nextCaption = /^(?:表|图|Table|Fig(?:ure)?\.?|Tab\.?)\s*\d/i;
  for (const [index, line] of lines.entries()) {
    if (!captionRe.test(line.trim())) {
      continue;
    }
    if (kind === "figure") {
      return truncateWithMarker(line.trim(), maxChars, `（题注截断：单项预算 ${maxChars} 字）`);
    }
    const rows: string[] = [line.trim()];
    for (let j = index + 1; j < lines.length && j < index + 60; j += 1) {
      const candidate = lines[j]!.trim();
      if (candidate === "" || nextCaption.test(candidate)) {
        break;
      }
      rows.push(candidate);
    }
    return truncateWithMarker(rows.join("\n"), maxChars, `（表格截断：单项预算 ${maxChars} 字）`);
  }
  return undefined;
}

/** 在单个 chunk 内定位编号公式（units 角色优先；否则以编号结尾的行） */
function locateEquationInChunk(chunk: PaperChunk, number: string, maxChars: number): LocatedText | undefined {
  const numberRe = equationNumberRegExp(number);
  const bareRe = new RegExp(`^[（(]\\s*${escapeRegExp(number)}\\s*[）)]$`);
  // 独立的编号记号：「(N)」前面是单元开头或空白，后面是单元结尾或空白。
  // 多行 / 分段公式经文本层线性化后，编号常落在公式单元的开头或中间而不在末尾；
  // 而紧跟在标识符后面的括号数字（max(6, d)、f(6)）是函数实参，不是编号
  const tokenRe = new RegExp(`(?:^|\\s)[（(]\\s*${escapeRegExp(number)}\\s*[）)](?=\\s|$)`);
  const units = chunk.units ?? [];
  if (units.length > 0) {
    // 第一遍：公式单元里的独立编号记号优先。只按「单元以 (N) 结尾」找的话，
    // 编号在中间的公式找不到，还可能把恰好以 f(6) 结尾的式子当成式 (6)
    for (const unit of units) {
      const text = chunk.text.slice(unit.start, unit.end).trim();
      if (unit.role !== "equation" || bareRe.test(text)) {
        continue; // 独占一个单元的编号交给第二遍（要连同上一单元的公式体一起返回）
      }
      if (tokenRe.test(text)) {
        return truncateWithMarker(text, maxChars, `（公式截断：单项预算 ${maxChars} 字）`);
      }
    }
    // 第二遍：单元以编号结尾 / 独占一行的编号 + 上一单元
    for (const [index, unit] of units.entries()) {
      const text = chunk.text.slice(unit.start, unit.end).trim();
      if (unit.role !== "equation" && unit.role !== "non-prose" && unit.role !== undefined) {
        continue;
      }
      if (numberRe.test(text)) {
        return truncateWithMarker(text, maxChars, `（公式截断：单项预算 ${maxChars} 字）`);
      }
      if (bareRe.test(text) && index > 0) {
        const body = chunk.text.slice(units[index - 1]!.start, units[index - 1]!.end).trim();
        return truncateWithMarker(`${body}\n${text}`, maxChars, `（公式截断：单项预算 ${maxChars} 字）`);
      }
    }
  }
  for (const line of chunk.text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "" && numberRe.test(trimmed)) {
      return truncateWithMarker(trimmed, maxChars, `（公式截断：单项预算 ${maxChars} 字）`);
    }
  }
  return undefined;
}

interface SectionTarget {
  sectionId: string;
  inferred: boolean;
  headingLine?: string;
}

type SectionTargetResolution =
  | { status: "resolved"; target: SectionTarget }
  | { status: "unresolved"; reason?: "not_numbered" | "ambiguous" };

/**
 * 「第 N 节」的目标章节。N 是论文印刷的节号，与内部章节 id（SECxx）是两套编号，没有位置
 * 对应关系（印刷节号可以从 0 起，也有的节不编号）。
 *   - 文档能识别出印刷节号（见 sectionNumbering.ts）→ 只按节号索引定位；这个号不在索引里、
 *     或同一节号对应多节（附录重新编号等）→ 不定位并给出原因，不按章节位置猜。此前取语料里
 *     第一个「以 N 开头」的 heading 单元，被误标成标题的伪代码行「4: end if」会抢在真正的
 *     节标题前面。
 *   - 文档没有任何可识别的印刷节号 → 沿用旧逻辑：标题编号 → heading 单元编号 →
 *     按一级章节位置推断（如实标注 inferred）。
 */
function resolveSectionTarget(
  number: string,
  corpus: PaperChunk[],
  sections: Array<{ sectionId: string; title: string; level: number; source: string }>,
  numbers: SectionNumberIndex,
): SectionTargetResolution {
  if (numbers.bySection.size > 0) {
    const resolved = resolveSectionNumber(numbers, number);
    if (resolved.status === "unique") {
      return { status: "resolved", target: { sectionId: resolved.sectionId, inferred: false } };
    }
    return { status: "unresolved", reason: resolved.status };
  }
  const titleRe = sectionTitleRegExp(number);
  const titled = sections.find((entry) => titleRe.test(entry.title.trim()));
  if (titled !== undefined) {
    return { status: "resolved", target: { sectionId: titled.sectionId, inferred: false } };
  }
  const headingChunk = corpus.find((chunk) =>
    (chunk.units ?? []).some((unit) => unit.role === "heading" && titleRe.test(chunk.text.slice(unit.start, unit.end).trim())),
  );
  if (headingChunk !== undefined) {
    return { status: "resolved", target: { sectionId: headingChunk.sectionId, inferred: false } };
  }
  const topLevel = sections.filter((entry) => entry.source !== "front-matter" && entry.level === 1);
  const index = Number(number.split(".")[0]) - 1;
  if (Number.isInteger(index) && index >= 0 && index < topLevel.length) {
    return { status: "resolved", target: { sectionId: topLevel[index]!.sectionId, inferred: true } };
  }
  return { status: "unresolved" };
}

/** 节摘录：无可用摘要时的开头文本（去掉标题行，压平换行，有界） */
function sectionExcerpt(chunk: PaperChunk | undefined, titleRe: RegExp, maxChars: number): LocatedText {
  if (chunk === undefined || chunk.text.trim() === "") {
    return { text: "", truncated: false };
  }
  const lines = chunk.text.split("\n");
  const headingIndex = lines.findIndex((line) => titleRe.test(line.trim()));
  const body = (headingIndex >= 0 ? lines.slice(headingIndex + 1) : lines).join(" ").replace(/\s+/g, " ").trim();
  return truncateWithMarker(body, maxChars, `…（节摘录截断：单项预算 ${maxChars} 字）`);
}

/** 表 / 图 / 式：在给定 chunks 中定位（units 优先，文本兜底） */
function locateFloatInChunks(corpus: PaperChunk[], mention: ReferenceMention, maxChars: number): ChunkExcerpt | undefined {
  for (const chunk of corpus) {
    const located =
      mention.kind === "equation"
        ? locateEquationInChunk(chunk, mention.number, maxChars)
        : locateCaptionInChunk(chunk, mention.kind === "table" ? "table" : "figure", mention.number, maxChars);
    if (located !== undefined) {
      return { sectionId: chunk.sectionId, chunkId: chunk.chunkId, text: located.text, truncated: located.truncated };
    }
  }
  return undefined;
}

// ---- 术语定义 ----

interface DefinitionSentence {
  sentence: string;
  sectionId: string;
  page: number;
  terms: string[];
}

/** 定义句模式：X（以下简称 Y）/ 称为 X / 定义为 X / 记为 X / 记作 X / X is defined as / refers to / denotes */
const DEFINITION_PATTERNS: RegExp[] = [
  /(?<term>[A-Za-z][A-Za-z0-9]*(?:[ -][A-Za-z][A-Za-z0-9]*){0,5}|[一-龥]{2,16})\s*[（(]\s*(?:以下简称|简称|hereafter|hereinafter|denoted|dubbed)\s*(?<alias>[^（）()]{1,40})\s*[）)]/gi,
  /(?:称为|定义为|记为|记作|叫做|简称为|简称|是指|指的是)\s*["「“]?(?<term>[一-龥]{2,16}|[A-Za-z][A-Za-z0-9-]{1,30})["」”]?/g,
  /(?<term>[A-Z][A-Za-z0-9-]*(?: [A-Z][A-Za-z0-9-]*){0,4})\s+(?:is |are )?(?:defined as|refers to|denotes|is called|are called)\b/g,
];

function termUsed(text: string, term: string | undefined): boolean {
  const cleaned = term?.trim() ?? "";
  if (cleaned.length < 2) {
    return false;
  }
  if (/^[A-Za-z0-9-]+$/.test(cleaned)) {
    return cleaned.length >= 3 && containsTerm(text, cleaned);
  }
  return text.includes(cleaned);
}

/** 其他章节中、定义了本节所用术语的句子（去重，按文档顺序；有界条数） */
export function findDefinitionSentences(currentText: string, corpus: PaperChunk[], maxItems: number): DefinitionSentence[] {
  const out: DefinitionSentence[] = [];
  const seenSentences = new Set<string>();
  for (const chunk of corpus) {
    for (const pattern of DEFINITION_PATTERNS) {
      for (const match of chunk.text.matchAll(pattern)) {
        const groups = match.groups ?? {};
        const terms = [groups["term"], groups["alias"]].filter((term): term is string => term !== undefined && termUsed(currentText, term));
        if (terms.length === 0) {
          continue;
        }
        const sentence = sentenceAt(chunk.text, match.index ?? 0);
        if (sentence === "" || seenSentences.has(sentence)) {
          continue;
        }
        seenSentences.add(sentence);
        out.push({ sentence, sectionId: chunk.sectionId, page: chunk.pageStart, terms });
        if (out.length >= maxItems) {
          return out;
        }
      }
    }
  }
  return out;
}

// ---- 引用状态解释 ----

const COVERAGE_OUTCOME_LABELS: Record<string, string> = {
  complete_no_match: "检索完整，各来源均无匹配",
  partial_no_match: "检索不完整（部分来源出错 / 超时未能回答）",
  query_degraded: "检索不完整（查询字段不足，无匹配不构成证据）",
};

/** 引用条目的状态解释（给审稿模型看：字段差异 / 检索覆盖 / 未完成 ≠ 未找到） */
export function describeCitationEntry(entry: CitationContextEntry): string {
  const status = entry.status;
  let explanation = "";
  // v6：题名语言差异不写成「title 文中 X，权威源 Y」的字段错误——真实全文审稿里，审稿模型
  // 据此对语种不同的题名逐条提出「题名与数据库不一致」。统一文案见 citation/titleLanguage.ts。
  const titleLanguage = titleLanguageNote(entry);
  const fieldMismatches = (entry.mismatches ?? []).filter((m) => m.kind !== "cross_language_unconfirmed");
  if (titleLanguage !== undefined) {
    explanation = `：${titleLanguage}${
      fieldMismatches.length > 0
        ? `；另有字段差异：${fieldMismatches.map((m) => `${m.field} 文中 ${m.expected ?? "?"}，权威源 ${m.actual ?? "?"}`).join("；")}`
        : ""
    }`;
  } else if (entry.mismatches !== undefined && entry.mismatches.length > 0) {
    explanation = `：${entry.mismatches.map((m) => `${m.field} 文中 ${m.expected ?? "?"}，权威源 ${m.actual ?? "?"}`).join("；")}`;
  } else if (status === "NOT_FOUND") {
    const coverage = entry.lookupCoverage;
    explanation =
      coverage !== undefined && COVERAGE_OUTCOME_LABELS[coverage.outcome] !== undefined
        ? `：${COVERAGE_OUTCOME_LABELS[coverage.outcome]}`
        : "：未找到（未记录检索覆盖，无法区分「检索完整无匹配」与「检索不完整」）";
  } else if (status === "PROVIDER_ERROR" || status === "UNRESOLVED") {
    explanation = "：核验未完成（不等于未找到）";
  } else if (status === "METADATA_MISMATCH") {
    explanation = "：字段有差异（未记录具体字段）";
  } else if (status === "AMBIGUOUS") {
    explanation = "：多个候选，无法唯一确定";
  }
  const note = entry.lookupCoverage?.note;
  const coverageNote = note !== undefined && status !== "NOT_FOUND" && entry.mismatches === undefined ? `；检索覆盖：${note}` : "";
  const notFoundNote = status === "NOT_FOUND" && note !== undefined ? `——${note}` : "";
  const attempts =
    entry.attempts !== undefined && entry.attempts.length > 0 && (status === "NOT_FOUND" || status === "PROVIDER_ERROR" || status === "UNRESOLVED")
      ? `；来源：${entry.attempts.map((attempt) => `${attempt.provider} ${attempt.outcome}`).join(" / ")}`
      : "";
  const error = entry.error !== undefined && entry.error !== "" ? `；错误：${entry.error}` : "";
  const fabrication = entry.probableFabrication ? "；多源一致无匹配（疑似虚构，需人工确认）" : "";
  return `- ${entry.referenceId}${
    status !== undefined && status !== "" ? `（${status}${explanation}${notFoundNote}${coverageNote}${attempts}${error}${fabrication}）` : ""
  }：${entry.rawText}`;
}

const CITATION_PREAMBLE =
  "（状态来自书目元数据核验，不等于语义正确性；NOT_FOUND = 检索完成且无匹配，PROVIDER_ERROR / 检索不完整 ≠ 未找到；年份 / 作者 / 期刊名差异不等于文献错误，按「局部无法验证」提出，不要断言；「题名语言差异（待核验）」不是引用错误，不要据此提意见）";

// ---- 组装 ----

/** ledger.parts 的字段名（budget 的旧键名在 composeBudget 里映射） */
type ContextPartChars = {
  overviewChars: number;
  sectionChars: number;
  navigationChars: number;
  crossReferenceChars: number;
  definitionsChars: number;
  citationsChars: number;
  instructionChars: number;
  totalChars: number;
};

interface LedgerSections {
  overview: ReviewContextLedger["overview"];
  navigation: ReviewContextLedger["navigation"];
  crossReference: ReviewContextLedger["crossReference"];
  definitions: ReviewContextLedger["definitions"];
  citations: ReviewContextLedger["citations"];
  failures: string[];
}

function composeBudget(parts: ContextPartChars): SectionReviewContext["budget"] {
  return {
    paperOverviewChars: parts.overviewChars,
    sectionIndexChars: parts.navigationChars,
    currentSectionChars: parts.sectionChars,
    citationsChars: parts.citationsChars,
    crossReferenceChars: parts.crossReferenceChars,
    definitionsChars: parts.definitionsChars,
    totalChars: parts.totalChars,
  };
}

function composeLedger(parts: ContextPartChars, rest: LedgerSections): ReviewContextLedger {
  return { version: 1, budgets: { ...REVIEW_CONTEXT_BUDGET }, parts: { ...parts }, ...rest };
}

export class ReviewContextBuilder {
  private readonly projects: ProjectStore;
  private readonly store: PaperStore;

  constructor(options: ReviewContextBuilderOptions) {
    this.projects = options.projects;
    this.store = options.store;
  }

  /** 全部可审阅 section 的稳定 contextScope（短生命周期 review task 的会话键） */
  async listSectionScopes(projectId: string): Promise<
    Array<{ contextScope: string; sectionId: string; title: string; chunkCount: number; charCount: number }>
  > {
    const document = await this.store.loadDocument(projectId);
    if (document === null) {
      return [];
    }
    return document.sections.map((section) => {
      const chunks = document.chunks.filter((chunk) => chunk.sectionId === section.sectionId);
      return {
        contextScope: `review/section/${section.sectionId.toLowerCase()}`,
        sectionId: section.sectionId,
        title: section.title,
        chunkCount: chunks.length,
        charCount: chunks.reduce((sum, chunk) => sum + chunk.charCount, 0),
      };
    });
  }

  /**
   * 组装某个 section 的 review context（从磁盘事实源重建，无内存状态依赖）。
   * reviewSkill：要求的审阅 skill/指令（如 "verify-citations"）。
   */
  async buildSectionContext(
    projectId: string,
    sectionId: string,
    options: { reviewSkill?: string; citations?: CitationContextEntry[]; instruction?: string } = {},
  ): Promise<SectionReviewContext> {
    await this.projects.getRequired(projectId);
    const document = await this.store.loadDocument(projectId);
    if (document === null) {
      throw new BusinessError("INVALID_REQUEST", "尚未上传/解析 Final PDF");
    }
    const map = await this.store.loadMap(projectId);
    const section = document.sections.find((entry) => entry.sectionId === sectionId);
    if (section === undefined) {
      throw new BusinessError("INVALID_REQUEST", `章节不存在：${sectionId}`);
    }
    const chunks = document.chunks.filter((chunk) => chunk.sectionId === sectionId);
    if (chunks.length === 0) {
      throw new BusinessError("INVALID_REQUEST", `章节 ${sectionId} 没有可用文本 chunk`);
    }

    // 1. 论文概览（不含全文）
    const overview = await this.buildOverview(projectId, document);
    // 2. 全文导航：其他每个章节必列（id / 标题 / 层级 / 页范围 / 字数），摘要只在预算内
    const sectionNumbers = buildSectionNumberIndex(document.sections, document.chunks);
    const navigation = buildNavigation(document, map, new Set([sectionId]), sectionNumbers);
    // 3. 跨章节引用材料 + 术语定义（语料 = 不在 prompt 里的 chunks）
    const crossReference = buildCrossReference(document, new Set([sectionId]), map, sectionNumbers);
    // 4. 当前 section 全文
    const sectionText = chunks
      .map((chunk) => `[${chunk.chunkId} p${chunk.pageStart}-${chunk.pageEnd}]\n${chunk.text}`)
      .join("\n\n");
    // 5. 相关引用（可选）
    const citationBlock = buildCitationBlock((options.citations ?? []).map((entry) => ({ entry })));
    // 6. 审阅要求
    const instruction =
      options.instruction ??
      [
        "你是论文审稿 Agent。请只审阅上面给出的当前章节文本，基于给出的材料输出结构化审稿结论。",
        options.reviewSkill !== undefined ? `审阅方法遵循 skill：${options.reviewSkill}。` : "",
        "不要引用未在上下文中提供的材料；对无法核验的内容明确说「无法核验」。",
      ]
        .filter((part) => part !== "")
        .join("\n");

    const prompt = assemblePrompt([
      { text: overview.text, block: (body) => `【论文概览】\n${body}` },
      { text: navigation.text, block: (body) => `${NAVIGATION_HEADING}\n${body}` },
      { text: crossReference.text, block: (body) => `${CROSS_REFERENCE_HEADING}\n${body}` },
      { text: crossReference.definitionsText, block: (body) => `${DEFINITIONS_HEADING}\n${body}` },
      { text: `【当前章节：${sectionId} ${section.title}（p${section.pageStart}-${section.pageEnd}）】\n${sectionText}`, block: (body) => body },
      { text: citationBlock.text, block: (body) => `【本章节相关引用】\n${body}` },
      { text: `【审阅要求】\n${instruction}`, block: (body) => body },
    ]);
    const parts: ContextPartChars = {
      overviewChars: overview.text.length,
      sectionChars: sectionText.length,
      navigationChars: navigation.text.length,
      crossReferenceChars: crossReference.text.length,
      definitionsChars: crossReference.definitionsText.length,
      citationsChars: citationBlock.text.length,
      instructionChars: instruction.length,
      totalChars: prompt.length,
    };
    return {
      contextScope: `review/section/${sectionId.toLowerCase()}`,
      sectionId,
      sectionIds: [sectionId],
      sectionTitle: section.title,
      paperTitle: document.title,
      chunks,
      prompt,
      budget: composeBudget(parts),
      ledger: composeLedger(parts, {
        overview: { abstractTruncated: overview.truncated },
        navigation: navigation.stats,
        crossReference: crossReference.stats,
        definitions: crossReference.definitionStats,
        citations: citationBlock.stats,
        failures: [...overview.failures, ...crossReference.failures],
      }),
    };
  }

  private async buildOverview(
    projectId: string,
    document: { title?: string; abstractSectionId?: string },
  ): Promise<{ text: string; truncated: boolean; failures: string[] }> {
    const overviewParts: string[] = [];
    let truncated = false;
    if (document.title !== undefined) {
      overviewParts.push(`标题：${document.title}`);
    }
    try {
      const abstract = await this.readAbstract(projectId, document.abstractSectionId);
      if (abstract !== undefined && abstract !== "") {
        truncated = abstract.length > REVIEW_CONTEXT_BUDGET.abstractChars;
        overviewParts.push(`摘要：${abstract.slice(0, REVIEW_CONTEXT_BUDGET.abstractChars)}${truncated ? "…（摘要截断）" : ""}`);
      }
    } catch (error) {
      return {
        text: overviewParts.join("\n"),
        truncated,
        failures: [`overview.abstract: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
    return { text: overviewParts.join("\n"), truncated, failures: [] };
  }

  private async readAbstract(projectId: string, abstractSectionId: string | undefined): Promise<string | undefined> {
    if (abstractSectionId === undefined) {
      return undefined;
    }
    const chunks = await this.store.loadChunks(projectId);
    return chunks
      .filter((chunk) => chunk.sectionId === abstractSectionId)
      .map((chunk) => chunk.text)
      .join("\n\n")
      .slice(0, REVIEW_CONTEXT_BUDGET.abstractChars + 200);
  }

  /**
   * 组装多个小节的合并审阅 context（M15.13 A2，sectionReviewMode=batched-small）。
   * 与 buildSectionContext 同一事实源与预算纪律；差异仅有：
   * - 【当前章节】块按文档顺序给出多个（各节 chunks 全文，无截断——分组规则
   *   已保证批内总量有界）；
   * - 引用块按节分组标注（供 finding 的 sectionId 锚定）；
   * - prompt 声明批内 finding 必须给 sectionId。
   * 导航 / 跨章节材料 / 术语定义 / ledger 与单节路径同一套规则（批内章节整体视为「当前」）。
   */
  async buildBatchedSectionContext(
    projectId: string,
    sectionIds: readonly string[],
    options: { instruction?: string; citationsBySection?: ReadonlyMap<string, CitationContextEntry[]> } = {},
  ): Promise<SectionReviewContext> {
    await this.projects.getRequired(projectId);
    const document = await this.store.loadDocument(projectId);
    if (document === null) {
      throw new BusinessError("INVALID_REQUEST", "尚未上传/解析 Final PDF");
    }
    const map = await this.store.loadMap(projectId);
    const wanted = new Set(sectionIds);
    const sections = document.sections.filter((entry) => wanted.has(entry.sectionId));
    if (sections.length !== sectionIds.length) {
      throw new BusinessError("INVALID_REQUEST", `部分章节不存在：${sectionIds.join(",")}`);
    }
    const chunks = document.chunks.filter((chunk) => wanted.has(chunk.sectionId));
    if (chunks.length === 0) {
      throw new BusinessError("INVALID_REQUEST", `章节组（${sectionIds.join(",")}）没有可用文本 chunk`);
    }

    // 1. 论文概览（与单节路径一致）
    const overview = await this.buildOverview(projectId, document);
    // 2. 全文导航：批内章节整体排除（它们以全文形式在场）
    const sectionNumbers = buildSectionNumberIndex(document.sections, document.chunks);
    const navigation = buildNavigation(document, map, wanted, sectionNumbers);
    // 3. 批内各节全文（文档顺序；每节独立标注供 sectionId 锚定）
    const sectionText = sections
      .map((section) => {
        const text = chunks
          .filter((chunk) => chunk.sectionId === section.sectionId)
          .map((chunk) => `[${chunk.chunkId} p${chunk.pageStart}-${chunk.pageEnd}]\n${chunk.text}`)
          .join("\n\n");
        return `【当前章节：${section.sectionId} ${section.title}（p${section.pageStart}-${section.pageEnd}）】\n${text}`;
      })
      .join("\n\n");
    // 4. 跨章节引用材料 + 术语定义（语料 = 批外 chunks）
    const crossReference = buildCrossReference(document, wanted, map, sectionNumbers);
    // 5. 相关引用（按节分组标注）
    const citationBlock = buildCitationBlock(
      sections.flatMap((section) => (options.citationsBySection?.get(section.sectionId) ?? []).map((entry) => ({ entry, sectionId: section.sectionId }))),
    );
    // 6. 审阅要求（批式指令由调用方传入——见 SectionReviewService）
    const instruction = options.instruction ?? "";

    const prompt = assemblePrompt([
      { text: overview.text, block: (body) => `【论文概览】\n${body}` },
      { text: navigation.text, block: (body) => `${NAVIGATION_HEADING}\n${body}` },
      { text: crossReference.text, block: (body) => `${CROSS_REFERENCE_HEADING}\n${body}` },
      { text: crossReference.definitionsText, block: (body) => `${DEFINITIONS_HEADING}\n${body}` },
      { text: sectionText, block: (body) => body },
      { text: citationBlock.text, block: (body) => `【各章节相关引用】\n${body}` },
      { text: instruction === "" ? "" : `【审阅要求】\n${instruction}`, block: (body) => body },
    ]);
    const parts: ContextPartChars = {
      overviewChars: overview.text.length,
      sectionChars: sectionText.length,
      navigationChars: navigation.text.length,
      crossReferenceChars: crossReference.text.length,
      definitionsChars: crossReference.definitionsText.length,
      citationsChars: citationBlock.text.length,
      instructionChars: instruction.length,
      totalChars: prompt.length,
    };
    return {
      contextScope: `review/section-batch/${sectionIds.map((id) => id.toLowerCase()).join("-")}`,
      sectionId: sectionIds[0]!,
      sectionIds: [...sectionIds],
      sectionTitle: sections[0]!.title,
      paperTitle: document.title,
      chunks,
      prompt,
      budget: composeBudget(parts),
      ledger: composeLedger(parts, {
        overview: { abstractTruncated: overview.truncated },
        navigation: navigation.stats,
        crossReference: crossReference.stats,
        definitions: crossReference.definitionStats,
        citations: citationBlock.stats,
        failures: [...overview.failures, ...crossReference.failures],
      }),
    };
  }
}

// ---- 纯函数部件（无 I / O，便于审计与测试） ----

/** 空块跳过；其余按给定顺序用空行连接 */
function assemblePrompt(blocks: Array<{ text: string; block: (body: string) => string }>): string {
  return blocks
    .filter((entry) => entry.text !== "")
    .map((entry) => entry.block(entry.text))
    .join("\n\n");
}

interface NavigationBuild {
  text: string;
  stats: ReviewContextLedger["navigation"];
}

type NavigationDocument = {
  sections: Array<{ sectionId: string; title: string; level: number; pageStart: number; pageEnd: number; source: string }>;
  chunks: PaperChunk[];
};

/**
 * 全文导航：每个其他章节一行（id / 标题 / 印刷节号 / 层级 / 页范围 / 字数）；摘要按预算纳入，省略 / 截断如实标注。
 * 标题本身不带节号的章节在标题后标出印刷节号（「（节号 4）」），并在末尾说明两套编号的关系。
 */
function buildNavigation(
  document: NavigationDocument,
  map: { sections?: Array<{ sectionId: string; summary?: { status?: string; summary?: string } }> } | null,
  excluded: ReadonlySet<string>,
  numbers: SectionNumberIndex,
): NavigationBuild {
  const summaries = new Map((map?.sections ?? []).map((entry) => [entry.sectionId, entry.summary]));
  const charsBySection = new Map<string, number>();
  for (const chunk of document.chunks) {
    charsBySection.set(chunk.sectionId, (charsBySection.get(chunk.sectionId) ?? 0) + chunk.text.length);
  }
  const stats: ReviewContextLedger["navigation"] = {
    sectionsTotal: document.sections.length,
    sectionsListed: 0,
    summariesIncluded: 0,
    summariesTruncated: 0,
    summariesOmitted: 0,
    summaryBudgetExhausted: false,
    missingSummaries: 0,
    frontMatterSections: 0,
    sectionsNumbered: 0,
  };
  const lines: string[] = [];
  let summaryChars = 0;
  let numberedListed = 0;
  for (const entry of document.sections) {
    if (excluded.has(entry.sectionId)) {
      continue;
    }
    const chars = charsBySection.get(entry.sectionId) ?? 0;
    const printed = printedNumberOf(entry, numbers);
    if (printed !== undefined) {
      numberedListed += 1;
    }
    const meta = `- ${entry.sectionId} ${entry.title}${printed !== undefined ? `（节号 ${printed}）` : ""} L${entry.level} p${entry.pageStart}-${entry.pageEnd} ${chars} 字`;
    stats.sectionsListed += 1;
    if (entry.source === "front-matter") {
      stats.frontMatterSections += 1;
      lines.push(`${meta}：${FRONT_MATTER_DESCRIPTION}`);
      continue;
    }
    const summary = summaries.get(entry.sectionId);
    if (summary === undefined || summary.status !== "ok" || summary.summary === undefined || summary.summary === "") {
      stats.missingSummaries += 1;
      lines.push(`${meta}：${SUMMARY_MISSING}`);
      continue;
    }
    if (stats.summaryBudgetExhausted) {
      stats.summariesOmitted += 1;
      lines.push(`${meta}：${SUMMARY_OMITTED}`);
      continue;
    }
    let text = summary.summary;
    let truncated = false;
    if (text.length > REVIEW_CONTEXT_BUDGET.navigationPerSummaryChars) {
      text = text.slice(0, REVIEW_CONTEXT_BUDGET.navigationPerSummaryChars);
      truncated = true;
    }
    if (summaryChars + text.length > REVIEW_CONTEXT_BUDGET.navigationSummaryChars) {
      stats.summaryBudgetExhausted = true;
      stats.summariesOmitted += 1;
      lines.push(`${meta}：${SUMMARY_OMITTED}`);
      continue;
    }
    summaryChars += text.length;
    stats.summariesIncluded += 1;
    if (truncated) {
      stats.summariesTruncated += 1;
    }
    lines.push(`${meta}：${truncated ? `${text}…（摘要截断）` : text}`);
  }
  stats.sectionsNumbered = numberedListed;
  if (numberedListed > 0) {
    lines.push("（「节号 N」是论文印刷的节号，与章节 id（SECxx）是两套编号；报告问题时用章节 id）");
  }
  return { text: lines.join("\n"), stats };
}

interface CrossReferenceBuild {
  text: string;
  definitionsText: string;
  stats: ReviewContextLedger["crossReference"];
  definitionStats: ReviewContextLedger["definitions"];
  failures: string[];
}

/**
 * 跨章节引用材料：当前章节文本提到的表 / 图 / 式 / 节，若位于语料（不在 prompt 的 chunks）中，
 * 摘录其题注 + 表行 / 公式文本 / 节摘要或开头摘录（逐项 + 总量硬预算）；未找到 / 超预算如实登记。
 * 目标就在当前章节文本里的（已以全文在场）不重复摘录，也不算「未找到」。
 */
function buildCrossReference(
  document: NavigationDocument,
  excluded: ReadonlySet<string>,
  map: { sections?: Array<{ sectionId: string; summary?: { status?: string; summary?: string } }> } | null,
  numbers: SectionNumberIndex,
): CrossReferenceBuild {
  const currentChunks = document.chunks.filter((chunk) => excluded.has(chunk.sectionId));
  const corpus = document.chunks.filter((chunk) => !excluded.has(chunk.sectionId));
  const currentText = currentChunks.map((chunk) => chunk.text).join("\n");
  const summaries = new Map((map?.sections ?? []).map((entry) => [entry.sectionId, entry.summary]));
  const charsBySection = new Map<string, number>();
  for (const chunk of document.chunks) {
    charsBySection.set(chunk.sectionId, (charsBySection.get(chunk.sectionId) ?? 0) + chunk.text.length);
  }
  const stats: ReviewContextLedger["crossReference"] = { referenced: [], included: [], omitted: [] };
  const failures: string[] = [];
  const lines: string[] = [];
  let totalChars = 0;

  for (const mention of findReferenceMentions(currentText)) {
    try {
      if (mention.kind === "section") {
        const resolution = resolveSectionTarget(mention.number, corpus, document.sections, numbers);
        if (resolution.status !== "resolved") {
          stats.referenced.push({
            kind: mention.kind,
            label: mention.label,
            found: false,
            ...(resolution.reason !== undefined ? { reason: resolution.reason } : {}),
          });
          continue;
        }
        const target = resolution.target;
        if (excluded.has(target.sectionId)) {
          stats.referenced.push({ kind: mention.kind, label: mention.label, found: true, inPrompt: true });
          continue;
        }
        const section = document.sections.find((entry) => entry.sectionId === target.sectionId);
        const summary = summaries.get(target.sectionId);
        const summaryText = summary !== undefined && summary.status === "ok" && summary.summary ? summary.summary : undefined;
        const excerpt =
          summaryText !== undefined
            ? { text: summaryText, truncated: false }
            : sectionExcerpt(document.chunks.find((chunk) => chunk.sectionId === target.sectionId), sectionTitleRegExp(mention.number), REVIEW_CONTEXT_BUDGET.sectionExcerptChars);
        const where = `${target.sectionId}${section !== undefined && section.title !== "" ? ` ${section.title}` : ""}，p${section?.pageStart ?? "?"}-${section?.pageEnd ?? "?"}，${charsBySection.get(target.sectionId) ?? 0} 字${target.inferred ? "，按位置推断" : ""}`;
        const item = `- ${mention.label}（${where}；${summaryText !== undefined ? "章节摘要" : "开头摘录"}）：\n${excerpt.text}`;
        if (totalChars + item.length > REVIEW_CONTEXT_BUDGET.crossReferenceTotalChars) {
          stats.omitted.push({ label: mention.label, reason: "budget-exhausted" });
          continue;
        }
        totalChars += item.length;
        lines.push(item);
        stats.referenced.push({ kind: mention.kind, label: mention.label, found: true });
        stats.included.push({
          kind: mention.kind,
          label: mention.label,
          sectionId: target.sectionId,
          chars: item.length,
          truncated: excerpt.truncated,
          ...(target.inferred ? { inferred: true } : {}),
        });
        continue;
      }
      // 表 / 图 / 式：先看是否就在当前章节文本里（已以全文在场）
      if (locateFloatInChunks(currentChunks, mention, REVIEW_CONTEXT_BUDGET.crossReferenceItemChars) !== undefined) {
        stats.referenced.push({ kind: mention.kind, label: mention.label, found: true, inPrompt: true });
        continue;
      }
      const located = locateFloatInChunks(corpus, mention, REVIEW_CONTEXT_BUDGET.crossReferenceItemChars);
      if (located === undefined) {
        stats.referenced.push({ kind: mention.kind, label: mention.label, found: false });
        continue;
      }
      const sectionTitle = document.sections.find((entry) => entry.sectionId === located.sectionId)?.title ?? "";
      const item = `- ${mention.label}（${located.sectionId}${sectionTitle !== "" ? ` ${sectionTitle}` : ""}${located.chunkId !== undefined ? ` · ${located.chunkId}` : ""}；节选，不含全文）：\n${located.text}`;
      if (totalChars + item.length > REVIEW_CONTEXT_BUDGET.crossReferenceTotalChars) {
        stats.omitted.push({ label: mention.label, reason: "budget-exhausted" });
        continue;
      }
      totalChars += item.length;
      lines.push(item);
      stats.referenced.push({ kind: mention.kind, label: mention.label, found: true });
      stats.included.push({
        kind: mention.kind,
        label: mention.label,
        sectionId: located.sectionId,
        chunkId: located.chunkId,
        chars: item.length,
        truncated: located.truncated,
      });
    } catch (error) {
      failures.push(`crossReference.${mention.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const notFound = stats.referenced.filter((entry) => !entry.found);
  const unresolvedSections = notFound.filter((entry) => entry.reason !== undefined);
  // 「第 N 节」在论文的章节编号里没有唯一对应：与「内容不在提供的文本里」是两回事，分开说明
  if (unresolvedSections.length > 0) {
    lines.push(`（当前章节还提到 ${unresolvedSections.map((entry) => entry.label).join("、")}，但论文的章节编号里没有唯一对应的章节：${LOCAL_UNVERIFIABLE_HINT}）`);
  }
  const missing = notFound.filter((entry) => entry.reason === undefined);
  if (missing.length > 0) {
    lines.push(`（当前章节还提到 ${missing.map((entry) => entry.label).join("、")}，但其题注 / 内容不在提供的文本里：${LOCAL_UNVERIFIABLE_HINT}）`);
  }
  if (stats.omitted.length > 0) {
    lines.push(`（另有 ${stats.omitted.length} 项引用材料因预算未纳入：${stats.omitted.map((entry) => entry.label).join("、")}；${LOCAL_UNVERIFIABLE_HINT}）`);
  }
  if (lines.length > 0) {
    lines.push("（图表的图像本身不可见，这里只有题注与表格文字）");
  }

  // 术语定义：其他章节中定义了本节所用术语的句子（有界条数 / 字数）
  const definitionStats: ReviewContextLedger["definitions"] = { candidates: 0, included: 0, omitted: 0 };
  const definitionLines: string[] = [];
  let definitionsChars = 0;
  let definitions: DefinitionSentence[] = [];
  try {
    definitions = findDefinitionSentences(currentText, corpus, REVIEW_CONTEXT_BUDGET.definitionMaxItems * 4);
  } catch (error) {
    failures.push(`definitions: ${error instanceof Error ? error.message : String(error)}`);
  }
  definitionStats.candidates = definitions.length;
  for (const definition of definitions) {
    const item = `- （${definition.sectionId} p${definition.page}；${definition.terms.join(" / ")}）${definition.sentence.slice(0, REVIEW_CONTEXT_BUDGET.definitionItemChars)}`;
    if (
      definitionStats.included >= REVIEW_CONTEXT_BUDGET.definitionMaxItems ||
      definitionsChars + item.length > REVIEW_CONTEXT_BUDGET.definitionTotalChars
    ) {
      definitionStats.omitted += 1;
      continue;
    }
    definitionsChars += item.length;
    definitionLines.push(item);
    definitionStats.included += 1;
  }
  return { text: lines.join("\n"), definitionsText: definitionLines.join("\n"), stats, definitionStats, failures };
}

interface CitationBuild {
  text: string;
  stats: ReviewContextLedger["citations"];
}

type CitationItem = { entry: CitationContextEntry; sectionId?: string };

/** 引用上下文：每条带状态解释；预算不够时从尾部省略条目并登记省略数量（不静默丢弃） */
function buildCitationBlock(items: ReadonlyArray<CitationItem>): CitationBuild {
  const stats: ReviewContextLedger["citations"] = { total: items.length, included: 0, omitted: 0 };
  if (items.length === 0) {
    return { text: "", stats };
  }
  const render = (included: ReadonlyArray<CitationItem>, omitted: number): { text: string; includedCount: number } => {
    if (included.length === 0) {
      return { text: "", includedCount: 0 };
    }
    const groups = new Map<string, string[]>();
    for (const item of included) {
      const full = describeCitationEntry(item.entry);
      const line =
        full.length > REVIEW_CONTEXT_BUDGET.citationEntryChars
          ? `${full.slice(0, REVIEW_CONTEXT_BUDGET.citationEntryChars)}…（引用条目截断）`
          : full;
      const key = item.sectionId ?? "";
      const list = groups.get(key) ?? [];
      list.push(line);
      groups.set(key, list);
    }
    const body = [...groups.entries()].map(([key, lines]) => (key === "" ? lines.join("\n") : `${key}：\n${lines.join("\n")}`));
    const omittedIds = items.slice(included.length).map((item) => item.entry.referenceId);
    const note =
      omitted > 0
        ? `（另有 ${omitted} 条引用未纳入：${omittedIds.slice(0, 20).join("、")}${omittedIds.length > 20 ? "…" : ""}；未纳入的引用同样按「局部无法验证」处理）`
        : "";
    return { text: [CITATION_PREAMBLE, ...body, ...(note !== "" ? [note] : [])].join("\n"), includedCount: included.length };
  };
  let count = items.length;
  let rendered = render(items, 0);
  while (count > 0 && rendered.text.length > REVIEW_CONTEXT_BUDGET.citationsTotalChars) {
    count -= 1;
    rendered = render(items.slice(0, count), items.length - count);
  }
  stats.included = rendered.includedCount;
  stats.omitted = items.length - rendered.includedCount;
  return { text: rendered.text, stats };
}
