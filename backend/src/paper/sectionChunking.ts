/**
 * 解析产物 → 领域结构组装：pages / sections / chunks / 质量评级。
 *
 * 纯 TypeScript 确定性代码（不调用模型，单测直接喂 RawPdfExtraction）：
 * - 文本单元：带版面几何（pymupdf 行级坐标）时走 layoutAnalysis——页眉页脚移出正文、
 *   行重组成段落，标题 / 图注 / 表格 / 公式 / 参考文献条目各自成单元，题名与中英文
 *   摘要单独识别；没有几何（旧脚本、测试替身、旧产物）时是原来的文本块流，行为不变；
 * - sections：PDF TOC outline（权威；章节起点定位到具体单元）> 页内标题正则 > 整档兜底；
 *   正文之前的题名 / 摘要 / 关键词另立 front-matter 节；
 * - chunks：连续单元聚合（~1800 字符、不跨 section）；有几何时每个 chunk 带 units 位置
 *   台账（页码 + 字符区间）；
 * - quality：页均字符 + 可打印比例（与 builtin 分析器同一口径）。
 */

import type { PaperChunk, PaperChunkUnit, PaperPage, PaperSection } from "./types.js";
import type { RawPdfExtraction } from "./PdfParser.js";
import {
  analyzeLayout,
  readGeometry,
  resolveSectionBoundaries,
  tagFrontMatter,
  type LayoutAnalysis,
  type LayoutUnit,
  type PaperGeometry,
  type PaperLayoutLedger,
  type PaperTextRole,
} from "./layoutAnalysis.js";
import type { LayoutTextPart } from "./layoutTypes.js";
import { visibleCount } from "./layoutText.js";

/** chunk 目标大小（字符）：单 section review 的输入单位 */
const CHUNK_TARGET_CHARS = 1800;
/** chunk 硬上限（保证单 chunk 不超模型上下文预算的量级） */
const CHUNK_MAX_CHARS = 2600;
/** 版面分析后保留的非空白字符低于原始提取的这个比例 → 视为丢字，退回块文本组装 */
const LAYOUT_RETENTION_MIN = 0.92;

export interface AssembledPaper {
  title: string | undefined;
  /** 英文题名（中文论文的双语题名）；只有版面分析识别到时才有 */
  englishTitle?: string;
  abstract: string;
  pages: PaperPage[];
  sections: PaperSection[];
  chunks: PaperChunk[];
  extractionQuality: "good" | "partial" | "poor";
  abstractSectionId: string | undefined;
  referencesSectionId: string | undefined;
  /** 版面分析台账（页眉页脚移除记录 / 段落重组计数）；没有版面几何时缺省 */
  layout?: PaperLayoutLedger;
  /** 组装时的降级说明（空 = 没有降级） */
  notes: string[];
}

/** 章节归属与分块的最小单位：一个段落 / 标题 / 图注 / 表格 / 公式 / 参考文献条目（无几何时 = 一个文本块） */
interface TextUnit {
  page: number;
  /** 末行所在页（跨页段落大于 page） */
  pageEnd: number;
  /** 文档流序号（1 起，单调递增） */
  order: number;
  text: string;
  /** 按页拆开的文本：依次是单元全文里属于各页的片段（跨页拼接处的分隔符不属于任何一页） */
  parts: LayoutTextPart[];
  role?: PaperTextRole;
}

interface UnitWithSection extends TextUnit {
  sectionId: string;
}

/** 章节起点：order 是该章节第一个单元的文档流序号 */
interface SectionStart {
  section: PaperSection;
  order: number;
}

export function assemblePaper(extraction: RawPdfExtraction): AssembledPaper {
  const pageCount = extraction.pageCount;
  const notes: string[] = [];
  const geometry = readGeometry(extraction);
  const layout = geometry === undefined ? undefined : analyzeSafely(extraction, geometry, notes);
  if (layout === undefined || geometry === undefined) {
    return assembleFromBlocks(extraction, pageCount, notes);
  }
  return assembleFromLayout(extraction, pageCount, layout, geometry, notes);
}

/** 版面分析 + 守恒校验：分析后保留的文字量不应明显少于原始提取，否则退回块文本组装 */
function analyzeSafely(
  extraction: RawPdfExtraction,
  geometry: PaperGeometry,
  notes: string[],
): LayoutAnalysis | undefined {
  try {
    const layout = analyzeLayout(extraction, geometry);
    const kept =
      layout.units.reduce((sum, unit) => sum + visibleCount(unit.text), 0) +
      layout.ledger.removed.reduce((sum, entry) => sum + visibleCount(entry.text), 0);
    const raw = extraction.blocks.reduce((sum, block) => sum + visibleCount(block.text), 0);
    if (raw !== 0 && kept < LAYOUT_RETENTION_MIN * raw) {
      notes.push(`版面分析后文字量异常（保留 ${kept} / 原始 ${raw} 个非空白字符），已退回块文本组装`);
      return undefined;
    }
    return layout;
  } catch (error) {
    notes.push(`版面分析失败（${error instanceof Error ? error.message : String(error)}），已退回块文本组装`);
    return undefined;
  }
}

// ---- 没有版面几何：原来的文本块流（行为与引入版面分析之前一致） ----

function assembleFromBlocks(extraction: RawPdfExtraction, pageCount: number, notes: string[]): AssembledPaper {
  const pages = buildPages(extraction.blocks, pageCount);
  const sections = buildSections(extraction, pages);
  const chunks = buildChunks(assignBlocksToSections(legacyUnits(extraction), sections), false);
  for (const section of sections) {
    section.charCount = chunks
      .filter((chunk) => chunk.sectionId === section.sectionId)
      .reduce((sum, chunk) => sum + chunk.charCount, 0);
  }
  return {
    title: extraction.title.trim() === "" ? undefined : extraction.title.trim(),
    abstract: extraction.abstract,
    pages,
    sections,
    chunks,
    extractionQuality: rateQuality(extraction, pageCount),
    abstractSectionId: sections.find((section) => ABSTRACT_TITLES.test(section.title))?.sectionId,
    referencesSectionId: sections.find((section) => REFERENCES_TITLES.test(section.title))
      ?.sectionId,
    notes,
  };
}

function legacyUnits(extraction: RawPdfExtraction): TextUnit[] {
  return extraction.blocks.map((block, index) => ({
    page: block.page,
    pageEnd: block.page,
    order: index + 1,
    text: block.text,
    parts: [{ page: block.page, text: block.text }],
  }));
}

/**
 * M6.4 retrieval 复用出口：blocks + TOC → pages / sections / block 章节归属。
 * 与 assemblePaper 的块流路径共用同一 section 推导链（TOC > 页内标题正则 > 整档兜底 +
 * References 补齐 + 页眉跳过），只省略 chunk 组装——retrieval chunker
 * （sources/chunks 管线）有自己的 token 预算 / overlap / 稳定 ID 规则。
 * 刻意保持「文本块流」口径：检索侧与文档解析侧的切块行为不随审稿侧的版面分析变化。
 */
export function deriveDocumentStructure(extraction: RawPdfExtraction): {
  pages: PaperPage[];
  sections: PaperSection[];
  blocks: Array<{ page: number; text: string; sectionId: string }>;
} {
  const pages = buildPages(extraction.blocks, extraction.pageCount);
  const sections = buildSections(extraction, pages);
  const blocks = assignBlocksToSections(legacyUnits(extraction), sections).map((unit) => ({
    page: unit.page,
    text: unit.text,
    sectionId: unit.sectionId,
  }));
  return { pages, sections, blocks };
}

// ---- 有版面几何：逻辑文本单元 + 锚点章节归属 + 前置部分 ----

function assembleFromLayout(
  extraction: RawPdfExtraction,
  pageCount: number,
  layout: LayoutAnalysis,
  geometry: PaperGeometry,
  notes: string[],
): AssembledPaper {
  const layoutUnits = layout.units;
  const body = buildSections(extraction, buildPages(layoutUnits.flatMap((unit) => unit.parts), pageCount));
  const resolved = resolveSectionBoundaries(layoutUnits, body, extraction.toc, geometry);
  const firstMainOrder = firstMainStart(layoutUnits, body, resolved);
  const frontMatter = tagFrontMatter(layoutUnits, firstMainOrder);
  // tagFrontMatter 会改写单元角色，所以在他之后再把单元转成归属 / 分块用的形状
  const units: TextUnit[] = layoutUnits.map(toTextUnit);

  // 前置部分各自成节（中英文摘要各有独立 ID）；TOC / 标题正则已经有同语言的摘要节时不重复
  const front: Array<{ section: PaperSection; start: number; end: number }> = [];
  for (const group of frontMatter.groups) {
    const language = abstractLanguage(group.title);
    if (body.some((section) => ABSTRACT_TITLES.test(section.title) && abstractLanguage(section.title) === language)) {
      continue;
    }
    // 组尾收到最后一个前置单元：摘要之后、正文之前的其他内容（目录页等）不并入摘要节
    let endIndex = group.endIndex;
    while (endIndex > group.startIndex && isLeftoverRole(layoutUnits[endIndex]!.role)) {
      endIndex -= 1;
    }
    const first = layoutUnits[group.startIndex]!;
    const last = layoutUnits[endIndex]!;
    front.push({
      section: {
        sectionId: "",
        title: group.title,
        level: 1,
        pageStart: first.page,
        pageEnd: Math.max(first.page, last.pageEnd),
        charCount: 0,
        source: "front-matter",
      },
      start: first.order,
      end: last.order,
    });
  }

  const mainStarts: SectionStart[] = [];
  resolved.forEach((boundary, index) => {
    if (boundary !== undefined) {
      mainStarts.push({ section: body[index]!, order: boundary.order });
    }
  });
  const firstMainSection = mainStarts
    .filter((start) => !ABSTRACT_TITLES.test(start.section.title))
    .sort((left, right) => left.order - right.order)[0]?.section;
  // 前置各节之后、正文第一章标题之前若还有内容（章节标题没能定位到具体单元时会这样），
  // 归正文第一章，不留在最后一个摘要节里
  const coveredEnd = front.reduce((max, entry) => Math.max(max, entry.end), 0);
  const leftover: SectionStart[] =
    firstMainSection !== undefined && coveredEnd + 1 < firstMainOrder
      ? [{ section: firstMainSection, order: coveredEnd + 1 }]
      : [];
  const sections: PaperSection[] = [...front.map((entry) => entry.section), ...body];
  sections.forEach((section, index) => {
    section.sectionId = `SEC${String(index + 1).padStart(2, "0")}`;
  });
  const starts: SectionStart[] = [
    ...front.map((entry) => ({ section: entry.section, order: entry.start })),
    ...leftover,
    ...mainStarts.map((start) => ({ section: start.section, order: start.order })),
  ];

  const assigned = assignUnitsByStarts(units, sections, starts);
  const chunks = buildChunks(assigned, true);
  for (const section of sections) {
    section.charCount = chunks
      .filter((chunk) => chunk.sectionId === section.sectionId)
      .reduce((sum, chunk) => sum + chunk.charCount, 0);
    const owned = assigned.filter((unit) => unit.sectionId === section.sectionId);
    if (owned.length > 0) {
      section.pageEnd = Math.max(section.pageStart, ...owned.map((unit) => unit.pageEnd));
    }
  }

  const abstractSectionId = sections.find((section) => ABSTRACT_TITLES.test(section.title))?.sectionId;
  const abstractFromSection =
    frontMatter.abstract === undefined && abstractSectionId !== undefined
      ? assigned
          .filter((unit) => unit.sectionId === abstractSectionId && !NON_ABSTRACT_ROLES.has(unit.role))
          .map((unit) => unit.text)
          .join("\n\n")
      : "";
  return {
    title: pickTitle(layoutUnits, frontMatter.title, firstMainOrder, layout.ledger.bodyFontSize) ??
      (extraction.title.trim() === "" ? undefined : extraction.title.trim()),
    ...(frontMatter.englishTitle !== undefined ? { englishTitle: frontMatter.englishTitle } : {}),
    abstract: frontMatter.abstract ?? (abstractFromSection !== "" ? abstractFromSection : extraction.abstract),
    pages: buildPages(units.flatMap((unit) => unit.parts), pageCount),
    sections,
    chunks,
    extractionQuality: rateQuality(extraction, pageCount),
    abstractSectionId,
    referencesSectionId: sections.find((section) => REFERENCES_TITLES.test(section.title))?.sectionId,
    layout: layout.ledger,
    notes,
  };
}

function toTextUnit(unit: LayoutUnit): TextUnit {
  return {
    page: unit.page,
    pageEnd: unit.pageEnd,
    order: unit.order,
    text: unit.text,
    parts: unit.parts,
    role: unit.role,
  };
}

/** 摘要节标题的语言（「摘要」/「Abstract」） */
function abstractLanguage(title: string): "zh" | "en" {
  return /^\s*摘/u.test(title) ? "zh" : "en";
}

/** 这两种角色是普通正文 / 标题：出现在前置部分里说明摘要已经结束 */
function isLeftoverRole(role: PaperTextRole | undefined): boolean {
  return role === "body" || role === "heading";
}

/** 摘要正文之外的角色（题名、作者、摘要标签、关键词、图表公式 …） */
const NON_ABSTRACT_ROLES = new Set<PaperTextRole | undefined>([
  "title",
  "english-title",
  "author",
  "abstract-label",
  "heading",
]);

/**
 * 正文第一章起点的文档流序号（前置部分 = 序号小于它的全部单元）。
 * 只认定位到具体单元的边界：页级边界落在首页时会把题名摘要也算进正文。
 * 一个都定位不到时，取首个章节起始页之后的第一个单元。
 */
function firstMainStart(
  units: LayoutUnit[],
  sections: ReadonlyArray<{ title: string; pageStart: number }>,
  resolved: ReadonlyArray<{ order: number; precise: boolean } | undefined>,
): number {
  const precise = resolved.flatMap((boundary, index) =>
    boundary !== undefined && boundary.precise && !ABSTRACT_TITLES.test(sections[index]!.title)
      ? [boundary.order]
      : [],
  );
  if (precise.length > 0) {
    return Math.min(...precise);
  }
  const firstPage = sections.length > 0 ? Math.min(...sections.map((section) => section.pageStart)) : 1;
  return units.find((unit) => unit.page > firstPage)?.order ?? Number.MAX_SAFE_INTEGER;
}

/** 题名：前置部分里字号最大的那个单元（多行题名已拼成一句）；不像题名就退回解析器给的 */
function pickTitle(
  units: LayoutUnit[],
  tagged: string | undefined,
  firstMainOrder: number,
  bodySize: number,
): string | undefined {
  if (tagged !== undefined && plausibleTitle(tagged)) {
    return tagged;
  }
  let best: LayoutUnit | undefined;
  for (const unit of units) {
    if (unit.order >= firstMainOrder) {
      break;
    }
    if (unit.page !== 1 || unit.role === "author" || unit.rows > 4 || visibleCount(unit.text) < 4) {
      continue;
    }
    if (unit.size >= 1.15 * bodySize && (best === undefined || unit.size > best.size)) {
      best = unit;
    }
  }
  return best !== undefined && plausibleTitle(best.text) ? best.text : undefined;
}

/** 与解析器 largest_font_line 同一条启发式：纯数字 / 含 @ / arXiv 标识 / 文件名都不是题名 */
function plausibleTitle(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3 || trimmed.length > 300 || /^[\d\s]+$/.test(trimmed) || trimmed.includes("@")) {
    return false;
  }
  const lowered = trimmed.toLowerCase();
  return !lowered.startsWith("arxiv:") && !/\.(docx?|tex)$/i.test(lowered);
}

/**
 * 单元 → 章节：归「最后一个起点不晚于该单元的章节」。页中节标题之前的正文因此留在
 * 上一章，不再因为「这一页有新章节开始」被整页切走。第一个起点之前的单元归第一节。
 */
function assignUnitsByStarts(
  units: TextUnit[],
  sections: PaperSection[],
  starts: SectionStart[],
): UnitWithSection[] {
  if (sections.length === 0) {
    return [];
  }
  const ordered = starts
    .map((start, index) => ({ ...start, index }))
    .sort((left, right) => left.order - right.order || left.index - right.index);
  // 起点必须随文档前进：同一个单元上只会开始一章（其余章节无文本）
  const monotonic = ordered.filter((start, index) => index === 0 || start.order > ordered[index - 1]!.order);
  let cursor = -1;
  return units.map((unit) => {
    while (cursor + 1 < monotonic.length && monotonic[cursor + 1]!.order <= unit.order) {
      cursor += 1;
    }
    return { ...unit, sectionId: (cursor === -1 ? sections[0]! : monotonic[cursor]!.section).sectionId };
  });
}

// ---- 章节推导（TOC > 页内标题正则 > 整档兜底） ----

const ABSTRACT_TITLES = /^(abstract|摘要)\s*$/i;
/** 中文期刊双语节标题（CJIG 实测版式）：「参考文献（References）」/「参考文献(References)」 */
const BILINGUAL_REFERENCE_SUFFIX = /(?:\s*[（(]\s*(?:references|bibliography)\s*[)）])?/;
const REFERENCES_TITLES = new RegExp(
  `^(?:\\d{1,2}\\s*[.、]?\\s*)?(references|bibliography|参考文献|reference list)${BILINGUAL_REFERENCE_SUFFIX.source}\\s*$`,
  "i",
);

// ---- pages ----

function buildPages(parts: ReadonlyArray<{ page: number; text: string }>, pageCount: number): PaperPage[] {
  const byPage = new Map<number, string[]>();
  for (const part of parts) {
    const list = byPage.get(part.page) ?? [];
    list.push(part.text);
    byPage.set(part.page, list);
  }
  const pages: PaperPage[] = [];
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const text = (byPage.get(pageNumber) ?? []).join("\n\n");
    pages.push({
      pageId: `P${String(pageNumber).padStart(3, "0")}`,
      pageNumber,
      text,
      charCount: text.length,
    });
  }
  return pages;
}

// ---- sections ----

function buildSections(extraction: RawPdfExtraction, pages: PaperPage[]): PaperSection[] {
  let sections: PaperSection[];
  if (extraction.toc.length >= 2) {
    sections = sectionsFromToc(extraction.toc, extraction.pageCount);
  } else {
    const headingSections = sectionsFromHeadings(pages);
    sections =
      headingSections.length >= 2
        ? headingSections
        : [
            {
              sectionId: "SEC01",
              title: "Whole Document",
              level: 1,
              pageStart: 1,
              pageEnd: extraction.pageCount,
              charCount: 0,
              source: "whole-document",
            },
          ];
  }
  // TOC 常缺 References 书签（引用提取的关键 section）：标题行 + [n] 条目双重确认后补齐
  if (!sections.some((section) => REFERENCES_TITLES.test(section.title))) {
    const referencesPage = findReferencesPage(pages);
    if (referencesPage !== undefined) {
      sections.push({
        sectionId: `SEC${String(sections.length + 1).padStart(2, "0")}`,
        title: "References",
        level: 1,
        pageStart: referencesPage,
        pageEnd: extraction.pageCount,
        charCount: 0,
        source: "heading-pattern",
      });
    }
  }
  return dedupeSections(sections);
}

/** 找 References 章节首页：标题行独立成行 + 页内含 [n] 条目标记（双条件降误报；中英文/双语标题都算） */
function findReferencesPage(pages: PaperPage[]): number | undefined {
  const titleLine = new RegExp(
    `^\\s*(?:references|bibliography|参考文献)${BILINGUAL_REFERENCE_SUFFIX.source}\\s*$`,
    "im",
  );
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    if (!titleLine.test(page.text)) {
      continue;
    }
    if (/[\[［]\d{1,3}[\]］]/.test(page.text)) {
      return page.pageNumber;
    }
    // author-year 风格：参考文献条目常从标题页流到下一页——证据窗口取标题页+次页
    const next = pages[i + 1];
    const yearEvidence =
      countYearTokens(page.text) + (next !== undefined ? countYearTokens(next.text) : 0);
    if (yearEvidence >= 4) {
      return page.pageNumber;
    }
  }
  return undefined;
}

/**
 * 页内 19xx/20xx 年份 token 计数。
 * M15.11：author-year 引用风格（ICLR/NeurIPS 模板）的参考文献页没有 [n] 标记，
 * 旧双条件在此类页面上永远不满足 → references 恒为 0。年份密度作为第二证据：
 * 标题行独立成行仍是主条件，正文页偶现年份不会单独触发。
 */
function countYearTokens(text: string): number {
  return (text.match(/\b(?:19|20)\d{2}\b/g) ?? []).length;
}

/** TOC outline → sections（权威路径） */
function sectionsFromToc(
  toc: Array<[number, string, number]>,
  pageCount: number,
): PaperSection[] {
  const sections: PaperSection[] = [];
  for (let index = 0; index < toc.length; index += 1) {
    const [level, rawTitle, startPage] = toc[index]!;
    const title = rawTitle.trim();
    if (title === "") {
      continue;
    }
    const nextStart = toc
      .slice(index + 1)
      .find(([, , next]) => next >= startPage)?.[2] ?? pageCount;
    const pageStart = Math.max(1, startPage);
    const pageEnd = Math.max(pageStart, Math.min(pageCount, nextStart));
    sections.push({
      sectionId: `SEC${String(sections.length + 1).padStart(2, "0")}`,
      title,
      level: Math.max(1, level),
      pageStart,
      pageEnd,
      charCount: 0,
      source: "toc",
    });
  }
  return dedupeSections(sections);
}

/**
 * 页内标题正则 → sections（无 TOC 的兜底）。
 * 覆盖英文编号章节 + 常见专名章节，以及中文论文的「1 引言」「第三章 方法」「参考文献」等形态。
 */
const ENGLISH_HEADING =
  /^\s*(?:(\d{1,2})(?:\.\d{1,2})*\.?\s+)?(abstract|introduction|related work|background|preliminar\w*|method(s|ology)?|approach|experiment(s|al results)?|evaluation|results|discussion|conclusion(s)?|acknowledg\w*|references|bibliography)\s*$/im;
const CHINESE_HEADING =
  /^\s*(?:第[一二三四五六七八九十\d]{1,3}[章节]|\d{1,2}(?:\.\d{1,2})*[.、]?)?\s*(摘要|引言|绪论|前言|研究背景|相关工作|相关研究|背景|方法|研究方法|模型|实验|实验与分析|实验结果|结果|结果与分析|讨论|结论|总结|结论与展望|致谢|参考文献)\s*$/m;

function sectionsFromHeadings(pages: PaperPage[]): PaperSection[] {
  const found: Array<{ title: string; page: number }> = [];
  for (const page of pages) {
    for (const pattern of [ENGLISH_HEADING, CHINESE_HEADING]) {
      const match = pattern.exec(page.text);
      if (match === null) {
        continue;
      }
      // 两个 pattern 的章节名都是最后一个捕获组（英文 pattern 前面还有编号组）
      const title = (match[match.length - 1] ?? "").trim();
      if (title !== "" && !found.some((entry) => entry.title.toLowerCase() === title.toLowerCase())) {
        found.push({ title, page: page.pageNumber });
      }
    }
  }
  if (found.length < 2) {
    return [];
  }
  const pageCount = pages.length;
  return found.map((entry, index) => ({
    sectionId: `SEC${String(index + 1).padStart(2, "0")}`,
    title: entry.title,
    level: 1,
    pageStart: entry.page,
    pageEnd: Math.max(entry.page, found[index + 1]?.page ?? pageCount),
    charCount: 0,
    source: "heading-pattern" as const,
  }));
}

/** 同页同标题（书签+页首重复出现）去重，保持顺序 */
function dedupeSections(sections: PaperSection[]): PaperSection[] {
  const seen = new Set<string>();
  const out: PaperSection[] = [];
  for (const section of sections) {
    const key = `${section.title.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ ...section, sectionId: `SEC${String(out.length + 1).padStart(2, "0")}` });
  }
  return out;
}

// ---- 块流路径的章节归属（无版面几何时使用） ----

/**
 * block → section。
 *
 * TOC 只有页级粒度：同一页上常有多个章节（中文论文尤其密集，26 页 36 节）。
 * 只按页区间归属会把整页文本都记到最后一个开始于该页的章节上，其余章节变成
 * "无文本"而被审阅跳过。这里按文档顺序扫描 block：进入新页时先把该页开始的
 * 章节按顺序排队，遇到与队首章节标题匹配的标题行就切换归属；找不到标题行时
 * 退回页级归属（该页最后开始的章节）。
 */
function assignBlocksToSections(units: TextUnit[], sections: PaperSection[]): UnitWithSection[] {
  if (sections.length === 0) {
    return [];
  }
  const startingOnPage = new Map<number, PaperSection[]>();
  for (const section of sections) {
    startingOnPage.set(section.pageStart, [...(startingOnPage.get(section.pageStart) ?? []), section]);
  }

  const result: UnitWithSection[] = [];
  let current: PaperSection | undefined;
  let pending: PaperSection[] = [];
  let currentPage = -1;

  for (const unit of units) {
    if (unit.page !== currentPage) {
      currentPage = unit.page;
      pending = [...(startingOnPage.get(unit.page) ?? [])];
      // 跨页延续：上一页的归属章节若仍覆盖本页则沿用，否则取覆盖本页且最早开始的章节
      if (current === undefined || unit.page > current.pageEnd) {
        current = sections.find((section) => unit.page >= section.pageStart && unit.page <= section.pageEnd) ?? current;
      }
      // 本页只有一个（或没有）新章节且当前章节不覆盖本页：直接切换，不必等标题行
      if (pending.length === 1 && (current === undefined || unit.page > current.pageEnd || current.pageStart < unit.page)) {
        const only = pending[0]!;
        if (current === undefined || only.pageStart > current.pageStart) {
          current = only;
          pending = [];
        }
      }
    }
    // 标题行匹配：队列里排在前面的章节先生效（顺序即文档顺序）。
    // 页眉 / 页脚（"3 实验与结果 10"：章节名 + 页码）会命中本页将开始的章节名，必须跳过
    const headingIndex = isRunningHeader(unit.text) ? -1 : pending.findIndex((section) => isHeadingBlock(unit.text, section.title));
    if (headingIndex !== -1) {
      current = pending[headingIndex]!;
      pending = pending.slice(headingIndex + 1);
    }
    if (current === undefined) {
      current = sections[0]!;
    }
    result.push({ ...unit, sectionId: current.sectionId });
  }
  return result;
}

/**
 * block 是否就是某章节的标题（去编号 / 空白 / 全角标点后前缀相等，且块很短）。
 * pymupdf 常把编号与标题拆成两行（"2.2\nYOLOv11 …"），所以按整块比较而不是首行。
 * 页眉（"2 方法 7"）也会命中章节名，但只对"本页开始的章节"做匹配，所以不会误切。
 */
function isHeadingBlock(blockText: string, sectionTitle: string): boolean {
  if (blockText.length > 120) {
    return false;
  }
  const normalizedBlock = normalizeHeading(blockText);
  const normalizedTitle = normalizeHeading(sectionTitle);
  if (normalizedTitle.length < 2 || normalizedBlock.length === 0) {
    return false;
  }
  return normalizedBlock === normalizedTitle || normalizedBlock.startsWith(normalizedTitle) || normalizedTitle.startsWith(normalizedBlock);
}

/** 页眉 / 页脚：2-3 行，末行只是页码 */
function isRunningHeader(blockText: string): boolean {
  const lines = blockText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const isPageNumber = (line: string) => /^\d{1,4}$/.test(line);
  // 页码在末行（"3 / 实验与结果 / 10"）；编号标题是编号在首行、标题在末行（"2 / 方法"），不能误判
  const last = lines[lines.length - 1] ?? "";
  return lines.length >= 2 && lines.length <= 3 && isPageNumber(last) && lines.some((line) => !isPageNumber(line));
}

function normalizeHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*(?:第[一二三四五六七八九十\d]{1,3}[章节]|[\d.．]+|[ivx]+\.)\s*/i, "")
    .replace(/[\s　:：、,，.。()（）\-—–_]/g, "");
}

// ---- chunks ----

interface ChunkBuild {
  pageStart: number;
  pageEnd: number;
  sectionId: string;
  parts: string[];
  /** 当前 chunk 正文的字符数（含单元之间的空行分隔） */
  length: number;
  units: PaperChunkUnit[];
}

/**
 * 连续同 section 单元聚合为 chunk（目标 ~1800、硬上限 2600 字符）。
 * withLedger = true 时给每个 chunk 记 units：各单元（跨页单元按页拆开）在 chunk.text
 * 里的页码与字符区间。块流路径不带（与引入版面分析之前的产物一致）。
 */
function buildChunks(units: UnitWithSection[], withLedger: boolean): PaperChunk[] {
  const chunks: PaperChunk[] = [];
  let current: ChunkBuild | null = null;

  for (const unit of units) {
    if (current !== null) {
      const joinedLength = current.length + unit.text.length + 2;
      const sameSection = current.sectionId === unit.sectionId;
      if (!sameSection || joinedLength > CHUNK_MAX_CHARS || (sameSection && joinedLength > CHUNK_TARGET_CHARS && current.parts.length >= 2)) {
        chunks.push(flushChunk(current, withLedger, chunks.length));
        current = null;
      }
    }
    if (current === null) {
      current = {
        pageStart: unit.page,
        pageEnd: unit.pageEnd,
        sectionId: unit.sectionId,
        parts: [],
        length: 0,
        units: [],
      };
    }
    appendUnit(current, unit, withLedger);
  }
  if (current !== null) {
    chunks.push(flushChunk(current, withLedger, chunks.length));
  }
  return chunks;
}

function appendUnit(build: ChunkBuild, unit: UnitWithSection, withLedger: boolean): void {
  if (build.parts.length > 0) {
    build.length += 2;
  }
  const offset = build.length;
  build.parts.push(unit.text);
  build.length += unit.text.length;
  build.pageEnd = unit.pageEnd;
  if (withLedger) {
    build.units.push(...unitOffsets(unit, offset, build.units[build.units.length - 1]?.end ?? 0));
  }
}

/**
 * 单元各页的文本在 chunk 里的位置，首尾相接（从前一条的结尾接起，所以单元之间的空行、
 * 跨页拼接处的分隔符都归在后一段里）。各页文本按「从上一段之后查找」在单元全文里定位：
 * 跨页拼接处可能插入了分隔符，不能靠累加长度。
 */
function unitOffsets(unit: TextUnit, offset: number, cursor: number): PaperChunkUnit[] {
  const entries: PaperChunkUnit[] = [];
  let searched = 0;
  for (const part of unit.parts) {
    if (part.text === "") {
      continue;
    }
    const start = unit.text.indexOf(part.text, searched);
    if (start === -1) {
      // 分页文本与单元全文对不上（不应出现）：这个单元不给位置，退回页级 provenance
      return [];
    }
    const end = offset + start + part.text.length;
    entries.push({
      page: part.page,
      start: cursor,
      end,
      ...(unit.role !== undefined ? { role: unit.role } : {}),
    });
    cursor = end;
    searched = start + part.text.length;
  }
  return entries;
}

function flushChunk(build: ChunkBuild, withLedger: boolean, index: number): PaperChunk {
  const text = build.parts.join("\n\n");
  // 位置台账必须首尾相接覆盖整个 chunk 文本；对不上就整体不给（退回页级 provenance）
  const units = withLedger && ledgerIsContiguous(build.units, text.length) ? build.units : undefined;
  return {
    chunkId: `C${String(index + 1).padStart(4, "0")}`,
    sequence: index + 1,
    pageStart: build.pageStart,
    pageEnd: build.pageEnd,
    sectionId: build.sectionId,
    text,
    charCount: text.length,
    ...(units !== undefined ? { units } : {}),
  };
}

function ledgerIsContiguous(units: PaperChunkUnit[], length: number): boolean {
  if (units.length === 0) {
    return false;
  }
  let cursor = 0;
  for (const unit of units) {
    if (unit.start !== cursor || unit.end <= unit.start) {
      return false;
    }
    cursor = unit.end;
  }
  return cursor === length;
}

// ---- quality ----

function rateQuality(extraction: RawPdfExtraction, pageCount: number): "good" | "partial" | "poor" {
  const avg = extraction.totalChars / Math.max(1, pageCount);
  const fullText = extraction.blocks.map((block) => block.text).join("");
  const ratio = printableRatio(fullText);
  if (avg >= 300 && ratio >= 0.7) {
    return "good";
  }
  if (extraction.totalChars >= 60 && ratio >= 0.5) {
    return "partial";
  }
  return "poor";
}

function printableRatio(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let printable = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      ch === "\n" ||
      ch === "\t"
    ) {
      printable += 1;
    }
  }
  return printable / text.length;
}
