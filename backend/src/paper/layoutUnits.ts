/**
 * 视觉行 → 逻辑文本单元（段落 / 标题 / 图注 / 表格 / 公式 / 参考文献条目）。
 *
 * 段落续接的判据只有版面事实：同一栏内行距连续、不是首行缩进的新段、上一行没有
 * 收尾（两端对齐版式里段末行必然留白）；跨栏 / 跨页只允许「上一栏的最后一行 →
 * 下一栏的第一行」且上一行必须顶到栏右缘。标题 / 图注 / 表格 / 公式 / 参考文献条目
 * 各自成单元，不与正文拼接——公式里的上下标片段、表格单元格不会被拼进句子。
 */

import type { Counters, LRow, LayoutTextPart, LayoutUnit, Metrics, PaperTextRole } from "./layoutTypes.js";
import { compact, countCjk, joinHeadingText, joinText, visibleCount } from "./layoutText.js";
import { rowCells } from "./layoutRows.js";

type UnitKind = "heading" | "caption" | "table" | "equation" | "reference" | "body";

interface OpenUnit {
  kind: UnitKind;
  rows: LRow[];
  /** 居中块（题名 / 作者 / 居中摘要）：后续行只要左右留白对称就续接 */
  centered: boolean;
  /** table 单元开头几行是表题（图注） */
  captionRows: number;
}

export interface BuiltUnits {
  units: LayoutUnit[];
  /** 与 units 一一对应的行（章节锚点匹配 / 调试用） */
  unitRows: LRow[][];
  counters: Counters;
  pagesWithColumns: number;
}

const NUMBERED_PREFIX =
  /^(?:第[一二三四五六七八九十百零\d]{1,4}[章节篇部分]|[（(][一二三四五六七八九十\d]{1,4}[)）]|\d{1,2}(?:\.\d{1,2}){0,3})(?![\d.])/;
/** 单独成行的章节编号（pymupdf 把编号与标题拆成两行）。括号形式只认中文数字：
 *  「（1）」是公式号 / 列表号，右缘单独成行时不是标题 */
const BARE_NUMBER =
  /^(?:\d{1,2}(?:\.\d{1,2}){0,3}|第[一二三四五六七八九十百零\d]{1,4}[章节篇部分]|[（(][一二三四五六七八九十]{1,4}[)）])$/;
const NAMED_HEADING =
  /^(?:abstract|references?|bibliography|acknowledg\w*|keywords|index terms|appendix|摘要|参考文献|致谢|目录|附录|关键词)$/i;
const CAPTION_LABEL_ZH = /^(?:图|表)\s*\d{1,3}(?:\s*[(（][a-z][)）])?\s*(?:[:：]|[.．—–](?!\d))/u;
const CAPTION_LABEL_EN = /^(?:fig\.?|figure|table|tab\.|algorithm|alg\.|scheme)\s*[ivxlc\d]{1,5}\s*(?:[:：]|[.．—–](?!\d))/i;
const CAPTION_LABEL_ONLY = /^(?:fig\.?|figure|table|图|表|algorithm)\s*[ivxlc\d]{1,5}$/i;
const CAPTION_LABEL_ZH_PLAIN = /^(?:图|表)\s*\d{1,3}(?![\d.])/u;
const REFERENCE_START = /^\s*[[［]\d{1,3}[\]］]/u;
const EQUATION_NUMBER_ONLY = /^\s*[(（]\d{1,3}[a-z]?[)）]\s*$/i;
/** 数学算子 / 关系符（ASCII 连字符不在内：它也是英文复合词的一部分） */
const MATH_OPERATOR = /[=+<>≤≥≈≠~|×·÷∑∏∫∂∇√∞±∓→←↔⇒⇔∝∈∉∪∩⊂⊇⊕⊗∅∀∃αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ−]/g;
const TERMINAL = /[。．.!?！？]$/;
const MID_PUNCT = /[,;:，；：]$/u;

/** 粗体 / 更大字号 / 居中的短行 + 编号或专名；书签锚点落在的行一定是标题 */
export function isHeading(row: LRow, bodySize: number): boolean {
  if (row.legacy || row.rotated || row.tabular) {
    return false;
  }
  if (row.anchored) {
    return true;
  }
  if (row.visible > 80) {
    return false;
  }
  const text = compact(row.text);
  // 只有编号的一行（pymupdf 把编号与标题拆成两行）
  if (BARE_NUMBER.test(text)) {
    return true;
  }
  const styled = row.bold || row.size >= bodySize * 1.08 || row.centered;
  if (!styled) {
    return false;
  }
  const prefix = NUMBERED_PREFIX.exec(text);
  if (prefix !== null) {
    const rest = text.slice(prefix[0].length);
    // 编号后面必须是文字：「1–8, 2023.」这样的数值 / 年份不是标题
    return rest.length >= 1 && rest.length <= 60 && !/[。；，]/u.test(rest) && LETTER.test(rest);
  }
  return NAMED_HEADING.test(row.text.trim());
}

const LETTER = /\p{Script=Han}|[A-Za-z]/u;

/** 数学排版行：数学字体 / 算子占比高、几乎没有整词、没有成句的中文 */
export function isMathLike(row: LRow): boolean {
  if (row.legacy || row.rotated) {
    return false;
  }
  // 上下标整体剔除（不能只去掉标记字符：t + ^{s} + _{k} 会粘成「tsk」这样的假单词）
  const plain = row.text.replace(/[_^]\{[^{}]*\}/gu, "").replace(/[_^{}]/gu, "");
  const visible = visibleCount(plain);
  if (visible === 0 || countCjk(plain) >= 2) {
    return false;
  }
  const latinWords = (plain.match(/[A-Za-z]{3,}/g) ?? []).length;
  const mathChars = Math.round(row.mathRatio * visible) + (plain.match(MATH_OPERATOR) ?? []).length;
  if (mathChars < 2 || latinWords > 1) {
    return false;
  }
  return row.mathRatio >= 0.3 || mathChars / visible >= 0.12;
}

/** 图注 / 表题的起始行：「图1: …」「Table 1. …」；正文里的「图1 给出…」不算 */
export function isCaptionStart(row: LRow, bodySize: number): boolean {
  if (row.legacy || row.rotated || row.visible > 400) {
    return false;
  }
  const text = row.text.trim();
  if (CAPTION_LABEL_ZH.test(text) || CAPTION_LABEL_EN.test(text)) {
    return true;
  }
  if (CAPTION_LABEL_ONLY.test(text)) {
    return row.bold || row.size < bodySize * 0.97 || row.centered;
  }
  // 无冒号的中文图注：字号比正文小才认（同字号的「图1 展示了…」是正文句子）
  return CAPTION_LABEL_ZH_PLAIN.test(text) && row.size < bodySize * 0.97;
}

export function buildUnits(rows: LRow[], metrics: Metrics): BuiltUnits {
  const units: LayoutUnit[] = [];
  const unitRows: LRow[][] = [];
  const counters: Counters = { crossPageJoins: 0, crossColumnJoins: 0, hyphenKept: 0, hyphenDropped: 0 };
  let open: OpenUnit | null = null;
  const close = (): void => {
    if (open === null) {
      return;
    }
    units.push(finishUnit(open, metrics, counters));
    unitRows.push(open.rows);
    open = null;
  };

  for (const row of rows) {
    if (row.legacy || row.rotated) {
      close();
      units.push(finishUnit({ kind: "body", rows: [row], centered: false, captionRows: 0 }, metrics, counters, row.rotated ? "non-prose" : "body"));
      unitRows.push([row]);
      continue;
    }
    if (open?.kind === "equation" && EQUATION_NUMBER_ONLY.test(row.text) && continuesEquation(open, row)) {
      open.rows.push(row);
      continue;
    }
    if (isHeading(row, metrics.bodySize)) {
      if (open !== null && open.kind === "heading" && mergesIntoHeading(open, row)) {
        open.rows.push(row);
        continue;
      }
      close();
      open = { kind: "heading", rows: [row], centered: row.centered, captionRows: 0 };
      continue;
    }
    if (row.tabular) {
      if (open !== null && open.kind === "table" && continuesTable(open, row)) {
        open.rows.push(row);
        continue;
      }
      // 紧贴在表格上方的表题并入表格单元（「表N: …」 + 单元格行）
      let captionRows: LRow[] = [];
      if (open !== null && open.kind === "caption" && adjacentAbove(open, row, metrics)) {
        captionRows = open.rows;
        open = null;
      } else {
        const lastIndex = units.length - 1;
        if (lastIndex >= 0 && units[lastIndex]!.role === "caption" && adjacentAbove({ rows: unitRows[lastIndex]! }, row, metrics)) {
          captionRows = unitRows[lastIndex]!;
          units.splice(lastIndex, 1);
          unitRows.splice(lastIndex, 1);
        }
      }
      close();
      open = { kind: "table", rows: [...captionRows, row], centered: false, captionRows: captionRows.length };
      continue;
    }
    if (isMathLike(row)) {
      if (open !== null && open.kind === "equation" && continuesEquation(open, row)) {
        open.rows.push(row);
        continue;
      }
      close();
      open = { kind: "equation", rows: [row], centered: false, captionRows: 0 };
      continue;
    }
    if (isCaptionStart(row, metrics.bodySize)) {
      close();
      open = { kind: "caption", rows: [row], centered: row.centered && !row.full, captionRows: 0 };
      continue;
    }
    const startsReference = REFERENCE_START.test(row.text);
    if (open !== null && !startsReference && (open.kind === "body" || open.kind === "reference" || open.kind === "caption") && canJoin(open, row, metrics, counters)) {
      open.rows.push(row);
      continue;
    }
    close();
    open = {
      kind: startsReference ? "reference" : "body",
      rows: [row],
      centered: row.centered && !row.full,
      captionRows: 0,
    };
  }
  close();
  rejoinAcrossFloats(units, unitRows, metrics, counters);
  const pagesWithColumns = new Set(rows.filter((row) => row.column >= 1).map((row) => row.page)).size;
  return { units, unitRows, counters, pagesWithColumns };
}

/**
 * 跨浮动体的段落续接。排版浮动体（表、图）的位置独立于正文：一段话在栏 / 页末尾被
 * 打断，下一栏 / 页的顶部却是浮动体，再往后才是这段的下半截。按文本层顺序读出来
 * 句子被表格隔开。这里把上下两截接回一段，浮动体排到这段之后。
 *
 * 判据：两截之间只有表 / 图注单元；上一截最后一行没有收尾；下一截首行顶格（新段落
 * 会缩进）；两截之间隔着栏 / 页的边界。公式不参与——「…写成：」与「其中…」之间的
 * 公式必须留在原位。
 */
function rejoinAcrossFloats(units: LayoutUnit[], unitRows: LRow[][], metrics: Metrics, counters: Counters): void {
  let anchor = -1;
  let floatsAfterAnchor = 0;
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!;
    if (unit.role === "table" || unit.role === "caption") {
      if (anchor !== -1) {
        floatsAfterAnchor += 1;
      }
      continue;
    }
    if (
      unit.role === "body" &&
      floatsAfterAnchor > 0 &&
      continuesAcrossFloats(unitRows[anchor]!, unitRows[index]!)
    ) {
      units[anchor] = mergeParagraph(units[anchor]!, unit, metrics, counters);
      unitRows[anchor] = [...unitRows[anchor]!, ...unitRows[index]!];
      units.splice(index, 1);
      unitRows.splice(index, 1);
      // 这个位置换成了后面的单元：下一轮重新考察同一下标（可能还有下一截）
      index -= 1;
      continue;
    }
    anchor = index;
    floatsAfterAnchor = 0;
  }
}

function continuesAcrossFloats(rowsBefore: LRow[], rowsAfter: LRow[]): boolean {
  const last = rowsBefore[rowsBefore.length - 1]!;
  const first = rowsAfter[0]!;
  // 下一截首行顶格且不居中：是新段落就不会这样（首行缩进）
  if (first.indent >= 0.5 * first.size || first.centered) {
    return false;
  }
  // 上一截最后一行没有收尾
  if (!lineOpen(last)) {
    return false;
  }
  // 两截隔着栏 / 页的边界（中间只有浮动体这一点由调用方保证）。不要求下半截是栏内第一行：
  // 浮动体排在栏顶时，正文续段跟在它后面
  const nextPage = first.page > last.page && first.column <= 0;
  const nextColumn = first.page === last.page && first.column === last.column + 1;
  return nextPage || nextColumn;
}

/** 两截接成一段：文本按段落拼接规则连接，位置信息取两截的并集，文档流序号取上一截 */
function mergeParagraph(
  before: LayoutUnit,
  after: LayoutUnit,
  metrics: Metrics,
  counters: Counters,
): LayoutUnit {
  const text = joinText(before.text, after.text, metrics.tokens, counters);
  if (after.page > before.page) {
    counters.crossPageJoins += 1;
  } else {
    counters.crossColumnJoins += 1;
  }
  return {
    page: before.page,
    pageEnd: Math.max(before.pageEnd, after.pageEnd),
    order: before.order,
    bbox: [
      Math.min(before.bbox[0], after.bbox[0]),
      Math.min(before.bbox[1], after.bbox[1]),
      Math.max(before.bbox[2], after.bbox[2]),
      Math.max(before.bbox[3], after.bbox[3]),
    ],
    role: "body",
    text,
    parts: [...before.parts, ...after.parts],
    size: Math.max(before.size, after.size),
    rows: before.rows + after.rows,
    centered: false,
    anchored: before.anchored || after.anchored,
    anchorIndexes: [...new Set([...before.anchorIndexes, ...after.anchorIndexes])].sort((left, right) => left - right),
  };
}

/** 标题续行：编号行 + 标题行；或同字号、同粗细、都居中的两行长标题 */
function mergesIntoHeading(open: OpenUnit, row: LRow): boolean {
  const last = open.rows[open.rows.length - 1]!;
  if (row.page !== last.page || row.column !== last.column) {
    return false;
  }
  if (row.y0 - last.y1 > 1.2 * Math.max(row.size, last.size)) {
    return false;
  }
  if (BARE_NUMBER.test(compact(last.text))) {
    return row.visible <= 80;
  }
  return (
    row.bold === last.bold &&
    Math.abs(row.size - last.size) <= 0.5 &&
    row.centered &&
    last.centered &&
    !TERMINAL.test(last.text.trim()) &&
    open.rows.reduce((sum, entry) => sum + entry.visible, 0) + row.visible <= 80
  );
}

function continuesTable(open: OpenUnit, row: LRow): boolean {
  const last = open.rows[open.rows.length - 1]!;
  return sameFlow(last, row) && row.y0 - last.y1 <= 3.5 * last.size && last.y0 - row.y1 <= 0;
}

function continuesEquation(open: OpenUnit, row: LRow): boolean {
  const last = open.rows[open.rows.length - 1]!;
  // 只认紧贴着的行（多行公式、堆叠的分式上下行）；显示公式与下一段正文之间有显示间距
  return sameFlow(last, row) && row.y0 - last.y1 <= 0.5 * Math.max(row.size, last.size);
}

function sameFlow(previous: LRow, row: LRow): boolean {
  return previous.page === row.page && previous.column === row.column;
}

/** 上一单元的底边与下一行之间只隔正常间距（表题紧贴表格） */
function adjacentAbove(unit: { rows: LRow[] }, row: LRow, metrics: Metrics): boolean {
  const last = unit.rows[unit.rows.length - 1]!;
  return sameFlow(last, row) && row.y0 >= last.y0 && row.y0 - last.y1 <= 3 * metrics.pitch;
}

/** 段落续接判定（见文件头注释） */
function canJoin(open: OpenUnit, row: LRow, metrics: Metrics, counters: Counters): boolean {
  const last = open.rows[open.rows.length - 1]!;
  if (Math.abs(row.size - last.size) > 0.6) {
    return false;
  }
  // 行首整行粗体（提示词 / 小标题）不并入上一行
  if (row.bold !== last.bold && row.visible >= 4 && last.visible >= 4) {
    return false;
  }
  if (!sameFlow(last, row)) {
    if (open.centered) {
      return false;
    }
    const nextPage = row.page === last.page + 1 && row.column === 0 && row.firstInColumn && last.lastInColumn;
    const nextColumn = row.page === last.page && row.column === last.column + 1 && row.firstInColumn && last.lastInColumn;
    if (!nextPage && !nextColumn) {
      return false;
    }
    if (row.indent >= 0.5 * row.size || row.centered) {
      return false;
    }
    if (!lineOpen(last)) {
      return false;
    }
    if (nextPage) {
      counters.crossPageJoins += 1;
    } else {
      counters.crossColumnJoins += 1;
    }
    return true;
  }
  // 浮动体 / 公式 / 段间距：行间出现明显大于行距的空白
  if (row.y0 - last.y1 > 0.9 * metrics.pitch && row.y0 - last.y1 > 1.2 * row.size) {
    return false;
  }
  if (open.centered) {
    return isBalanced(row);
  }
  const size = row.size;
  // 单元首行顶格 = 悬挂缩进版式（条目 / 列表：首行在栏左缘，续行缩进）；
  // 首行缩进 = 首行缩进段落（第二行回到栏左缘是正常续接，不是新段落）
  const first = open.rows[0]!;
  const hanging = first.indent < 0.5 * size;
  if (row.indent >= 0.5 * size && row.indent > last.indent + 0.5 * size) {
    // 缩进加深 = 新段落 / 新条目。例外：上一行是本单元的首行且顶到右缘——悬挂缩进的
    // 条目 / 列表（首行顶格或带编号，续行缩进）
    if (!(last === first && last.full && (hanging || open.kind === "reference"))) {
      return false;
    }
  }
  if (last.indent - row.indent >= 0.5 * size && (hanging || last !== first || first.centered)) {
    // 从悬挂缩进的续行回到栏左缘 = 下一条目；首行缩进段落里只有「首行 → 正文」这一次回退；
    // 以居中行开头的单元（居中标题 / 公式）后面回到栏左缘的是新段落
    return false;
  }
  if (
    row.centered &&
    row.x1 - row.x0 < 0.85 * (row.colRight - row.colLeft) &&
    !open.rows.slice(1).some((entry) => Math.abs(entry.indent - row.indent) <= 1.5)
  ) {
    // 居中短行（子图说明 / 无编号小标题）另起；缩进与已有续行一致的短行仍是续行
    return false;
  }
  if (open.kind === "caption") {
    return last.full || !TERMINAL.test(last.text.trim());
  }
  return lineOpen(last);
}

/** 这一行是否「没有收尾」：两端对齐版式看是否顶到栏右缘；左对齐版式看是否够长且没以句读结束 */
function lineOpen(row: LRow): boolean {
  const text = row.text.trim();
  if (TERMINAL.test(text) && !MID_PUNCT.test(text)) {
    // 句读收尾的行通常就是段末行；只有它确实顶满了整栏（下一行仍可能是续行）才例外
    return row.justified && row.full;
  }
  if (row.justified) {
    return row.full;
  }
  return row.x1 - row.x0 >= 0.7 * (row.colRight - row.colLeft);
}

/** 左右留白都明显、且大致对称（居中块的续行） */
function isBalanced(row: LRow): boolean {
  const left = row.indent;
  const right = row.colRight - row.x1;
  return left >= 0.3 * row.size && right >= 0.3 * row.size && Math.abs(left - right) <= 3 * row.size;
}

function finishUnit(open: OpenUnit, metrics: Metrics, counters: Counters, roleOverride?: PaperTextRole): LayoutUnit {
  const rows = open.rows;
  const first = rows[0]!;
  let role: PaperTextRole = roleOverride ?? (open.kind === "caption" ? "caption" : open.kind === "reference" ? "reference" : open.kind);
  let text: string;
  let parts: LayoutTextPart[];
  if (open.kind === "heading") {
    const heading = rows.map((row) => row.text.replace(/\s+/gu, " ").trim());
    text = heading.reduce((accumulator, piece) => (accumulator === "" ? piece : joinHeadingText(accumulator, piece)), "");
    parts = [{ page: first.page, text }];
  } else if (open.kind === "equation") {
    const ordered = [...rows].sort((left, right) => left.y0 - right.y0 || left.order - right.order);
    const piece = ordered.map((row) => row.text.replace(/\s+/gu, " ").trim()).join(" ");
    text = piece;
    parts = [{ page: first.page, text }];
  } else if (open.kind === "table") {
    const caption = foldText(rows.slice(0, open.captionRows), metrics, counters);
    const body = foldTableRows(rows.slice(open.captionRows));
    text = [caption.text, body.text].filter((piece) => piece !== "").join("\n");
    parts = mergeParts(caption.parts, body.parts);
  } else {
    const folded = foldText(rows, metrics, counters);
    text = folded.text;
    parts = folded.parts;
  }
  const box = rows.reduce<[number, number, number, number]>(
    (accumulator, row) => [
      Math.min(accumulator[0], row.bbox[0]),
      Math.min(accumulator[1], row.bbox[1]),
      Math.max(accumulator[2], row.bbox[2]),
      Math.max(accumulator[3], row.bbox[3]),
    ],
    [first.bbox[0], first.bbox[1], first.bbox[2], first.bbox[3]],
  );
  return {
    page: Math.min(...rows.map((row) => row.page)),
    pageEnd: Math.max(...rows.map((row) => row.page)),
    order: Math.min(...rows.map((row) => row.order)),
    bbox: box,
    role,
    text,
    parts,
    size: Math.max(...rows.map((row) => row.size)),
    rows: rows.length,
    centered: first.centered && rows.every((row) => row.colRight - row.x1 >= 0.5 * row.size),
    anchored: rows.some((row) => row.anchored),
    anchorIndexes: [...new Set(rows.flatMap((row) => row.base.flatMap((frag) => frag.line.anchorIndexes ?? [])))].sort(
      (left, right) => left - right,
    ),
  };
}

/** 段落文本：按页分组拼接，再跨页拼成整段（跨页句子连续） */
function foldText(rows: LRow[], metrics: Metrics, counters: Counters): { text: string; parts: LayoutTextPart[] } {
  const parts: LayoutTextPart[] = [];
  let page = Number.NaN;
  let piece = "";
  for (const row of rows) {
    if (row.page !== page && piece !== "") {
      parts.push({ page, text: piece });
      piece = "";
    }
    page = row.page;
    piece = piece === "" ? row.text : joinText(piece, row.text, metrics.tokens, counters);
  }
  if (piece !== "") {
    parts.push({ page, text: piece });
  }
  const text = parts.reduce(
    (accumulator, part) => (accumulator === "" ? part.text : joinText(accumulator, part.text, metrics.tokens, counters)),
    "",
  );
  return { text, parts };
}

function foldTableRows(rows: LRow[]): { text: string; parts: LayoutTextPart[] } {
  const parts: LayoutTextPart[] = [];
  for (const row of rows) {
    const line = rowCells(row).join(" | ");
    const previous = parts[parts.length - 1];
    if (previous !== undefined && previous.page === row.page) {
      previous.text += `\n${line}`;
    } else {
      parts.push({ page: row.page, text: line });
    }
  }
  return { text: parts.map((part) => part.text).join("\n"), parts };
}

function mergeParts(left: LayoutTextPart[], right: LayoutTextPart[]): LayoutTextPart[] {
  const merged: LayoutTextPart[] = [];
  for (const part of [...left, ...right]) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous.page === part.page) {
      previous.text += `\n${part.text}`;
    } else {
      merged.push({ ...part });
    }
  }
  return merged;
}
