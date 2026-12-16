/**
 * 行 / 栏 / 视觉行：把 pymupdf 的行对象整理成「同一基线、同一栏」的视觉行。
 *
 * - 文档度量：正文字号（加权众数）、行距（相邻行基线距的众数）、词表（行末连字符取舍用）；
 * - 分栏：按长行的右缘簇（两端对齐版式右缘一致）或左缘簇定栏；通栏元素（题名 / 宽表）
 *   记为横跨多栏；
 * - 视觉行：同一栏、同一基线的片段按 x 拼成一行；字号明显更小且与行竖直重叠的片段是
 *   上下标（渲染成 _{…} / ^{…}）；第二遍把同一基线但内容流里不相邻的片段并回来
 *   （上下标被拆进别的块、表格按列输出）。
 */

import type { RawPdfExtraction } from "./PdfParser.js";
import type { Fragment, LLine, LRow, Metrics, PaperGeometry } from "./layoutTypes.js";
import { clusterBy, weightedMode } from "./layoutGeometry.js";
import { needsSpace, renderLineText, visibleCount } from "./layoutText.js";

export function collectLines(extraction: RawPdfExtraction, geometry: PaperGeometry): LLine[] {
  const out: LLine[] = [];
  extraction.blocks.forEach((block, blockIndex) => {
    const rawLines = geometry.lines[blockIndex] ?? [];
    if (rawLines.length === 0) {
      // 没有合法行几何的块：整块当一行，原样保留，不参与任何拼接 / 删除
      const box: [number, number, number, number] = Array.isArray(block.bbox) && block.bbox.length === 4
        ? [block.bbox[0]!, block.bbox[1]!, block.bbox[2]!, block.bbox[3]!]
        : [0, 0, 0, 0];
      out.push({
        index: out.length + 1,
        page: block.page,
        text: block.text,
        bbox: box,
        size: 0,
        bold: false,
        mathRatio: 0,
        originY: box[3],
        rotated: false,
        legacy: true,
        colLeft: 0,
        colRight: 0,
        column: 0,
      });
      return;
    }
    for (const raw of rawLines) {
      const text = renderLineText(raw);
      if (text === "") {
        continue;
      }
      out.push({
        index: out.length + 1,
        page: block.page,
        text,
        bbox: [raw.b[0], raw.b[1], raw.b[2], raw.b[3]],
        size: raw.s,
        bold: (raw.f & 16) !== 0,
        mathRatio: raw.m ?? 0,
        originY: raw.o?.[1] ?? raw.b[3] - 0.2 * raw.s,
        rotated: raw.rot === 1,
        legacy: false,
        colLeft: 0,
        colRight: 0,
        column: 0,
      });
    }
  });
  return out;
}

export function documentMetrics(lines: LLine[]): Metrics {
  const sized = lines.filter((line) => !line.legacy && !line.rotated);
  const bodyBucket = weightedMode(sized.map((line) => [Math.round(line.size * 2) / 2, visibleCount(line.text)]));
  const bodySize = bodyBucket ?? 12;
  const deltas: Array<[bucket: number, weight: number]> = [];
  for (let index = 1; index < lines.length; index += 1) {
    const previous = lines[index - 1]!;
    const line = lines[index]!;
    if (
      previous.legacy ||
      line.legacy ||
      previous.removed !== undefined ||
      line.removed !== undefined ||
      previous.page !== line.page ||
      Math.abs(previous.bbox[0] - line.bbox[0]) > 3 * bodySize
    ) {
      continue;
    }
    if (Math.abs(previous.size - bodySize) > 0.4 || Math.abs(line.size - bodySize) > 0.4) {
      continue;
    }
    const delta = line.originY - previous.originY;
    if (delta >= 0.8 * bodySize && delta <= 3 * bodySize) {
      deltas.push([Math.round(delta * 2) / 2, 1]);
    }
  }
  const pitch = weightedMode(deltas) ?? 1.25 * bodySize;
  let cjk = 0;
  let latin = 0;
  const tokens = new Set<string>();
  for (const line of lines) {
    for (const character of line.text) {
      if (CJK.test(character)) {
        cjk += 1;
      } else if (/[A-Za-z]/u.test(character)) {
        latin += 1;
      }
    }
    for (const token of line.text.match(/[A-Za-z][A-Za-z'’-]*/g) ?? []) {
      tokens.add(token.toLowerCase());
    }
  }
  return { bodySize, pitch, cjkShare: cjk + latin > 0 ? cjk / (cjk + latin) : 0, tokens };
}

const CJK = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;

/**
 * 书签锚点所在位置上的行 = 书签认定的节标题（永不当作页眉删除）。
 *
 * 按阅读顺序取「从锚点处开始的第一行」：行在锚点右边或正下方（整行在锚点上方的不算；
 * 行顶离锚点太远的不算——标题下面的正文行够不着），且起点不在锚点左边（双栏版式里
 * 另一栏同一高度的行不算）。不能要求锚点落在行的横向范围内：居中排版的标题，锚点
 * 落在版心左缘而不是标题文字的左缘。与它同一基线、横向紧挨着的行（拆开的章节编号）
 * 一并标记。
 */
export function markAnchored(lines: LLine[], geometry: PaperGeometry, bodySize: number): void {
  geometry.tocAnchors.forEach((anchor, index) => {
    if (anchor === null) {
      return;
    }
    const reachable: LLine[] = [];
    for (const line of lines) {
      if (line.legacy || line.rotated || line.page !== anchor.page || line.bbox[0] < anchor.x - 3) {
        continue;
      }
      const extent = Math.max(bodySize, line.size);
      if (line.bbox[3] < anchor.y || line.bbox[1] > anchor.y + 0.9 * extent) {
        continue;
      }
      reachable.push(line);
    }
    const chosen = reachable[0];
    if (chosen === undefined) {
      return;
    }
    const row = reachable
      .filter((line) => Math.abs(line.originY - chosen.originY) <= 0.45 * Math.max(line.size, chosen.size))
      .sort((left, right) => left.bbox[0] - right.bbox[0]);
    let reach = chosen.bbox[2];
    for (const line of row) {
      if (line.bbox[0] > reach + 2.5 * Math.max(chosen.size, line.size)) {
        break;
      }
      line.anchored = true;
      (line.anchorIndexes ??= []).push(index);
      reach = Math.max(reach, line.bbox[2]);
    }
  });
}

// ---- 分栏 ----

interface Column {
  left: number;
  right: number;
}

export function assignColumns(lines: LLine[], geometry: PaperGeometry, bodySize: number): void {
  const byPage = new Map<number, LLine[]>();
  for (const line of lines) {
    if (line.legacy || line.removed !== undefined || line.rotated) {
      continue;
    }
    const list = byPage.get(line.page);
    if (list === undefined) {
      byPage.set(line.page, [line]);
    } else {
      list.push(line);
    }
  }
  const layouts = new Map<number, Column[] | undefined>();
  const signatures = new Map<string, { columns: Column[]; pages: number }>();
  for (const [page, pageLines] of byPage) {
    const columns = pageColumns(pageLines, bodySize);
    layouts.set(page, columns);
    if (columns !== undefined) {
      const signature = columns.map((column) => `${Math.round(column.left)}:${Math.round(column.right)}`).join("|");
      const entry = signatures.get(signature);
      if (entry === undefined) {
        signatures.set(signature, { columns, pages: 1 });
      } else {
        entry.pages += 1;
      }
    }
  }
  // 文字太少而定不出栏的页（题名页 / 整页图表）沿用全文最常见的版式，多栏优先
  let fallback: Column[] = [{ left: 0, right: geometry.pageSizes[0]?.w ?? 595 }];
  for (const entry of signatures.values()) {
    const current = signatures.get(fallback.map((column) => `${Math.round(column.left)}:${Math.round(column.right)}`).join("|"));
    const currentPages = current?.pages ?? 0;
    if (entry.pages > currentPages || (entry.pages === currentPages && entry.columns.length > fallback.length)) {
      fallback = entry.columns;
    }
  }
  for (const line of lines) {
    if (line.legacy || line.removed !== undefined) {
      continue;
    }
    applyColumn(line, layouts.get(line.page) ?? fallback);
  }
}

function pageColumns(pageLines: LLine[], bodySize: number): Column[] | undefined {
  const long = pageLines.filter((line) => visibleCount(line.text) >= 18);
  if (long.length < 3) {
    return undefined;
  }
  const minSupport = Math.max(3, Math.ceil(0.06 * pageLines.length));
  const textRight = Math.max(...pageLines.map((line) => line.bbox[2]));
  // 两端对齐：长行右缘一致 → 每个右缘簇是一栏。容差取 0.8 倍字号：中文排版里行末的
  // 句读会伸出右缘约半个字，不能因此把这些行排除在栏外（栏间距远大于这个容差，不会串栏）
  const rightClusters = clusterBy(long, (line) => line.bbox[2], Math.max(3, 0.8 * bodySize), minSupport);
  if (rightClusters.length > 0) {
    return rightClusters
      .map((cluster) => ({ left: leftMarginOf(cluster.items), right: cluster.center }))
      .sort((left, right) => left.left - right.left);
  }
  // 左对齐（右缘参差）：长行左缘一致 → 每个左缘簇是一栏，右缘取下一栏左缘 / 文字右界
  const leftClusters = clusterBy(long, (line) => line.bbox[0], 3, minSupport);
  if (leftClusters.length > 0) {
    return leftClusters
      .map((cluster, index) => ({
        left: cluster.center,
        right: index + 1 < leftClusters.length ? leftClusters[index + 1]!.center - 1 : textRight,
      }))
      .sort((left, right) => left.left - right.left);
  }
  return undefined;
}

/**
 * 一栏的左缘：栏内长行里「出现得足够多的最小 x0」。首行缩进 / 条目缩进是更大的 x0，
 * 不能当栏左缘。哪个起点都不够多时（长行太少）取最左的——缩进只会向右，栏左缘不会
 * 比最左的行更靠右；取偏右会让首行缩进段落被当成悬挂缩进、逐行切开。
 */
function leftMarginOf(lines: LLine[]): number {
  const counts = new Map<number, number>();
  for (const line of lines) {
    const bucket = Math.round(line.bbox[0] / 2) * 2;
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  const support = Math.max(2, Math.ceil(0.2 * lines.length));
  const supported = [...counts.keys()].filter((bucket) => (counts.get(bucket) ?? 0) >= support);
  return supported.length > 0 ? Math.min(...supported) : Math.min(...counts.keys());
}

function applyColumn(line: LLine, columns: Column[]): void {
  if (line.rotated || columns.length === 0) {
    line.colLeft = columns[0]?.left ?? 0;
    line.colRight = columns[columns.length - 1]?.right ?? 0;
    line.column = -1;
    return;
  }
  const center = (line.bbox[0] + line.bbox[2]) / 2;
  let chosen = columns.findIndex((column) => center >= column.left - 2 && center <= column.right + 2);
  if (chosen === -1) {
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    columns.forEach((column, index) => {
      const distance = Math.min(Math.abs(center - column.left), Math.abs(center - column.right));
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    });
    chosen = best;
  }
  const column = columns[chosen]!;
  // 横跨多栏的元素（通栏题名 / 宽表）：按整页文字宽度判定段落
  if (columns.length > 1 && line.bbox[2] - line.bbox[0] > 1.25 * (column.right - column.left)) {
    line.colLeft = columns[0]!.left;
    line.colRight = columns[columns.length - 1]!.right;
    line.column = -1;
    return;
  }
  line.colLeft = column.left;
  line.colRight = column.right;
  line.column = chosen;
}

// ---- 视觉行 ----

export function buildRows(lines: LLine[], metrics: Metrics): LRow[] {
  const rows: LRow[] = [];
  let open: LRow | null = null;
  for (const line of lines) {
    if (line.removed !== undefined) {
      continue;
    }
    if (line.legacy || line.rotated) {
      open = null;
      rows.push(createRow([{ line, text: line.text, script: "base" }], metrics));
      continue;
    }
    if (open !== null && !open.legacy && !open.rotated && open.page === line.page && open.column === line.column) {
      const overlap = Math.min(open.y1, line.bbox[3]) - Math.max(open.y0, line.bbox[1]);
      // 上下标片段：字号明显更小、与当前行竖直重叠
      if (line.size <= 0.82 * open.size && overlap >= 0.4 * Math.max(1, line.bbox[3] - line.bbox[1])) {
        open.frags.push({ line, text: line.text, script: line.originY > open.baseline + 1 ? "sub" : "sup" });
        refreshRow(open, metrics);
        continue;
      }
      if (Math.abs(line.originY - open.baseline) <= 0.45 * Math.max(line.size, open.size)) {
        open.frags.push({ line, text: line.text, script: "base" });
        refreshRow(open, metrics);
        continue;
      }
    }
    open = createRow([{ line, text: line.text, script: "base" }], metrics);
    rows.push(open);
  }
  // 第二遍：同一栏、同一基线但内容流里不相邻的片段并回一行
  const merged: LRow[] = [];
  for (const row of rows) {
    // 在同一页同一栏里，向下回看与它竖直范围重叠的行：基线一致就并进去
    const partner = row.legacy || row.rotated || row.column < 0
      ? undefined
      : findBaselinePartner(merged, row);
    if (partner !== undefined) {
      // 比行主字号小得多的片段是上下标（被拆进了别的块）
      partner.frags.push(...row.frags.map((frag) => asFragment(frag.line, partner)));
      refreshRow(partner, metrics);
      continue;
    }
    merged.push(row);
  }
  markColumnEdges(merged, metrics.bodySize);
  return merged;
}

/** 片段归入某一行：字号明显小于行主字号 → 按基线高低记为下标 / 上标 */
function asFragment(line: LLine, row: LRow): Fragment {
  const text = line.text;
  if (line.size <= 0.82 * row.size && visibleCount(text) <= 12) {
    return { line, text, script: line.originY > row.baseline + 1 ? "sub" : "sup" };
  }
  return { line, text, script: "base" };
}

function findBaselinePartner(merged: LRow[], row: LRow): LRow | undefined {
  for (let index = merged.length - 1; index >= 0; index -= 1) {
    const candidate = merged[index]!;
    if (candidate.page < row.page) {
      return undefined;
    }
    if (candidate.page > row.page || candidate.column !== row.column) {
      continue;
    }
    // 完全在它上方的行不可能同基线
    if (candidate.y1 < row.y0 - 1) {
      return undefined;
    }
    if (
      !candidate.legacy &&
      !candidate.rotated &&
      Math.abs(candidate.baseline - row.baseline) <= 0.3 * Math.max(candidate.size, row.size)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function createRow(frags: Fragment[], metrics: Metrics): LRow {
  const first = frags[0]!.line;
  const row: LRow = {
    page: first.page,
    order: first.index,
    frags,
    base: [],
    bbox: [first.bbox[0], first.bbox[1], first.bbox[2], first.bbox[3]],
    baseline: first.originY,
    x0: first.bbox[0],
    x1: first.bbox[2],
    y0: first.bbox[1],
    y1: first.bbox[3],
    size: metrics.bodySize,
    bold: false,
    mathRatio: 0,
    text: "",
    visible: 0,
    colLeft: first.colLeft,
    colRight: first.colRight,
    column: first.column,
    centered: false,
    indent: 0,
    full: false,
    justified: false,
    rotated: first.rotated,
    legacy: first.legacy,
    anchored: first.anchored === true,
    tabular: false,
    firstInColumn: false,
    lastInColumn: false,
  };
  refreshRow(row, metrics);
  return row;
}

function refreshRow(row: LRow, metrics: Metrics): void {
  const frags = [...row.frags].sort((left, right) => left.line.bbox[0] - right.line.bbox[0]);
  row.frags = frags;
  row.base = frags.filter((frag) => frag.script === "base");
  row.order = Math.min(...frags.map((frag) => frag.line.index));
  row.x0 = Math.min(...frags.map((frag) => frag.line.bbox[0]));
  row.x1 = Math.max(...frags.map((frag) => frag.line.bbox[2]));
  row.y0 = Math.min(...frags.map((frag) => frag.line.bbox[1]));
  row.y1 = Math.max(...frags.map((frag) => frag.line.bbox[3]));
  row.bbox = [row.x0, row.y0, row.x1, row.y1];
  const base = row.base;
  const sizeBucket = weightedMode(base.map((frag) => [Math.round(frag.line.size * 2) / 2, visibleCount(frag.text)]));
  row.size = sizeBucket ?? metrics.bodySize;
  const lead = [...base].sort((left, right) => visibleCount(right.text) - visibleCount(left.text))[0];
  if (lead !== undefined) {
    row.baseline = lead.line.originY;
    row.colLeft = lead.line.colLeft;
    row.colRight = lead.line.colRight;
    row.column = lead.line.column;
    row.anchored = base.some((frag) => frag.line.anchored === true);
  }
  const baseChars = base.reduce((sum, frag) => sum + visibleCount(frag.text), 0);
  const boldChars = base.filter((frag) => frag.line.bold).reduce((sum, frag) => sum + visibleCount(frag.text), 0);
  row.bold = baseChars > 0 && boldChars >= 0.6 * baseChars;
  row.mathRatio = baseChars > 0 ? base.reduce((sum, frag) => sum + frag.line.mathRatio * visibleCount(frag.text), 0) / baseChars : 0;
  let text = "";
  let previousEnd = Number.NaN;
  for (const frag of frags) {
    const piece = frag.script === "sub" ? `_{${frag.text}}` : frag.script === "sup" ? `^{${frag.text}}` : frag.text;
    const gap = frag.line.bbox[0] - previousEnd;
    // 同一数学原子被拆进两行（t^{s} | _{k}）：直接贴回，不留空格
    const sameAtom = text !== "" && SCRIPT_TAIL.test(text) && SCRIPT_HEAD.test(piece);
    // 上下标片段直接贴在它左边的片段后面（不因基线偏移带来的间隙补空格）
    const wideGap = text !== "" && frag.script === "base" && gap >= 0.5 * row.size;
    if (!sameAtom && wideGap) {
      // 源文档里这里确实有一个词以上的空隙（「摘要　课间…」）：中文之间也保留
      text += " ";
    } else if (
      !sameAtom &&
      text !== "" &&
      frag.script === "base" &&
      gap > 0.2 * row.size &&
      needsSpace(text, piece)
    ) {
      text += " ";
    }
    text += piece;
    previousEnd = frag.line.bbox[2];
  }
  row.text = text;
  row.visible = visibleCount(text.replace(/[_^{}]/gu, ""));
  row.indent = row.x0 - row.colLeft;
  row.centered = centeredRow(row.indent, row.colRight - row.x1, row.size, row.colRight - row.colLeft);
  row.full = row.x1 >= row.colRight - 1.0 * row.size;
}

/** 以脚本标记（_{…} / ^{…}）结尾 / 开头 */
const SCRIPT_TAIL = /[_^]\{[^{}]*\}$/u;
const SCRIPT_HEAD = /^[_^]\{/u;

/**
 * 栏内左右留白都明显、且大致对称（题名 / 作者 / 居中标题）。
 * 悬挂缩进条目的末行左右留白不对称——它只是短，不是居中。
 */
function centeredRow(indent: number, rightGap: number, size: number, columnWidth: number): boolean {
  if (indent < 1.2 * size || rightGap < 1.2 * size) {
    return false;
  }
  return Math.abs(indent - rightGap) <= Math.max(2 * size, 0.08 * Math.max(1, columnWidth));
}

/** 整栏判定：两端对齐（长行右缘一致）→ 行尾留白才是「段末」证据；并标记每栏首 / 末行 */
function markColumnEdges(rows: LRow[], bodySize: number): void {
  const groups = new Map<string, LRow[]>();
  for (const row of rows) {
    if (row.legacy || row.rotated || row.column < 0) {
      continue;
    }
    const key = `${row.page}:${row.column}`;
    const list = groups.get(key);
    if (list === undefined) {
      groups.set(key, [row]);
    } else {
      list.push(row);
    }
  }
  for (const group of groups.values()) {
    const ordered = [...group].sort((left, right) => left.order - right.order);
    const long = ordered.filter((row) => row.visible >= 18);
    const rightClusters = clusterBy(long, (row) => row.x1, Math.max(3, 0.8 * bodySize), Math.max(2, Math.ceil(0.25 * long.length)));
    const main = rightClusters.sort((left, right) => right.items.length - left.items.length)[0];
    const justified = main !== undefined && main.items.length / Math.max(1, long.length) >= 0.6;
    for (const row of ordered) {
      row.justified = justified;
      if (justified && Math.abs(row.colRight - main!.center) > 0.5) {
        row.colRight = main!.center;
      }
      row.full = row.x1 >= row.colRight - 1.0 * row.size;
      row.centered = centeredRow(row.indent, row.colRight - row.x1, row.size, row.colRight - row.colLeft);
    }
    ordered.forEach((row, index) => {
      row.firstInColumn = index === 0;
      row.lastInColumn = index === ordered.length - 1;
    });
  }
}

// ---- 表格 ----

/** 单元格之间有明显的列间隙的行（每格都不长） */
function cellLike(row: LRow): boolean {
  if (row.legacy || row.rotated || row.column < 0 || row.base.length < 2) {
    return false;
  }
  for (const frag of row.base) {
    if (visibleCount(frag.text) > 40) {
      return false;
    }
  }
  return rowCells(row).length >= 2;
}

/** 一行的单元格：片段之间间隙 ≥ 0.6 × 字号即分格；上下标片段并入它左边的格 */
export function rowCells(row: LRow): string[] {
  const cells: string[] = [];
  let current = "";
  let previousEnd = Number.NaN;
  for (const frag of row.frags) {
    if (frag.script === "base" && current !== "" && frag.line.bbox[0] - previousEnd >= 0.6 * row.size) {
      cells.push(current.trim());
      current = "";
    }
    current += frag.script === "sub" ? `_{${frag.text}}` : frag.script === "sup" ? `^{${frag.text}}` : frag.text;
    previousEnd = frag.line.bbox[2];
  }
  if (current.trim() !== "") {
    cells.push(current.trim());
  }
  return cells;
}

function alignedCells(left: LRow, right: LRow): number {
  let count = 0;
  for (const a of left.base) {
    const a0 = a.line.bbox[0];
    const a1 = a.line.bbox[2];
    const matched = right.base.some((b) => {
      const b0 = b.line.bbox[0];
      const b1 = b.line.bbox[2];
      return Math.abs(a0 - b0) <= 5 || Math.abs(a1 - b1) <= 5 || Math.abs((a0 + a1) / 2 - (b0 + b1) / 2) <= 5;
    });
    if (matched) {
      count += 1;
    }
  }
  return count;
}

/** 表格行：像单元格的行，且与同栏邻近的另一行至少两格对齐 */
export function markTabular(rows: LRow[], metrics: Metrics): void {
  const candidates = rows.filter((row) => cellLike(row));
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      if (b.page > a.page || (b.page === a.page && b.y0 - a.y1 > 3.5 * metrics.pitch)) {
        break;
      }
      if (a.page !== b.page || a.column !== b.column || Math.abs(a.baseline - b.baseline) > 3.5 * metrics.pitch) {
        continue;
      }
      if (alignedCells(a, b) >= 2) {
        a.tabular = true;
        b.tabular = true;
      }
    }
  }
}
