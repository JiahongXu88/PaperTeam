/**
 * 页眉页脚识别（只依据文本层几何，不靠「正则删所有数字 / 章节名」）。
 *
 * 证据链：
 *   1. 页码片段：页面上下 15% 的带内、整行就是页码形态（纯数字 / 罗马 / 「第 3 页」/
 *      「Page 3 of 12」），且与正文之间有明显的空白（页眉页脚下沿 / 上沿都留白）。
 *      单个数字不足以定论——必须成簇：位置相近、同一计数体系，且「页码值 = 页序 +
 *      同一常数偏移」在 ≥ 2~3 页上成立（前置罗马页码与正文阿拉伯页码各自成簇；
 *      奇偶页左右分排也各自成簇）。
 *   2. 同行伴随片段：与已确认页码同一基线、同一条带内的其它行（节名 / 刊名 / 日期）。
 *   3. 没有任何页码的文档：只认「同一位置、逐页重复的同一文本」。位置相同但文字
 *      不同的行不删——每节另起一页的论文，页顶的真实标题就在同一基线上。
 *
 * 永不删除：TOC 书签锚点落在其上的行（书签认定的节标题）。每个被移除的片段都进
 * 台账（原文 + 坐标 + 证据），可审计、可回放。
 */

import type { LLine, LayoutRemovedEntry, Metrics, PaperGeometry } from "./layoutTypes.js";
import { compact, visibleCount } from "./layoutText.js";

type Band = "header" | "footer";

interface Candidate {
  line: LLine;
  value: number;
  style: string;
  band: Band;
}

/** 页面上下各 15% 视为页眉 / 页脚带 */
const BAND_RATIO = 0.15;
const PAGE_NUMBER_ONLY = /^\s*[-–—|·•*~_=|/\\]*\s*(\d{1,4})\s*[-–—|·•*~_=|/\\]*\s*$/u;
const PAGE_NUMBER_BRACKETED = /^\s*[-–—|·•\s]*[[【|]?\s*(\d{1,4})\s*[\]】|]?\s*[-–—|·•\s]*$/u;
const PAGE_NUMBER_WORDS = /^\s*(?:(?:page|pages|p)\s*\.?\s*|第\s*)(\d{1,4})\s*(?:页|of\s*\d{1,4}|\s*\/\s*\d{1,4})?\s*[.．]?\s*$/i;
const ROMAN_ONLY = /^\s*[-–—|·•*~_=|/\\]*\s*([ivxlcdm]{1,7}|[IVXLCDM]{1,7})\s*[-–—|·•*~_=|/\\]*\s*$/u;

function romanValue(text: string): number {
  const digits: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  const lowered = text.toLowerCase();
  for (let index = 0; index < lowered.length; index += 1) {
    const current = digits[lowered[index]!] ?? 0;
    const next = digits[lowered[index + 1] ?? ""] ?? 0;
    total += next > current ? -current : current;
  }
  return total;
}

/** 文本是否是页码形态（纯数字 / 罗马 / 「第 3 页」/「Page 3 of 12」） */
export function parsePageNumber(text: string): { value: number; style: string } | undefined {
  const trimmed = text.trim();
  for (const pattern of [PAGE_NUMBER_ONLY, PAGE_NUMBER_BRACKETED, PAGE_NUMBER_WORDS]) {
    const match = pattern.exec(trimmed);
    if (match !== null && match[1] !== undefined) {
      return { value: Number.parseInt(match[1], 10), style: "arabic" };
    }
  }
  const roman = ROMAN_ONLY.exec(trimmed);
  // 单个 i / v / x / l / c / d / m 在版面里太常见：罗马页码至少两个字符才认
  if (roman !== null && roman[1] !== undefined && roman[1].length >= 2) {
    const value = romanValue(roman[1]);
    if (value > 0) {
      return { value, style: roman[1] === roman[1].toLowerCase() ? "roman-lower" : "roman-upper" };
    }
  }
  return undefined;
}

function bandOf(line: LLine, height: number): Band | undefined {
  if (line.bbox[3] <= height * BAND_RATIO) {
    return "header";
  }
  if (line.bbox[1] >= height * (1 - BAND_RATIO)) {
    return "footer";
  }
  return undefined;
}

function centerX(line: LLine): number {
  return (line.bbox[0] + line.bbox[2]) / 2;
}

/** 与页上其它文字之间有明显留白（页眉页脚的上下沿都不紧贴正文）；同一视觉行上的伴随片段不算 */
function isolated(line: LLine, pageLines: LLine[], bodySize: number): boolean {
  const clearance = 1.2 * bodySize;
  for (const other of pageLines) {
    if (other === line) {
      continue;
    }
    // 竖直方向与本行重叠 = 同一行上的其它片段（页眉里的节号 / 节名），它们由「同行伴随」规则处理
    if (other.bbox[1] < line.bbox[3] && other.bbox[3] > line.bbox[1]) {
      continue;
    }
    const gap = Math.max(other.bbox[1] - line.bbox[3], line.bbox[1] - other.bbox[3], 0);
    if (gap < clearance) {
      return false;
    }
  }
  return true;
}

function looksLikeHeading(line: LLine, bodySize: number): boolean {
  return visibleCount(line.text) <= 80 && (line.bold || line.size >= bodySize * 1.08);
}

/** 字号明显大于正文：页码不会比正文大，但章节标题里的编号会（「2 方法」的 2 是标题的一部分） */
function largerThanBody(line: LLine, bodySize: number): boolean {
  return line.size >= bodySize * 1.08;
}

/** 识别并标记页眉页脚；返回台账条目 */
export function detectRunningElements(lines: LLine[], geometry: PaperGeometry, metrics: Metrics): LayoutRemovedEntry[] {
  const pageCount = geometry.pageSizes.length;
  const byPage = new Map<number, LLine[]>();
  for (const line of lines) {
    if (line.legacy || line.rotated) {
      continue;
    }
    const list = byPage.get(line.page);
    if (list === undefined) {
      byPage.set(line.page, [line]);
    } else {
      list.push(line);
    }
  }
  const heightOf = (page: number): number => geometry.pageSizes[page - 1]?.h ?? 0;

  // ---- 1. 页码片段成簇 ----
  const candidates: Candidate[] = [];
  for (const [page, pageLines] of byPage) {
    const height = heightOf(page);
    for (const line of pageLines) {
      const band = bandOf(line, height);
      if (band === undefined || line.anchored || largerThanBody(line, metrics.bodySize) || !isolated(line, pageLines, metrics.bodySize)) {
        continue;
      }
      const parsed = parsePageNumber(line.text);
      if (parsed !== undefined) {
        candidates.push({ line, value: parsed.value, style: parsed.style, band });
      }
    }
  }
  const confirmed = new Set<LLine>();
  const minPages = pageCount <= 3 ? 2 : 3;
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.band}:${candidate.style}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [candidate]);
    } else {
      group.push(candidate);
    }
  }
  for (const group of groups.values()) {
    group.sort((left, right) => centerX(left.line) - centerX(right.line));
    let run: Candidate[] = [];
    for (const candidate of group) {
      const previous = run[run.length - 1];
      if (previous !== undefined && Math.abs(centerX(candidate.line) - centerX(previous.line)) > 4) {
        confirmPageNumberRun(run, minPages, confirmed);
        run = [];
      }
      run.push(candidate);
    }
    confirmPageNumberRun(run, minPages, confirmed);
  }

  const removed: LayoutRemovedEntry[] = [];
  for (const candidate of candidates) {
    if (!confirmed.has(candidate.line)) {
      continue;
    }
    candidate.line.removed = candidate.band;
    removed.push({
      page: candidate.line.page,
      bbox: candidate.line.bbox,
      text: candidate.line.text,
      kind: candidate.band,
      evidence: "page-number-sequence",
    });
  }

  // ---- 2. 同行伴随片段 ----
  for (const [page, pageLines] of byPage) {
    const height = heightOf(page);
    const numbers = pageLines.filter((line) => confirmed.has(line));
    for (const line of pageLines) {
      const band = bandOf(line, height);
      // 与页码同行、但字号明显大于正文的行是真实标题（页顶的「2 方法」），不是页眉伴随行
      if (numbers.length === 0 || band === undefined || line.removed !== undefined || line.anchored || largerThanBody(line, metrics.bodySize)) {
        continue;
      }
      const sameRow = numbers.some(
        (number) =>
          bandOf(number, height) === band && Math.abs(line.originY - number.originY) <= 0.6 * Math.max(line.size, number.size),
      );
      if (sameRow) {
        line.removed = band;
        removed.push({ page: line.page, bbox: line.bbox, text: line.text, kind: band, evidence: "same-row-as-page-number" });
      }
    }
  }

  // ---- 3. 无页码文档：同一位置逐页重复的同一文本 ----
  const repeated = new Map<string, LLine[]>();
  for (const [page, pageLines] of byPage) {
    const height = heightOf(page);
    for (const line of pageLines) {
      const band = bandOf(line, height);
      const text = compact(line.text);
      if (band === undefined || line.removed !== undefined || line.anchored) {
        continue;
      }
      if (text.length < 2 || text.length > 120 || looksLikeHeading(line, metrics.bodySize)) {
        continue;
      }
      const key = `${band}:${text}:${Math.round(centerX(line) / 4)}:${Math.round(line.originY / 4)}`;
      const group = repeated.get(key);
      if (group === undefined) {
        repeated.set(key, [line]);
      } else {
        group.push(line);
      }
    }
  }
  const repeatPages = Math.max(3, Math.ceil(0.34 * pageCount));
  for (const group of repeated.values()) {
    if (new Set(group.map((line) => line.page)).size < repeatPages) {
      continue;
    }
    for (const line of group) {
      const band = bandOf(line, heightOf(line.page));
      if (band === undefined) {
        continue;
      }
      line.removed = band;
      removed.push({ page: line.page, bbox: line.bbox, text: line.text, kind: band, evidence: "repeated-text-position" });
    }
  }

  removed.sort((left, right) => left.page - right.page || left.bbox[1] - right.bbox[1] || left.bbox[0] - right.bbox[0]);
  return removed;
}

/** 一簇位置相近的页码候选：簇内众数偏移在足够多的页上成立才确认 */
function confirmPageNumberRun(run: Candidate[], minPages: number, confirmed: Set<LLine>): void {
  if (run.length < minPages) {
    return;
  }
  const offsets = new Map<number, Set<number>>();
  for (const candidate of run) {
    const offset = candidate.value - candidate.line.page;
    const pages = offsets.get(offset);
    if (pages === undefined) {
      offsets.set(offset, new Set([candidate.line.page]));
    } else {
      pages.add(candidate.line.page);
    }
  }
  let bestOffset = 0;
  let bestPages = 0;
  for (const [offset, pages] of offsets) {
    if (pages.size > bestPages) {
      bestOffset = offset;
      bestPages = pages.size;
    }
  }
  const distinctPages = new Set(run.map((candidate) => candidate.line.page)).size;
  // 偏移一致的页数达标，且这一簇确实以该偏移为主（不是一堆积木般的巧合数字）
  if (bestPages < minPages || bestPages < 0.5 * distinctPages) {
    return;
  }
  for (const candidate of run) {
    if (candidate.value - candidate.line.page === bestOffset) {
      confirmed.add(candidate.line);
    }
  }
}
