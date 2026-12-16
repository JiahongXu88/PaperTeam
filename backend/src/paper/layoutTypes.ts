/**
 * PDF 版面分析的共享类型（纯数据，JSON 可序列化）。
 *
 * 坐标系：未旋转页、左上角原点（与 pymupdf 文本提取、pageSizes 一致）。
 */

import type { RawPdfLine } from "./PdfParser.js";

export type Rect = [number, number, number, number];

/** 文本单元的版面角色（给 chunk.units / 覆盖台账 / 前置部分识别用） */
export type PaperTextRole =
  | "title"
  | "english-title"
  | "author"
  | "abstract"
  | "abstract-label"
  | "keywords"
  | "heading"
  | "body"
  | "caption"
  | "table"
  | "equation"
  | "reference"
  | "non-prose";

export type LayoutRemovalEvidence = "page-number-sequence" | "same-row-as-page-number" | "repeated-text-position";

/** 被识别为页眉 / 页脚并移出正文的一个片段（原文与坐标保留，可审计、可回放） */
export interface LayoutRemovedEntry {
  page: number;
  bbox: Rect;
  text: string;
  kind: "header" | "footer";
  evidence: LayoutRemovalEvidence;
}

export interface LayoutStats {
  lines: number;
  units: number;
  paragraphs: number;
  /** 跨页 / 跨栏续接的段落数 */
  crossPageJoins: number;
  crossColumnJoins: number;
  hyphenKept: number;
  hyphenDropped: number;
  tableUnits: number;
  equationUnits: number;
  rotatedLines: number;
  pagesWithColumns: number;
}

/** 版面分析台账（随 PaperDocument 持久化；旧产物没有此字段） */
export interface PaperLayoutLedger {
  version: 1;
  bodyFontSize: number;
  linePitch: number;
  removed: LayoutRemovedEntry[];
  stats: LayoutStats;
}

export interface LayoutTextPart {
  page: number;
  text: string;
}

/** 逻辑文本单元：一个段落 / 标题 / 图注 / 表格 / 公式 / 参考文献条目 */
export interface LayoutUnit {
  /** 首行所在页 */
  page: number;
  pageEnd: number;
  /** 首行在文档流中的序号（1 起，跨页单调递增） */
  order: number;
  bbox: Rect;
  role: PaperTextRole;
  text: string;
  /** 按页拆开的单元文本（页文本用；跨页单元每页一条，拼起来等于 text） */
  parts: LayoutTextPart[];
  /** 单元内最大的主字号 */
  size: number;
  rows: number;
  /** 首行居中且整单元右侧留白（题名 / 作者 / 居中摘要） */
  centered: boolean;
  /** TOC 锚点落在这个单元内（书签认定的节标题） */
  anchored: boolean;
  /** 落在这个单元里的书签序号（章节起点定位用） */
  anchorIndexes: number[];
}

export interface LayoutAnalysis {
  units: LayoutUnit[];
  ledger: PaperLayoutLedger;
}

/** 经 readGeometry 校验后的版面几何 */
export interface PaperGeometry {
  pageSizes: Array<{ w: number; h: number }>;
  /** 与 extraction.toc 一一对应；解析不出来为 null */
  tocAnchors: Array<{ page: number; x: number; y: number } | null>;
  /** 与 extraction.blocks 一一对应；没有合法行几何的块为空数组 */
  lines: RawPdfLine[][];
}

// ---- 内部结构（模块内使用） ----

/** 一个 pymupdf 行对象（片段） */
export interface LLine {
  index: number;
  page: number;
  text: string;
  bbox: Rect;
  size: number;
  bold: boolean;
  mathRatio: number;
  originY: number;
  rotated: boolean;
  /** 没有行几何的块（整块当一行）：不参与任何拼接 */
  legacy: boolean;
  removed?: "header" | "footer";
  /** 书签锚点落在这一行上（书签认定的节标题；永不当作页眉删除） */
  anchored?: boolean;
  /** 落在这一行上的书签序号（与 geometry.tocAnchors 对应） */
  anchorIndexes?: number[];
  colLeft: number;
  colRight: number;
  /** 所在栏（0 起；-1 = 横跨多栏 / 旋转文字） */
  column: number;
}

export interface Fragment {
  line: LLine;
  text: string;
  script: "base" | "sub" | "sup";
}

/** 视觉行：同一基线、同一栏的片段按 x 排序 */
export interface LRow {
  page: number;
  order: number;
  frags: Fragment[];
  base: Fragment[];
  bbox: Rect;
  baseline: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  size: number;
  bold: boolean;
  mathRatio: number;
  text: string;
  visible: number;
  colLeft: number;
  colRight: number;
  column: number;
  /** 栏内两端留白都很大且对称（题名 / 作者 / 居中标题） */
  centered: boolean;
  indent: number;
  /** 右端顶到栏右缘（两端对齐版式里 = 不是段末行） */
  full: boolean;
  /** 所在栏是两端对齐（长行右缘一致） */
  justified: boolean;
  rotated: boolean;
  legacy: boolean;
  anchored: boolean;
  tabular: boolean;
  firstInColumn: boolean;
  lastInColumn: boolean;
}

export interface Metrics {
  bodySize: number;
  pitch: number;
  cjkShare: number;
  /** 文档词表（小写）：行末连字符取舍的唯一依据 */
  tokens: Set<string>;
}

export interface Counters {
  crossPageJoins: number;
  crossColumnJoins: number;
  hyphenKept: number;
  hyphenDropped: number;
}
