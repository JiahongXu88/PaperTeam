/**
 * PDF 版面分析入口（确定性、无模型）：pymupdf 的行级几何 → 逻辑文本单元 + 台账，
 * 以及依赖它的两件事——前置部分（题名 / 中英文摘要 / 关键词）识别与章节锚点解析。
 *
 * 为什么需要它：旧链路只拿「文本块流」（block = {page, text}），把版面信息全丢了——
 * 页眉页脚混进正文、页首整页切到新章节、一行一块导致句子被换行 / 分页割裂、
 * 行内上下标被拆成独立的块。这里只用文本层的几何事实做判断，全部可单测、可审计。
 *
 * 模块划分：
 *   layoutText            字符类别与拼接规则（中文断行 / 行末连字符 / 上下标渲染）
 *   layoutGeometry        几何字段校验（不合法 → 退回块流组装）
 *   layoutRunningElements 页眉页脚识别（证据进台账）
 *   layoutRows            行 / 栏 / 视觉行
 *   layoutUnits           段落 / 标题 / 图注 / 表格 / 公式 / 条目
 */

import type { RawPdfExtraction } from "./PdfParser.js";
import type { LayoutStats, LayoutUnit, PaperGeometry, PaperLayoutLedger } from "./layoutTypes.js";
import { buildRows, collectLines, documentMetrics, markAnchored, markTabular, assignColumns } from "./layoutRows.js";
import { detectRunningElements } from "./layoutRunningElements.js";
import { visibleCount } from "./layoutText.js";
import { buildUnits } from "./layoutUnits.js";

export type { LayoutAnalysis, LayoutRemovedEntry, LayoutStats, LayoutUnit, PaperLayoutLedger, PaperTextRole, Rect } from "./layoutTypes.js";
export { readGeometry } from "./layoutGeometry.js";
export type { PaperGeometry } from "./layoutTypes.js";

/** 版面分析主入口：几何 → 逻辑文本单元 + 台账 */
export function analyzeLayout(extraction: RawPdfExtraction, geometry: PaperGeometry): {
  units: LayoutUnit[];
  ledger: PaperLayoutLedger;
} {
  const lines = collectLines(extraction, geometry);
  const metrics = documentMetrics(lines);
  markAnchored(lines, geometry, metrics.bodySize);
  const removed = detectRunningElements(lines, geometry, metrics);
  assignColumns(lines, geometry, metrics.bodySize);
  const rows = buildRows(lines, metrics);
  markTabular(rows, metrics);
  const built = buildUnits(rows, metrics);
  const stats: LayoutStats = {
    lines: lines.length,
    units: built.units.length,
    paragraphs: built.units.filter((unit) => unit.role === "body" || unit.role === "reference" || unit.role === "caption").length,
    crossPageJoins: built.counters.crossPageJoins,
    crossColumnJoins: built.counters.crossColumnJoins,
    hyphenKept: built.counters.hyphenKept,
    hyphenDropped: built.counters.hyphenDropped,
    tableUnits: built.units.filter((unit) => unit.role === "table").length,
    equationUnits: built.units.filter((unit) => unit.role === "equation").length,
    rotatedLines: lines.filter((line) => line.rotated).length,
    pagesWithColumns: built.pagesWithColumns,
  };
  return {
    units: built.units,
    ledger: { version: 1, bodyFontSize: metrics.bodySize, linePitch: metrics.pitch, removed, stats },
  };
}

// ---- 前置部分：题名 / 中英文摘要 / 关键词 ----

// 标签之后是分隔符，或者直接紧跟中文正文：「摘要　课间…」「关键词　快递柜；…」
const LABEL_END = "(?=[\\s:：.．—–-]|$|[\\u4e00-\\u9fff])";
const ABSTRACT_LABEL = new RegExp(`^(?:摘\\s*要|abstract|a\\s?b\\s?s\\s?t\\s?r\\s?a\\s?c\\s?t)${LABEL_END}`, "i");
const ABSTRACT_LABEL_ONLY = /^(?:摘\s*要|abstract|a\s?b\s?s\s?t\s?r\s?a\s?c\s?t)[\s:：.．—–-]*$/i;
const KEYWORDS_LABEL = new RegExp(`^(?:关键词|关键字|key\\s?words?|index\\s?terms)${LABEL_END}`, "i");
const LABEL_SEPARATORS = /^[\s:：.．—–-]+/u;

/** 一个前置部分逻辑节（「摘要」或「Abstract」）覆盖的单元区间（含两端） */
export interface FrontMatterGroup {
  language: "zh" | "en";
  title: string;
  startIndex: number;
  endIndex: number;
}

export interface FrontMatter {
  title?: string;
  englishTitle?: string;
  abstract?: string;
  englishAbstract?: string;
  /** 按文档顺序；每组的单元区间连续、不重叠 */
  groups: FrontMatterGroup[];
}

function labelLanguage(text: string): "zh" | "en" | undefined {
  const trimmed = text.trimStart();
  if (/^摘/u.test(trimmed)) {
    return ABSTRACT_LABEL.test(trimmed) ? "zh" : undefined;
  }
  return ABSTRACT_LABEL.test(trimmed) ? "en" : undefined;
}

function stripLabel(text: string, label: RegExp): string {
  return text.trimStart().replace(label, "").replace(LABEL_SEPARATORS, "").trim();
}

/** 摘要标签之前、字号最大的居中单元 = 题名 */
function titleIndexOf(units: LayoutUnit[]): number | undefined {
  let best: number | undefined;
  units.forEach((unit, index) => {
    if (visibleCount(unit.text) < 4) {
      return;
    }
    if (best === undefined || unit.size > units[best]!.size) {
      best = index;
    }
  });
  return best;
}

/**
 * 给正文之前的单元标注角色并提取题名 / 摘要。没有任何摘要标签时返回空结果
 * （调用方保持旧行为：这些单元留在第一节里，题名 / 摘要用解析器的旧启发式）。
 * 直接修改 units[i].role。
 */
export function tagFrontMatter(units: LayoutUnit[], firstMainOrder: number): FrontMatter {
  const result: FrontMatter = { groups: [] };
  const front: Array<{ unit: LayoutUnit; index: number }> = [];
  units.forEach((unit, index) => {
    if (unit.order < firstMainOrder) {
      front.push({ unit, index });
    }
  });
  const labels = front.filter((entry) => labelLanguage(entry.unit.text) !== undefined);
  const first = labels[0];
  if (first === undefined) {
    return result;
  }
  const second = labels[1];
  // 第一组：摘要标签起，到关键词单元（含）止；没有关键词就到下一个题名般的居中大字前
  let firstEnd = first.index;
  for (let position = front.indexOf(first) + 1; position < front.length; position += 1) {
    const entry = front[position]!;
    if (second !== undefined && entry.index >= second.index) {
      break;
    }
    if (isTitleLike(entry.unit, first.unit.size)) {
      break;
    }
    firstEnd = entry.index;
    if (KEYWORDS_LABEL.test(entry.unit.text.trimStart())) {
      break;
    }
  }
  const before = front.filter((entry) => entry.index < first.index).map((entry) => entry.unit);
  const titleIndex = titleIndexOf(before);
  before.forEach((unit, position) => {
    unit.role = position === titleIndex ? "title" : "author";
  });
  result.title = titleIndex === undefined ? undefined : before[titleIndex]!.text;
  const firstLanguage = labelLanguage(first.unit.text)!;
  result.abstract = tagAbstractRun(front.filter((entry) => entry.index >= first.index && entry.index <= firstEnd).map((entry) => entry.unit));
  result.groups.push({
    language: firstLanguage,
    title: firstLanguage === "zh" ? "摘要" : "Abstract",
    startIndex: front[0]!.index,
    endIndex: firstEnd,
  });

  const rest = front.filter((entry) => entry.index > firstEnd);
  if (rest.length === 0 || second === undefined) {
    // 第二段摘要标签之前 / 没有第二段：剩余单元留在最后一组
    if (result.groups.length > 0) {
      result.groups[result.groups.length - 1]!.endIndex = rest.length > 0 ? rest[rest.length - 1]!.index : firstEnd;
    }
    rest.forEach((entry) => {
      if (entry.unit.role === "body" || entry.unit.role === "heading") {
        entry.unit.role = "author";
      }
    });
    return result;
  }
  const betweenEntries = rest.filter((entry) => entry.index < second.index);
  const between = betweenEntries.map((entry) => entry.unit);
  const englishIndex = titleIndexOf(between);
  between.forEach((unit, position) => {
    unit.role = position === englishIndex ? (result.title === undefined ? "title" : "english-title") : "author";
  });
  if (englishIndex !== undefined && result.title !== undefined) {
    result.englishTitle = between[englishIndex]!.text;
  } else if (englishIndex !== undefined) {
    result.title = between[englishIndex]!.text;
  }
  result.englishAbstract = tagAbstractRun(rest.filter((entry) => entry.index >= second.index).map((entry) => entry.unit));
  const secondLanguage = labelLanguage(second.unit.text)!;
  result.groups.push({
    language: secondLanguage,
    title: secondLanguage === "zh" ? "摘要" : "Abstract",
    // 两段摘要标签之间的内容（英文题名）跟着第二段走：英文题名与英文摘要同属一节
    startIndex: betweenEntries[0]?.index ?? second.index,
    endIndex: rest[rest.length - 1]!.index,
  });
  return result;
}

/** 题名般的单元：字号明显大于摘要正文、通栏居中 */
function isTitleLike(unit: LayoutUnit, abstractSize: number): boolean {
  return unit.size >= abstractSize * 1.15 && (unit.role === "heading" || unit.centered);
}

/** 标注一段摘要（标签 → 正文 → 关键词）里的单元角色，返回摘要正文 */
function tagAbstractRun(units: LayoutUnit[]): string | undefined {
  const texts: string[] = [];
  for (const unit of units) {
    const text = unit.text.trimStart();
    if (KEYWORDS_LABEL.test(text)) {
      unit.role = "keywords";
      // 关键词是摘要的收尾：之后的单元（目录页、正文 …）不属于摘要，角色保持原样
      break;
    }
    if (ABSTRACT_LABEL.test(text)) {
      unit.role = ABSTRACT_LABEL_ONLY.test(unit.text.trim()) ? "abstract-label" : "abstract";
      const body = stripLabel(unit.text, ABSTRACT_LABEL);
      if (body !== "") {
        texts.push(body);
      }
      continue;
    }
    if (unit.role === "body" || unit.role === "heading") {
      unit.role = "abstract";
      texts.push(unit.text);
    }
  }
  return texts.length > 0 ? texts.join("\n\n") : undefined;
}

// ---- 章节锚点 → 单元边界 ----

export interface SectionBoundary {
  /** 边界单元的文档流序号（该单元是章节的第一个单元） */
  order: number;
  page: number;
  /** true = 锚点 / 标题行定位到具体单元；false = 只有页级信息（该页第一个单元） */
  precise: boolean;
}

/** 标题文本归一：去编号、空白与标点后比较（书签标题与版面标题的编号写法常不同） */
export function normalizeHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*(?:第[一二三四五六七八九十\d]{1,3}[章节]|[\d.．]+|[ivx]+\.|[（(][一二三四五六七八九十\d]{1,4}[)）])\s*/i, "")
    .replace(/[\s　:：、,，.。()（）\-—–_]/g, "");
}

function headingMatches(unitText: string, title: string): boolean {
  const left = normalizeHeading(unitText);
  const right = normalizeHeading(title);
  if (left.length === 0 || right.length < 2) {
    return false;
  }
  return left === right || (left.startsWith(right) && left.length <= right.length + 12) || right.startsWith(left);
}

/**
 * 每个章节在单元流里的起点。有书签锚点时：锚点所在的单元就是章节的第一个单元（锚点
 * 以上的内容属于上一章，不会再被整页切走）；锚点落在单元之外时取它下方最靠上的单元，
 * 优先与书签标题对得上的。没有锚点时退回「页内标题文本匹配」，再不行才是页级。
 */
export function resolveSectionBoundaries(
  units: LayoutUnit[],
  sections: ReadonlyArray<{ title: string; pageStart: number; source: string }>,
  toc: ReadonlyArray<[number, string, number]>,
  geometry: PaperGeometry,
): Array<SectionBoundary | undefined> {
  const pageCount = geometry.pageSizes.length;
  const byPage = new Map<number, LayoutUnit[]>();
  for (const unit of units) {
    const list = byPage.get(unit.page);
    if (list === undefined) {
      byPage.set(unit.page, [unit]);
    } else {
      list.push(unit);
    }
  }
  const firstUnitOnOrAfter = (page: number): LayoutUnit | undefined => {
    for (let number = Math.max(1, page); number <= pageCount; number += 1) {
      const list = byPage.get(number);
      if (list !== undefined && list.length > 0) {
        return list[0];
      }
    }
    return undefined;
  };
  const claimed = new Set<number>();
  return sections.map((section) => {
    const page = Math.min(Math.max(1, section.pageStart), pageCount);
    const fallback = firstUnitOnOrAfter(page);
    if (fallback === undefined) {
      return undefined;
    }
    let anchor: { page: number; x: number; y: number } | null = null;
    let tocIndex = -1;
    if (section.source === "toc") {
      // 书签与章节按「同页 + 同标题」认领；标题写法对不上时退而认领同页第一个未认领的书签
      let index = toc.findIndex(
        (entry, position) =>
          !claimed.has(position) && entry[2] === page && headingMatches(section.title, entry[1]),
      );
      if (index === -1) {
        index = toc.findIndex((entry, position) => !claimed.has(position) && entry[2] === page);
      }
      if (index !== -1) {
        claimed.add(index);
        anchor = geometry.tocAnchors[index] ?? null;
        tocIndex = index;
      }
    }
    if (anchor !== null) {
      // 书签锚点所在的单元：markAnchored 已按横纵坐标选定，就是章节的第一个单元
      const anchoredUnit = units.find((unit) => unit.anchorIndexes.includes(tocIndex));
      if (anchoredUnit !== undefined) {
        return { order: anchoredUnit.order, page: anchoredUnit.page, precise: true };
      }
      // 锚点没有落在任何单元里（页边距 / 图表上）：取锚点以下、横向覆盖锚点的单元里最靠上的；
      // 其中优先选与书签标题对得上的
      const below = (byPage.get(anchor.page) ?? []).filter((unit) => unit.bbox[3] >= anchor.y - 2);
      const covering = below.filter((unit) => anchor.x >= unit.bbox[0] - 3 && anchor.x <= unit.bbox[2] + 3);
      const candidates = (covering.length > 0 ? covering : below).sort(
        (left, right) => left.bbox[1] - right.bbox[1] || left.order - right.order,
      );
      if (candidates.length > 0) {
        const matched = candidates
          .slice(0, 8)
          .find((unit) => (unit.role === "heading" || visibleCount(unit.text) <= 80) && headingMatches(unit.text, section.title));
        const chosen = matched ?? candidates[0]!;
        return { order: chosen.order, page: chosen.page, precise: matched !== undefined };
      }
      return { order: fallback.order, page: fallback.page, precise: false };
    }
    const onPage = (byPage.get(page) ?? []).find(
      (unit) => (unit.role === "heading" || visibleCount(unit.text) <= 80) && headingMatches(unit.text, section.title),
    );
    if (onPage !== undefined) {
      return { order: onPage.order, page: onPage.page, precise: true };
    }
    return { order: fallback.order, page: fallback.page, precise: false };
  });
}
