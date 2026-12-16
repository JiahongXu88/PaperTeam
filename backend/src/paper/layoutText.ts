/**
 * 版面文本的字符类别与拼接规则（纯函数，无 IO）。
 *
 * 行与行拼成段落时的空格 / 连字符取舍：
 * - 中文断行、中文标点之后：直接拼接（PDF 文本层的换行不是内容）；
 * - 行首是收尾标点 / 行尾是起首标点：直接拼接；
 * - 英文行末连字符：只有文档别处出现过「不带连字符的完整词」才认定是断词并去掉连字符；
 *   其余一律保留连字符（复合词、数值区间、拿不准的情况都不丢字符）。
 */

import type { RawPdfLine } from "./PdfParser.js";
import type { Counters } from "./layoutTypes.js";

const CJK_CHAR = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
/** 只出现在词 / 句内部之后的标点（行首出现说明是续行） */
const CLOSERS = "。，、；：？！）】》」』”’〕｝,.;:?!)]}%‰";
const OPENERS = "（【《「『“‘([{";
/** 中文 / 全角标点：其后直接续接 */
const CJK_PUNCT = "。，、；：？！）】》」』〕｝";

const LIGATURES: Record<string, string> = {
  "ﬀ": "ff",
  "ﬁ": "fi",
  "ﬂ": "fl",
  "ﬃ": "ffi",
  "ﬄ": "ffl",
  "ﬅ": "st",
  "ﬆ": "st",
};

export function isCjk(character: string | undefined): boolean {
  return character !== undefined && CJK_CHAR.test(character);
}

export function isCloser(character: string | undefined): boolean {
  return character !== undefined && CLOSERS.includes(character);
}

function isOpener(character: string | undefined): boolean {
  return character !== undefined && OPENERS.includes(character);
}

function isCjkPunct(character: string | undefined): boolean {
  return character !== undefined && CJK_PUNCT.includes(character);
}

/** 非空白字符数 */
export function visibleCount(text: string): number {
  let count = 0;
  for (const character of text) {
    if (!/\s/u.test(character)) {
      count += 1;
    }
  }
  return count;
}

export function compact(text: string): string {
  return text.replace(/\s+/g, "");
}

export function countCjk(text: string): number {
  let count = 0;
  for (const character of text) {
    if (CJK_CHAR.test(character)) {
      count += 1;
    }
  }
  return count;
}

/** 行文本 + 上下标区间 → 带 _{…} / ^{…} 标记的文本（软连字符与连字在此归一） */
export function renderLineText(raw: RawPdfLine): string {
  let text = raw.t;
  const scripts = [...(raw.sc ?? [])].sort((left, right) => right[0] - left[0]);
  let appliedFrom = text.length;
  for (const [start, end, kind] of scripts) {
    if (start < 0 || end > text.length || end <= start || start > appliedFrom) {
      continue;
    }
    const inner = text.slice(start, end).trim();
    if (inner === "") {
      continue;
    }
    text = `${text.slice(0, start)}${kind === 1 ? "^{" : "_{"}${inner}}${text.slice(end)}`;
    appliedFrom = start;
  }
  // 软连字符：行内（没在此断行）→ 删除；行尾 → 等同断词连字符（交给连字符规则）
  text = text.replace(/\u00ad(?=.)/gu, "").replace(/\u00ad$/u, "-");
  return normalizeLigatures(text).trim();
}

export function normalizeLigatures(text: string): string {
  return text.replace(/[ﬀ-ﬆ]/gu, (character) => LIGATURES[character] ?? character);
}

/** 同一视觉行内两个片段之间是否需要补空格（间隙已经很大时才调用） */
export function needsSpace(previous: string, next: string): boolean {
  const last = previous[previous.length - 1];
  const first = next[0];
  if (last === undefined || first === undefined) {
    return false;
  }
  if (isCloser(first) || isOpener(last)) {
    return false;
  }
  if ((isCjk(last) || isCjkPunct(last)) && (isCjk(first) || isCjkPunct(first) || first === "“" || first === "‘")) {
    return false;
  }
  return true;
}

/** 上一行文本与下一行文本拼成一个段落 */
export function joinText(previous: string, next: string, tokens: Set<string>, counters: Counters): string {
  const last = previous[previous.length - 1];
  const first = next[0];
  if (last === undefined) {
    return next;
  }
  if (first === undefined) {
    return previous;
  }
  if (isCloser(first) || isOpener(last)) {
    return previous + next;
  }
  if (last === "-") {
    return joinAfterHyphen(previous, next, tokens, counters);
  }
  if (isCjk(last) || isCjkPunct(last)) {
    return previous + next;
  }
  if (isCjk(first)) {
    // 拉丁 / 数字结尾接中文开头：不补空格（PDF 文本层里两者之间本来就没有空格）
    return previous + next;
  }
  return `${previous} ${next}`;
}

function joinAfterHyphen(previous: string, next: string, tokens: Set<string>, counters: Counters): string {
  const before = previous[previous.length - 2];
  const first = next[0];
  if (before === undefined || first === undefined) {
    return previous + next;
  }
  // 数值区间 / 页码范围：289- / 297
  if (/[0-9]/u.test(before)) {
    return previous + next;
  }
  if (/[A-Za-z]/u.test(before) && /^[a-z]/u.test(first)) {
    const prefix = /[A-Za-z][A-Za-z'’-]*-$/u.exec(previous)?.[0] ?? "-";
    const suffix = /^[a-z]+[A-Za-z'’-]*/u.exec(next)?.[0] ?? "";
    const fused = `${prefix.slice(0, -1)}${suffix}`.toLowerCase();
    if (suffix.length >= 2 && tokens.has(fused)) {
      counters.hyphenDropped += 1;
      return `${previous.slice(0, -1)}${next}`;
    }
  }
  // 复合词 / 拿不准：保留连字符，不丢字符
  counters.hyphenKept += 1;
  return previous + next;
}

/** 标题的多行（编号行 + 标题行，或两行长标题）拼接 */
export function joinHeadingText(previous: string, next: string): string {
  const last = previous[previous.length - 1];
  const first = next[0];
  if (last === undefined || first === undefined || isCloser(first)) {
    return previous + next;
  }
  return (isCjk(last) || isCjkPunct(last)) && (isCjk(first) || isCjkPunct(first)) ? previous + next : `${previous} ${next}`;
}
