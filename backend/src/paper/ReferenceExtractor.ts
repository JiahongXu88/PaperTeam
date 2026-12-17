/**
 * Reference / Citation Callout 提取。
 *
 * 从解析产物（非模型、确定性）提取：
 *   ReferenceEntry —— References 章节条目（numeric [n] 分割为主，
 *                     block 兜底；title/authors/year/venue/doi/arXiv best-effort）
 *   CitationCallout —— 正文引用标记：[1] / [2,3] / [4-7]（range 展开为
 *                     多条 relation）+ author-year best-effort
 *
 * 纪律：
 * - 关联不上就标 unresolved / invalid——绝不猜；
 * - [4-7] 展开成 4 条 reference relation，不是字符串；
 * - 全部 provenance（page / sectionId / chunkId）回链；页码按 chunk.units 取条目
 *   起始处真正所在的页（旧产物没有 units 时退回 chunk.pageStart）；
 * - References 节内的行接缝如实修复：汉字之间的换行 / 两端对齐空格拼回，行尾断词
 *   的软连字符标记拼合成词；已拍平的 ASCII 连字符形态（"Multi- Object"）不猜——
 *   断词位置保留连字符的写法作为 titleAlternatives 留给检索期逐个尝试。
 */

import { sha256Hex } from "../util/hash.js";
import type { CitationCallout, ReferenceEntry } from "../citation/integrity.js";
import {
  HYPHENATION_MARKER,
  REFERENCE_NORMALIZATION_VERSION,
  normalizeReferenceText,
  titleQueryVariants,
} from "../citation/referenceText.js";
import type { PaperTextRole } from "./layoutTypes.js";
import type { PaperChunk, PaperChunkUnit, PaperDocument } from "./types.js";

/**
 * 提取算法版本（纳入 references stage 指纹）：条目切分 / 文本归一化 / 字段解析
 * 任一变化就递增，让旧提取结果在下次 extract 时自动重算。
 * v3：callout 保留原始标记 rawText（citation group 信息不丢失——[35, 2, 5] 是
 * 一个组，不再是三条失去组归属的独立 relation）。
 * v4（M15.16）：出版年解析剔除 DOI / arXiv id / URL 标识符 span——标识符内的
 * 年形数字（arXiv 2004.10934 → "2004"）不再是出版年（P0-B 年份口径严谨性）。
 * v5：逐条页码（chunk.units）；汉字间换行 / 软连字符拼合（titleAlternatives 保留
 * 连字符形态）；中文句点式条目字段解析（作者按全角逗号切分、题名不再取成刊名）；
 * 刊期年份 vs 在线发表年份（onlineYear / onlineDate）。
 * v6：callout 的句子按真正的句末标点定位（。！？； 等全角标点与半角句末规则），限定在
 * 所在的段落单元内（标题 / 题注 / 公式等自成一体的小单元不向外吞正文）；带标记与句子
 * 在 chunk.text 内的字符跨度（markerStart / markerEnd / sentenceStart / sentenceEnd），
 * 引用与论断的绑定据此按位置校验。旧版只认 ASCII 的 . ! ?，中文段落整段被当成一句并
 * 截到 600 字，截断处之后的标记在句子里找不到位置。
 */
export const REFERENCE_EXTRACTION_VERSION = `v6.n${REFERENCE_NORMALIZATION_VERSION}`;

/** range 展开上限（防 [1-999] 之类解析事故） */
const RANGE_EXPAND_LIMIT = 60;

/** sentence 上下文半径（contextBefore/After） */
const CONTEXT_CHARS = 120;

/**
 * References 节内不是条目的单元（页级 section 归属的代价：同页图注/页眉/页码/
 * 作者简介块会落进参考文献 chunk）。CJK 期刊版式实测形态。
 */
const NON_ENTRY_UNIT =
  /^(?:[图表]\s*\d+|Fig\.?\s*\d+|Tab\.?\s+\d+|Figure\s+\d+|Table\s+\d+|作者简介|基金项目|通信作者|资助信息|Vol\.?\s*\d+|\d{1,4}$)/;

/** 页眉变体：CJK 作者名开头 + 行内含「第N卷/期」签名（如 CJIG 页眉「胡明娣，…
第27 卷／第5 期…」） */
function isNonEntryUnit(text: string): boolean {
  return NON_ENTRY_UNIT.test(text) || (text.length < 120 && /第\s*\d+\s*[卷期]/.test(text));
}

/**
 * author-year 条目起点（CJIG 实测：`Baek Y，` / `Alexandrov S V,` / `Child R,`）：
 * 大写姓氏词（含 PUA 字形替身与撇号连字符）后跟 1~3 个单字母缩写 + 逗号（全/半角）。
 * 续行（小写开头 / 出版地 / 页码 / DOI）不命中。
 */
const AUTHOR_YEAR_ENTRY_START =
  /^(?:(?:van|von|de|del|der|den|di|da|dos|do|du|la|le|el|al|bin|ibn|mac|mc)\s+)?\p{Lu}[\p{L}\p{M}'’\-\uE000-\uF8FF]*(?:\s+\p{Lu}\.?){1,3}(?:\s*[，,.．]|\s+and\s+|\s+(?=(?:19|20)\d{2}))/u;

/**
 * author-year 条目终止符（CJIG 实测条目都以之收尾）：DOI/文献标识全/半角方括号、
 * URL（.pdf/.html 等）、页码区间（可带句点）、或全/半角右括号（双语条目的中文括注收尾）。长作者列表跨行换行的续行虽然也以
 * 「姓氏+缩写」开头，但上一行不以终止符收尾——据此区分真条目边界与作者换行。
 */
const AUTHOR_YEAR_ENTRY_END =
  /(?:[］\]]|[）)](?:\s*[．.;,;])?|pdf\b|html?\b|https?\s*[：:]\/\/\S*|\d{1,4}\s*[-–—]\s*\d{1,4}\s*[.．]?|[,，]\s*\d{1,3}$)\s*$/i;

export interface ExtractionResult {
  references: ReferenceEntry[];
  callouts: CitationCallout[];
  notes: string[];
}

/** extract 的结构化输入（M15.16：AssembledPaper 与 PaperDocument 都满足——只消费这两个字段） */
export type ReferenceExtractionDocument = Pick<PaperDocument, "referencesSectionId" | "chunks">;

export class ReferenceExtractor {
  extract(document: ReferenceExtractionDocument): ExtractionResult {
    const referencesSectionId = document.referencesSectionId;
    const notes: string[] = [];
    const bodyChunks = document.chunks.filter(
      (chunk) => referencesSectionId === undefined || chunk.sectionId !== referencesSectionId,
    );
    const referenceChunks =
      referencesSectionId === undefined
        ? []
        : document.chunks.filter((chunk) => chunk.sectionId === referencesSectionId);

    if (referencesSectionId === undefined) {
      notes.push("未识别到 References 章节（条目为空；正文标记仍提取）");
    }

    const references = this.extractReferences(referenceChunks, notes);
    const callouts = this.extractCallouts(bodyChunks, references, notes);
    return { references, callouts, notes };
  }

  // ---- References 条目 ----

  /** chunk text 由 block 以 \n\n 连接——先还原 block 单元，再按 [n] 归并 */
  private extractReferences(chunks: PaperChunk[], notes: string[]): ReferenceEntry[] {
    const sectionId = chunks[0]?.sectionId ?? "";
    const units: Array<{ page: number; chunkId: string; text: string }> = [];
    for (const chunk of chunks) {
      const locator = new UnitLocator(chunk);
      // 归一化必须在按 \n\n 切单元之前：pymupdf 会把跨列/跨页的一行拆成两个 block
      // （"Byte-\n\ntrack"），切完再修就只剩 "Byte- track"。断词只去换行、保留连字符，
      // 不猜原词是 ByteTrack 还是 multi-object——检索期由 query variants 处理
      for (const part of normalizeReferenceText(chunk.text).split(/\n{2,}/)) {
        const text = part.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
        if (text !== "" && !isNonEntryUnit(text)) {
          units.push({ page: locator.pageOfUnit(text), chunkId: chunk.chunkId, text });
        }
      }
    }
    if (units.length === 0) {
      return [];
    }

    // numeric 模式：以 [n] 开头的单元为条目起点；无标记的续行单元并入上一条
    const numericHead = /^\[(\d{1,3})\]\s*/;
    const hasNumeric = units.some((unit) => numericHead.test(unit.text));
    if (hasNumeric) {
      return this.collectNumeric(units, numericHead, sectionId, notes);
    }
    return this.collectAuthorYear(units, sectionId, notes);
  }

  private collectNumeric(
    units: Array<{ page: number; chunkId: string; text: string }>,
    numericHead: RegExp,
    sectionId: string,
    notes: string[],
  ): ReferenceEntry[] {
    const collected: Array<{ number?: number; text: string; page: number; chunkId: string }> = [];
    let sawNumeric = false;
    for (const unit of units) {
      const match = numericHead.exec(unit.text);
      if (match !== null) {
        sawNumeric = true;
        collected.push({
          number: Number.parseInt(match[1] ?? "0", 10),
          text: unit.text.slice(match[0].length).trim(),
          page: unit.page,
          chunkId: unit.chunkId,
        });
        continue;
      }
      if (sawNumeric && collected.length > 0) {
        const last = collected[collected.length - 1]!;
        last.text = `${last.text} ${unit.text}`.trim();
        continue;
      }
      if (!sawNumeric) {
        collected.push({ text: unit.text, page: unit.page, chunkId: unit.chunkId });
      }
    }
    if (!sawNumeric) {
      notes.push("References 无 [n] 编号（author-year 风格：按 block 单元切分，字段提取 best-effort）");
    } else {
      // section 边界是页级的：References 标题常在页中，标题前的正文块
      // （上一章结尾）不是参考文献——丢弃首个 [n] 条目之前的全部单元
      const firstNumeric = collected.findIndex((entry) => entry.number !== undefined);
      if (firstNumeric > 0) {
        collected.splice(0, firstNumeric);
      }
    }

    return collected.map((entry, index) => toReferenceEntry(entry, index, sectionId));
  }

  /**
   * author-year 无编号条目（CJIG 实测版式：`Surname X， Surname Y and Surname Z. 2019.
   * Title//Venue…`）。每个视觉行是独立 block：以「大写姓氏 + 1~3 个单字母缩写 + 逗号」
   * 行首作为条目起点合并续行；首个条目起点之前的单元（同页正文结尾/页眉）丢弃。
   */
  private collectAuthorYear(
    units: Array<{ page: number; chunkId: string; text: string }>,
    sectionId: string,
    notes: string[],
  ): ReferenceEntry[] {
    const collected: Array<{ text: string; page: number; chunkId: string }> = [];
    for (const unit of units) {
      const last = collected[collected.length - 1];
      const terminated = last !== undefined && AUTHOR_YEAR_ENTRY_END.test(last.text);
      if (AUTHOR_YEAR_ENTRY_START.test(unit.text) && (last === undefined || terminated)) {
        collected.push({ text: unit.text, page: unit.page, chunkId: unit.chunkId });
        continue;
      }
      if (last !== undefined) {
        last.text = `${last.text} ${unit.text}`.trim();
      }
      // 首个条目起点之前的单元（同页正文结尾/页眉）丢弃
    }
    if (collected.length > 0) {
      notes.push("References 无 [n] 编号（author-year 风格：按作者行首合并条目，字段提取 best-effort）");
    }
    return collected.map((entry, index) => toReferenceEntry(entry, index, sectionId));
  }

  // ---- 正文引用标记 ----

  private extractCallouts(
    bodyChunks: PaperChunk[],
    references: ReferenceEntry[],
    notes: string[],
  ): CitationCallout[] {
    const byNumber = new Map<number, ReferenceEntry>();
    for (const reference of references) {
      if (reference.number !== undefined && !byNumber.has(reference.number)) {
        byNumber.set(reference.number, reference);
      }
    }
    const callouts: CitationCallout[] = [];
    const maxReferenceNumber = references.reduce(
      (max, reference) => (reference.number !== undefined ? Math.max(max, reference.number) : max),
      0,
    );
    const pushCallout = (callout: Omit<CitationCallout, "citationId">) => {
      callouts.push({ ...callout, citationId: `CT${String(callouts.length + 1).padStart(3, "0")}` });
    };
    for (const chunk of bodyChunks) {
      const text = chunk.text;
      // numeric：[1] / [2,3] / [4-7] / [2,3,5-7]（含 en-dash）
      const numericPattern = /\[(\d{1,3}(?:\s*[,–-]\s*\d{1,3})*)\]/g;
      for (const match of text.matchAll(numericPattern)) {
        const inner = match[1] ?? "";
        const expanded = expandNumericList(inner);
        if (expanded.length === 0) {
          continue;
        }
        const relations = expanded.map((label) => {
          const reference = byNumber.get(label);
          if (reference === undefined) {
            // 无条目可关联：编号超出 References 最大编号 → invalid（明显无效数字）；
            // 在编号范围内的空缺 → unresolved（不猜）。完全没有条目时一律 unresolved。
            return {
              label: String(label),
              status:
                maxReferenceNumber > 0 && label > maxReferenceNumber
                  ? ("invalid" as const)
                  : ("unresolved" as const),
            };
          }
          return { label: String(label), referenceId: reference.referenceId, status: "resolved" as const };
        });
        const location = locateCalloutSentence(chunk, match.index ?? 0, (match[0] ?? "").length);
        pushCallout({
          style: "numeric",
          references: relations,
          rawText: match[0] ?? "",
          page: pageOfOffset(chunk, match.index ?? 0),
          sectionId: chunk.sectionId,
          chunkId: chunk.chunkId,
          sentence: location.sentence,
          markerStart: location.markerStart,
          markerEnd: location.markerEnd,
          ...(location.markerOffset !== undefined ? { markerOffset: location.markerOffset } : {}),
          sentenceStart: location.sentenceStart,
          sentenceEnd: location.sentenceEnd,
          ...(location.sentenceTruncated ? { sentenceTruncated: true as const } : {}),
          ...(location.before !== "" ? { contextBefore: location.before } : {}),
          ...(location.after !== "" ? { contextAfter: location.after } : {}),
        });
      }
      // author-year：(Surname, 2017) / (Surname et al., 2017) / (Surname and Other, 2017)
      const authorYearPattern =
        /\(([A-Z][A-Za-z'’-]+(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-z'’-]+))?),?\s*((?:19|20)\d{2}[a-z]?)\)/g;
      for (const match of text.matchAll(authorYearPattern)) {
        const label = `${match[1] ?? ""}, ${match[2] ?? ""}`;
        const relations = resolveAuthorYear(label, references);
        const location = locateCalloutSentence(chunk, match.index ?? 0, (match[0] ?? "").length);
        pushCallout({
          style: "author-year",
          references: relations,
          rawText: match[0] ?? "",
          page: pageOfOffset(chunk, match.index ?? 0),
          sectionId: chunk.sectionId,
          chunkId: chunk.chunkId,
          sentence: location.sentence,
          markerStart: location.markerStart,
          markerEnd: location.markerEnd,
          ...(location.markerOffset !== undefined ? { markerOffset: location.markerOffset } : {}),
          sentenceStart: location.sentenceStart,
          sentenceEnd: location.sentenceEnd,
          ...(location.sentenceTruncated ? { sentenceTruncated: true as const } : {}),
          ...(location.before !== "" ? { contextBefore: location.before } : {}),
          ...(location.after !== "" ? { contextAfter: location.after } : {}),
        });
      }
      // 中文 author-year（CJK 期刊正文实测）：`Liao等人（2020）` / `Islam 等人(2017)` / `李四等（2020）`
      // 全/半角括号都认；姓名可为拉丁或 ≤4 字汉字，必须带 等/等人/et al. 标记（降误报）
      const cjkAuthorYearPattern =
        /(\p{Script=Latin}[\p{Script=Latin}'’\-]*|\p{Script=Han}{1,4})\s*(?:等\s*人?|et\s+al\.?)\s*[（(]\s*((?:19|20)\d{2}[a-z]?)\s*[)）]/gu;
      for (const match of text.matchAll(cjkAuthorYearPattern)) {
        const label = `${match[1] ?? ""}, ${match[2] ?? ""}`;
        const relations = resolveAuthorYear(label, references);
        const location = locateCalloutSentence(chunk, match.index ?? 0, (match[0] ?? "").length);
        pushCallout({
          style: "author-year",
          references: relations,
          rawText: match[0] ?? "",
          page: pageOfOffset(chunk, match.index ?? 0),
          sectionId: chunk.sectionId,
          chunkId: chunk.chunkId,
          sentence: location.sentence,
          markerStart: location.markerStart,
          markerEnd: location.markerEnd,
          ...(location.markerOffset !== undefined ? { markerOffset: location.markerOffset } : {}),
          sentenceStart: location.sentenceStart,
          sentenceEnd: location.sentenceEnd,
          ...(location.sentenceTruncated ? { sentenceTruncated: true as const } : {}),
          ...(location.before !== "" ? { contextBefore: location.before } : {}),
          ...(location.after !== "" ? { contextAfter: location.after } : {}),
        });
      }
    }
    if (callouts.length === 0 && bodyChunks.length > 0) {
      notes.push("正文未提取到引用标记（可能是纯 author-year 或无引用）");
    }
    return callouts;
  }
}

// ---- 逐条页码（chunk.units）----

/** 偏移量所在单元的页码；units 缺省或覆盖不到该偏移 → chunk.pageStart */
function pageOfOffset(chunk: PaperChunk, offset: number): number {
  const units = chunk.units;
  if (units === undefined) {
    return chunk.pageStart;
  }
  for (const unit of units) {
    if (offset >= unit.start && offset < unit.end) {
      return unit.page;
    }
  }
  return chunk.pageStart;
}

/**
 * 文本的字母数字骨架（NFKC、小写、去空白与标点），每个骨架字符记录它在原文中的偏移。
 * 归一化（断词修复 / 空白折叠 / 连字符变体）不改变字母数字字符的先后次序，所以条目
 * 单元的骨架前缀在 chunk 原文骨架里的位置就是它真正的起始处——据此把归一化后的单元
 * 对回 chunk.units 的页码。
 */
function alnumSkeleton(text: string): { chars: string[]; offsets: number[] } {
  const chars: string[] = [];
  const offsets: number[] = [];
  // 按码点遍历（偏移量记 UTF-16 单元下标，与 chunk.units 的 start/end 同一口径）
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index) ?? 0;
    const char = String.fromCodePoint(codePoint);
    index += char.length;
    if (!/[\p{L}\p{N}]/u.test(char)) {
      continue;
    }
    for (const part of char.normalize("NFKC").toLowerCase()) {
      chars.push(part);
      offsets.push(index - char.length);
    }
  }
  return { chars, offsets };
}

const UNIT_PREFIX_CHARS = 16;

/** 把归一化后的条目单元对回 chunk 原文位置（顺序前进匹配，不回溯） */
class UnitLocator {
  private readonly skeleton: string;
  private readonly offsets: number[];
  private cursor = 0;

  constructor(private readonly chunk: PaperChunk) {
    const skeleton = alnumSkeleton(chunk.text);
    this.skeleton = skeleton.chars.join("");
    this.offsets = skeleton.offsets;
  }

  pageOfUnit(unitText: string): number {
    const prefix = alnumSkeleton(unitText).chars.join("").slice(0, UNIT_PREFIX_CHARS);
    if (prefix === "" || this.chunk.units === undefined) {
      return this.chunk.pageStart;
    }
    let at = this.skeleton.indexOf(prefix, this.cursor);
    if (at < 0 && prefix.length > 6) {
      at = this.skeleton.indexOf(prefix.slice(0, 6), this.cursor);
    }
    if (at < 0) {
      return this.chunk.pageStart;
    }
    this.cursor = at + 1;
    return pageOfOffset(this.chunk, this.offsets[at] ?? 0);
  }
}

// ---- 条目字段 best-effort 提取 ----

function toReferenceEntry(
  entry: { number?: number; text: string; page: number; chunkId: string },
  index: number,
  sectionId: string,
): ReferenceEntry {
  const rawText = entry.number !== undefined ? `[${entry.number}] ${cleanEntryText(entry.text)}` : cleanEntryText(entry.text);
  const fields = parseReferenceFields(entry.text);
  return {
    referenceId: `R${String(index + 1).padStart(3, "0")}`,
    ...(entry.number !== undefined ? { number: entry.number } : {}),
    rawText,
    ...fields,
    page: entry.page,
    sectionId,
    ...(entry.chunkId !== "" ? { chunkId: entry.chunkId } : {}),
    fingerprint: sha256Hex(rawText),
  };
}

/** 条目原文的存储形态：汉字间换行拼回、软连字符标记拼合成词（断词不确定性由 titleAlternatives 承担） */
export function cleanEntryText(text: string): string {
  return joinSoftHyphens(joinCjkLineBreaks(text)).replace(/\s+/g, " ").trim();
}

const CJK_CHAR = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
/** 汉字之间的空格（换行 / 两端对齐留下的）：中文没有词间空格 */
const CJK_SPACE = new RegExp(`([${CJK_CHAR}])[ \\u00A0]+(?=[${CJK_CHAR}])`, "gu");
/** 软连字符标记 + 可选的合并空格 + 小写续词：断词位置拼合成词 */
const SOFT_HYPHEN_BREAK = new RegExp(`(\\p{L})${HYPHENATION_MARKER}[ ]*(?=\\p{Ll})`, "gu");

/** 汉字 ↔ 汉字之间的空格去掉；拉丁词之间、汉字与拉丁词之间的空格保留 */
export function joinCjkLineBreaks(text: string): string {
  return text.replace(CJK_SPACE, "$1");
}

/**
 * 软连字符标记拼合成词（"Byte\u00ADtrack" → "Bytetrack"、"Con\u00AD ference" → "Conference"）。
 * 已拍平的 ASCII 连字符形态（"Multi- Object"、"D- FINE"）不动——那可能是真实复合词。
 */
export function joinSoftHyphens(text: string): string {
  return text.replace(SOFT_HYPHEN_BREAK, "$1").replace(/\u00AD/g, "");
}

/** title/year/doi/arxiv/authors/venue best-effort（解析失败的字段留空，不猜） */
export function parseReferenceFields(text: string): Partial<ReferenceEntry> {
  const out: Partial<ReferenceEntry> = {};
  const prose = joinCjkLineBreaks(text);
  // 印刷空格修复（CJIG 版式实测：DOI/URL 内被排成 "10. 1007 / 978-…"、"https:/ / arxiv. org/ …"）
  const identifiers = despaceIdentifierSpans(prose);

  const doiMatch = /(?:doi:|https?:\/\/doi\.org\/|DOI:\s*)?(10\.\d{4,9}\/[^\s"<>[\]]+)/i.exec(identifiers);
  if (doiMatch !== null) {
    out.doi = normalizeDoi(doiMatch[1] ?? "");
  }

  const arxivMatch =
    /arxiv(?:\.org)?[/:\s]*(?:abs|pdf)?\/?\s*(\d{4}\.\d{4,5})(v\d+)?/i.exec(identifiers);
  if (arxivMatch !== null) {
    out.arxivId = arxivMatch[1] ?? "";
  }

  // 在线发表标注（"Online 29 October 2026" / "Published online: …" / "Epub …" / "网络出版日期: …"）：
  // 其中的日期是在线发表日期，不是刊期年份——先摘出来，年份口径见下
  const online = parseOnlineNote(identifiers);
  const proseWithoutOnline = online !== undefined ? removeSpan(identifiers, online.start, online.end) : identifiers;

  // 出版年：在剔除标识符 span 与在线发表标注后的文本上取最后一个年形数字（M15.16：arXiv
  // 2004.10934 / DOI 10.1109/...2016.98 内的年形数字不是出版年——先剥离再取）。
  // 条目末尾的年份是刊期 / 卷期年份；只有在线年份、没有刊期年份时才用它当出版年。
  const yearsText = proseWithoutOnline
    .replace(/10\s*[.．]\s*\d{4,5}\s*[/／][^\s］\]]*/gi, " ")
    .replace(/arxiv(?:\.org)?[/:\s]*(?:abs|pdf)?\/?\s*\d{4}\.\d{4,5}(?:v\d+)?/gi, " ")
    .replace(/https?\s*[：:]\s*\/\s*\/\S*/gi, " ");
  const years = [...yearsText.matchAll(/\b((?:19|20)\d{2})\b/g)].map((m) => Number.parseInt(m[1] ?? "0", 10));
  if (years.length > 0) {
    out.year = years[years.length - 1]; // 条目末尾年份通常是出版年
  } else if (online !== undefined) {
    out.year = online.year;
  }
  if (online !== undefined) {
    out.onlineYear = online.year;
    if (online.date !== undefined) {
      out.onlineDate = online.date;
    }
  }

  const structured: { authors?: string[]; title: string; venue?: string; year?: number } | null =
    parseQuotedTitleStyle(proseWithoutOnline) ??
    parseCjigAuthorYearStyle(proseWithoutOnline) ??
    parseGbt7714Style(proseWithoutOnline) ??
    parseChinesePeriodStyle(proseWithoutOnline);
  if (structured !== null) {
    if (structured.authors !== undefined) {
      out.authors = structured.authors;
    }
    out.title = structured.title;
    if (Number.isInteger(structured.year)) {
      out.year = structured.year;
    }
    if (structured.venue !== undefined) {
      out.venue = structured.venue;
    }
  } else {
    // 分段启发：作者段在最前；标题段 = 首个非作者形态的 ≥4 词段。
    // 先按"不切姓名首字母"的规则分段（IEEE 的 C.-Y. Wang），找不到标题再退回朴素句点分段（APA 的 Surname, I. Title）
    const guarded = segmentsOf(proseWithoutOnline, /(?<=[a-z)\]”"])[.!?]\s+/);
    const plain = segmentsOf(proseWithoutOnline, /(?<=[.!?])\s+|\.\s+/);
    const picked = pickTitleSegment(guarded) ?? pickTitleSegment(plain);
    if (picked !== undefined) {
      out.authors = splitAuthors(picked.authorSegment);
      out.title = picked.title;
    }
  }

  // 出版物段：去掉已识别的标题后再找（否则含 "Conference" 的标题会被当成 venue）。
  // 结构化解析（CJIG 等）已给出 venue 时跳过，避免段式启发覆盖更精确的结果
  if (out.venue === undefined) {
    const withoutTitle = out.title !== undefined ? proseWithoutOnline.replace(out.title, " ") : proseWithoutOnline;
    const venueMatch = segmentsOf(withoutTitle, /(?<=[a-z)\]”"])[.,]\s+/)
      .slice(1)
      .find((segment) =>
        /\b(proceedings|journal|transactions|letters|review|conference|workshop|symposium|nature|science|ieee|acm|springer|elsevier|corr|abs\/)\b/i.test(
          segment,
        ),
      );
    if (venueMatch !== undefined) {
      out.venue = cleanEntryText(venueMatch)
        .replace(/^[“”",.\s]+/, "")
        .replace(/\s*\(\d{4}\)\s*$/, "")
        .trim()
        .slice(0, 200);
    }
  }
  projectTitle(out);
  if (out.venue !== undefined) {
    out.venue = joinSoftHyphens(out.venue);
  }
  return out;
}

/**
 * 标题的存储形态：断词位置拼合成词（标题里不再有 U+00AD）；断词处保留连字符的写法
 * 作为 titleAlternatives（检索期两种写法都试，不在这里猜原词）。
 */
function projectTitle(fields: Partial<ReferenceEntry>): void {
  if (fields.title === undefined || !fields.title.includes(HYPHENATION_MARKER)) {
    return;
  }
  // 跨 block 合并留下的「标记 + 空格」先收成标记，让 variants 机制能识别
  const marked = fields.title.replace(new RegExp(`${HYPHENATION_MARKER}\\s+(?=\\p{Ll})`, "gu"), HYPHENATION_MARKER);
  const variants = titleQueryVariants(marked);
  const clean = variants[0] ?? joinSoftHyphens(marked);
  const alternatives = variants.slice(1).filter((variant) => !variant.includes(HYPHENATION_MARKER) && variant !== clean);
  fields.title = clean;
  if (alternatives.length > 0) {
    fields.titleAlternatives = alternatives;
  }
}

function segmentsOf(text: string, splitter: RegExp): string[] {
  return text
    .split(splitter)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
}

/** 首段视为作者；其后首个 ≥4 词且不像出版信息的段视为标题 */
function pickTitleSegment(segments: string[]): { authorSegment: string; title: string } | undefined {
  if (segments.length < 2) {
    return undefined;
  }
  const titleSegment = segments
    .slice(1)
    .find(
      (segment) =>
        countWords(segment) >= 4 &&
        !/^(in|proceedings|vol|no|pp|pages|arxiv|corr|abs\/)/i.test(segment) &&
        !/^\d{4}$/.test(segment) &&
        !/\b(?:et al|editor|Proceedings of the)\b/i.test(segment),
    );
  if (titleSegment === undefined) {
    return undefined;
  }
  return { authorSegment: segments[0] ?? "", title: titleSegment.replace(/["“”]/g, "").trim() };
}

/**
 * IEEE / ACM 风格：`A. Author, B. Author, and C. Author, “Title,” Venue, year.`
 * 引号内就是标题（弯引号 / 直引号都算），引号前是作者段。
 */
function parseQuotedTitleStyle(text: string): { authors?: string[]; title: string } | null {
  const match = /^(.*?)[,.]?\s*[“"]([^”"]{8,400})[,.]?[”"]/.exec(text);
  if (match === null) {
    return null;
  }
  const title = (match[2] ?? "").replace(/[,.\s]+$/, "").trim();
  if (countWords(title) < 2 && title.length < 12) {
    return null;
  }
  const authors = splitAuthors((match[1] ?? "").trim());
  return { ...(authors !== undefined ? { authors } : {}), title };
}

/**
 * GB/T 7714（中文论文常见）：`张三, 李四. 标题[J]. 期刊, 2021, 44(3): 1-20.`
 * 文献类型标识 [J]/[C]/[M]/[D]/[EB/OL]… 前面是标题，再往前以句点分隔的是作者段。
 */
function parseGbt7714Style(text: string): { authors?: string[]; title: string } | null {
  const match = /^(.*?)[.．]\s*([^.．\[]{4,300}?)\s*\[(?:J|C|M|D|N|P|R|S|EB\/OL|DB\/OL|J\/OL|C\/OL)\]/.exec(text);
  if (match === null) {
    return null;
  }
  const title = (match[2] ?? "").trim();
  if (title === "") {
    return null;
  }
  const authors = splitChineseAuthors((match[1] ?? "").trim());
  return { ...(authors !== undefined ? { authors } : {}), title };
}

/**
 * 中文句点式（v5；无文献类型标识的中文著录）：
 *   `刘玉杰，窦长红，赵其鲁，李宗民. 基于状态预测和运动结构的在线多目标跟踪. 计算机辅助设计与图形学学报, 30(2):289–297, 2018.`
 * 作者段在最前（， , 、 ; ； 分隔），其后一段是题名，再后是出版项（刊名, 卷(期):页, 年）。
 * 旧启发式按「首个 ≥4 词的段」取标题，会把刊名段当成标题、把作者留成一整串——
 * 这正是真实 run 里一条中文文献被各库「无匹配」的原因。只在作者段或题名段含汉字时
 * 启用：英文条目沿用既有启发式，行为不变。
 */
function parseChinesePeriodStyle(text: string): { authors?: string[]; title: string; venue?: string; year?: number } | null {
  const segments = text
    .split(/[.．]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  if (segments.length < 3) {
    return null;
  }
  const [authorSegment, titleSegment, ...rest] = segments as [string, string, ...string[]];
  const hasHan = (value: string | undefined): boolean => value !== undefined && /\p{Script=Han}/u.test(value);
  if (!hasHan(authorSegment) && !hasHan(titleSegment)) {
    return null;
  }
  const authors = splitChineseAuthorList(authorSegment);
  if (authors === undefined || !looksLikeTitleSegment(titleSegment)) {
    return null;
  }
  const publication = parsePublicationTail(rest.join(". "));
  return {
    authors,
    title: titleSegment,
    ...(publication.venue !== undefined ? { venue: publication.venue } : {}),
    ...(publication.year !== undefined ? { year: publication.year } : {}),
  };
}

/** 题名段不能是出版项：卷(期):页 / 年份 / 出版物引导词 */
function looksLikeTitleSegment(segment: string): boolean {
  if (!/\p{L}/u.test(segment) || /^\d{4}$/.test(segment)) {
    return false;
  }
  if (/\d+\s*\(\d+\s*[-–]?\s*\d*\)\s*[:：]/.test(segment) || /\b(?:vol|no|pp|pages)\.?\s*\d+/i.test(segment)) {
    return false;
  }
  return !/^(?:in|proceedings|journal|transactions)\b/i.test(segment);
}

/** 作者名单：全/半角逗号、顿号、分号分隔；每个名字像人名（汉字名或拉丁姓名），不含数字 */
function splitChineseAuthorList(segment: string): string[] | undefined {
  const names = segment
    .split(/[,，;；、]/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (names.length === 0 || names.length > 15) {
    return undefined;
  }
  for (const name of names) {
    if (name.length > 40 || /\d/.test(name) || !/\p{L}/u.test(name)) {
      return undefined;
    }
    if (/\p{Script=Han}/u.test(name)) {
      const length = [...name].length;
      if (length < 2 || length > 12) {
        return undefined;
      }
    } else if (!/^[A-Za-z][A-Za-z .'\-]*$/.test(name) || countWords(name) > 5) {
      return undefined;
    }
  }
  return names;
}

/**
 * 出版项（`刊名, 卷(期):页, 年` 及其变体，顺序不敏感）：逗号分隔的片段里，年份 → year，
 * 卷(期):页 / 卷号 / 页码跳过，第一个含文字的片段 → venue。
 */
function parsePublicationTail(tail: string): { venue?: string; year?: number } {
  const out: { venue?: string; year?: number } = {};
  for (const piece of tail
    .split(/[,，]/)
    .map((part) => part.trim())
    .filter((part) => part !== "")) {
    const yearMatch = /^((?:19|20)\d{2})[a-z]?$/.exec(piece);
    if (yearMatch !== null) {
      out.year ??= Number.parseInt(yearMatch[1] ?? "", 10);
      continue;
    }
    if (/^\d+\s*\(\d+\)\s*[:：]\s*\S+$/.test(piece) || /^\d+$/.test(piece) || /^\d+\s*[-–—]\s*\d+$/.test(piece)) {
      continue;
    }
    if (out.venue === undefined && /\p{L}/u.test(piece)) {
      out.venue = piece.slice(0, 200);
    }
  }
  if (out.year === undefined) {
    const years = [...tail.matchAll(/\b((?:19|20)\d{2})\b/g)];
    const last = years[years.length - 1];
    if (last !== undefined) {
      out.year = Number.parseInt(last[1] ?? "", 10);
    }
  }
  return out;
}

// ---- 在线发表标注 ----

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAME = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/** 完整日期（不含裸年份）：日月年 / 月日年 / 年月日 / 年月 / ISO / 中文 */
const FULL_DATE = `(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{4}\\s*年\\s*\\d{1,2}\\s*月(?:\\s*\\d{1,2}\\s*日)?|\\d{1,2}\\s+${MONTH_NAME}[a-z]*\\.?,?\\s+\\d{4}|${MONTH_NAME}[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{4}|\\d{4}\\s+${MONTH_NAME}[a-z]*\\.?\\s+\\d{1,2}|\\d{4}\\s+${MONTH_NAME}[a-z]*\\.?|\\d{4}\\/\\d{1,2}\\/\\d{1,2})`;
const ANY_DATE = `(?:${FULL_DATE}|(?:19|20)\\d{2})`;
/** 明确的在线发表用语（后接裸年份也算） */
const ONLINE_KEYWORD = "(?:published\\s+online|available\\s+online|online-first|epub|prepublished|网络出版(?:日期|时间)|网络首发(?:日期)?|在线发表(?:日期|时间)?|在线出版(?:日期|时间)?)";
const ONLINE_NOTE_LATIN = new RegExp(`\\b(?:${ONLINE_KEYWORD}\\s*[:：]?\\s*(${ANY_DATE})|online\\s+(${FULL_DATE}))`, "gi");
const ONLINE_NOTE_CJK = new RegExp(`(?:${ONLINE_KEYWORD}\\s*[:：]?\\s*(${ANY_DATE}))`, "g");

interface OnlineNote {
  year: number;
  date?: string;
  start: number;
  end: number;
}

/**
 * 条目里的在线发表标注（"…, 2027. Online 29 October 2026." / "Published online: 2025-01-15." /
 * "Epub 2026 Oct 29." / "网络出版日期: 2020-06-15."）。裸 "Online" 必须后接完整日期才算——
 * 标题里的 "Online tracking" / "online 2020 survey" 不会被误当成发表日期。
 */
function parseOnlineNote(text: string): OnlineNote | undefined {
  for (const pattern of [ONLINE_NOTE_LATIN, ONLINE_NOTE_CJK]) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match === null) {
      continue;
    }
    const expression = (match[1] ?? match[2] ?? "").trim();
    const parsed = parseDateExpression(expression);
    if (parsed === undefined) {
      continue;
    }
    return { ...parsed, start: match.index, end: match.index + match[0].length };
  }
  return undefined;
}

/** 日期表达 → 年份（+ ISO 日期；可解析时） */
function parseDateExpression(expression: string): { year: number; date?: string } | undefined {
  const value = expression.trim().replace(/[.,;]+$/, "");
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (match !== null) {
    return { year: Number(match[1]), date: isoDate(match[1]!, match[2]!, match[3]!) };
  }
  match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(value);
  if (match !== null) {
    return { year: Number(match[1]), date: isoDate(match[1]!, match[2]!, match[3]!) };
  }
  match = /^(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?$/.exec(value);
  if (match !== null) {
    return { year: Number(match[1]), ...(match[3] !== undefined ? { date: isoDate(match[1]!, match[2]!, match[3]) } : {}) };
  }
  match = /^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(value);
  if (match !== null) {
    const month = monthIndex(match[2]!);
    return month === undefined ? undefined : { year: Number(match[3]), date: isoDate(match[3]!, String(month), match[1]!) };
  }
  match = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(value);
  if (match !== null) {
    const month = monthIndex(match[1]!);
    return month === undefined ? undefined : { year: Number(match[3]), date: isoDate(match[3]!, String(month), match[2]!) };
  }
  match = /^(\d{4})\s+([A-Za-z]+)\.?(?:\s+(\d{1,2}))?$/.exec(value);
  if (match !== null) {
    const month = monthIndex(match[2]!);
    if (month === undefined) {
      return undefined;
    }
    return { year: Number(match[1]), ...(match[3] !== undefined ? { date: isoDate(match[1]!, String(month), match[3]) } : {}) };
  }
  match = /^((?:19|20)\d{2})$/.exec(value);
  if (match !== null) {
    return { year: Number(match[1]) };
  }
  return undefined;
}

function monthIndex(name: string): number | undefined {
  const index = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  return index < 0 ? undefined : index + 1;
}

function isoDate(year: string, month: string, day: string): string {
  return `${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function removeSpan(text: string, start: number, end: number): string {
  return `${text.slice(0, start)} ${text.slice(end)}`;
}

function splitChineseAuthors(segment: string): string[] | undefined {
  const names = segment
    .split(/[,，;；]|\s+and\s+|\s+等/)
    .map((name) => name.trim())
    .filter((name) => name !== "" && name.length <= 40 && !/\d/.test(name));
  return names.length >= 1 && names.length <= 15 ? names : undefined;
}

/**
 * DOI / URL 印刷空格去除（CJK 期刊排版实测：标识符内部被插入空格——
 * `[DOI: 10. 1007 / 978-3-7908-2604-3_16]`、`https:/ / arxiv. org/ pdf/ 1904. 10509. pdf`）。
 * 只在标识符 span 内去空白（DOI 从 `10 .` 起到配对括号/串尾；URL 从协议起到括号/串尾），
 * 不动其余文本——这是排版噪声归一，与连字归一同一纪律，不是猜测补全。
 */
export function despaceIdentifierSpans(text: string): string {
  return text
    .replace(/10\s*[.．]\s*\d{4,5}\s*[/／][^］\]]*/g, (span) => span.replace(/\s+/g, ""))
    .replace(/https?\s*[：:]\s*\/\s*\/[^［\]]*/gi, (span) => span.replace(/\s+/g, ""));
}

/**
 * CJIG author-year 著录（中国学术期刊常见）：
 * `Authors. Year. Title//Venue. Place： Publisher： pages ［DOI：…］`。
 * 会议条目以 `//` 分隔题名与出版项（印刷变体 `/ /`）；期刊条目 `//` 缺省，
 * 题名取到句点为止。作者段兼容全/半角逗号与 " and "。
 */
function parseCjigAuthorYearStyle(
  text: string,
): { authors?: string[]; title: string; venue?: string; year?: number } | null {
  const match =
    /^([\p{L}\p{M}\u00AD\uE000-\uF8FF'’\-.,，;；、\s]{3,200}?)[.．]\s*((?:19|20)\d{2}\s?[a-z]?)[.．]\s+(.+)$/u.exec(text);
  if (match === null) {
    return null;
  }
  const authors = splitChineseAuthors((match[1] ?? "").trim());
  if (authors === undefined) {
    return null;
  }
  const rest = (match[3] ?? "").replace(/\/\s*\//g, "//");
  const separator = rest.indexOf("//");
  const body = separator >= 0 ? rest.slice(0, separator) : rest;
  const title = (body.split(/[.．]/)[0] ?? "")
    .replace(/\s*[［[]\s*[A-Za-z]{1,2}(?:\s*\/\s*OL)?\s*[\]］]\s*.*$/u, "")
    .trim();
  if (title === "" || countWords(title) < 2) {
    return null;
  }
  const venuePart = separator >= 0 ? rest.slice(separator + 2) : rest.slice(body.length);
  const venue = venuePart
    .split(/[.．]/)[0]
    ?.replace(/^[\s:：,，]+/, "")
    .trim();
  return {
    ...(venue !== undefined && venue !== "" && countWords(venue) >= 2 ? { venue: venue.slice(0, 200) } : {}),
    year: Number.parseInt((match[2] ?? "").trim(), 10),
    authors,
    title,
  };
}

function normalizeDoi(raw: string): string {
  return raw
    .replace(/^doi:/i, "")
    .replace(/^https?:\/\/doi\.org\//i, "")
    .replace(/[.,;)\]］」，；:：]+$/u, "")
    .trim()
    .toLowerCase();
}

function splitAuthors(segment: string): string[] | undefined {
  const names = segment
    .split(/,| and |&/i)
    .map((name) => name.trim())
    .filter((name) => name !== "" && countWords(name) <= 5 && !/\d/.test(name));
  return names.length >= 1 && names.length <= 15 ? names : undefined;
}

function countWords(text: string): number {
  return text.split(/\s+/).filter((part) => part !== "").length;
}

// ---- numeric 列表展开 ----

/** "2,3,5-7" → [2,3,5,6,7]；越界/异常返回空（不猜） */
export function expandNumericList(inner: string): number[] {
  const out: number[] = [];
  for (const partRaw of inner.split(",")) {
    const part = partRaw.trim();
    const rangeMatch = /^(\d{1,3})\s*[–-]\s*(\d{1,3})$/.exec(part);
    if (rangeMatch !== null) {
      const start = Number.parseInt(rangeMatch[1] ?? "0", 10);
      const end = Number.parseInt(rangeMatch[2] ?? "0", 10);
      if (end <= start || end - start > RANGE_EXPAND_LIMIT || start === 0) {
        return [];
      }
      for (let n = start; n <= end; n += 1) {
        out.push(n);
      }
      continue;
    }
    const single = Number.parseInt(part, 10);
    if (!Number.isInteger(single) || single <= 0) {
      return [];
    }
    out.push(single);
  }
  return out.length > 0 ? out : [];
}

// ---- author-year 关联（best-effort；歧义/未命中 → unresolved） ----

function resolveAuthorYear(
  label: string,
  references: ReferenceEntry[],
): CitationCallout["references"] {
  const match = /^([A-Za-z'’-]+)(?:\s+(?:et\s+al\.?|and\s+\S+))?,\s*((?:19|20)\d{2})/.exec(label);
  if (match === null) {
    return [{ label, status: "unresolved" }];
  }
  const surname = (match[1] ?? "").toLowerCase();
  const year = Number.parseInt(match[2] ?? "0", 10);
  const candidates = references.filter((reference) => {
    if (reference.year !== year) {
      return false;
    }
    const first = reference.authors?.[0]?.toLowerCase() ?? "";
    return first.startsWith(surname) || surname.startsWith(first.split(/\s+/).pop() ?? "");
  });
  if (candidates.length === 1) {
    return [{ label, referenceId: candidates[0]!.referenceId, status: "resolved" }];
  }
  return [{ label, status: "unresolved" }];
}

// ---- 句子定位 ----

/** 句子窗口上限：原句更长时以标记为中心截取，并如实标记 sentenceTruncated */
const SENTENCE_MAX_CHARS = 600;

/** 一律是句子边界的句末标点（全角句号 / 叹号 / 问号 / 分号 / 句点 + 半角分号） */
const STRONG_TERMINATORS = new Set(["。", "！", "？", "；", "．", "｡", ";"]);

/** 句末标点之后同属句子收尾的闭合符号 */
const CLOSERS = new Set(["”", "’", "\"", "'", "」", "』", "）", ")", "]", "】", "》", "〉"]);

/** 句点前出现时句点不算句子边界的缩写（小写） */
const ABBREVIATIONS = new Set([
  "et", "al", "etc", "vs", "cf", "fig", "figs", "eq", "eqs", "ref", "refs", "sec", "secs", "tab",
  "no", "vol", "pp", "approx", "resp", "viz", "ca", "jr", "sr", "st", "dr", "mr", "mrs", "prof",
  "eds", "ed", "ex", "i.e", "e.g", "capt", "col", "cols", "dept", "est", "inc", "ltd",
]);

/** 会向外延伸到相邻单元的正文角色；其余角色（标题 / 题注 / 表格 / 公式 / 条目 …）自成一体 */
const PROSE_ROLES = new Set<PaperTextRole | undefined>(["body", "abstract", undefined]);

const PARAGRAPH_BREAK = /\n[^\S\n]*\n/u;

export interface CalloutSentenceLocation {
  /** 所在句子（折叠空白）；原句超长时是以标记为中心截取的窗口 */
  sentence: string;
  /** chunk.text 内标记的字符区间 [markerStart, markerEnd) */
  markerStart: number;
  markerEnd: number;
  /** chunk.text 内生成 sentence 的原文窗口 [sentenceStart, sentenceEnd)，与标记同一坐标系 */
  sentenceStart: number;
  sentenceEnd: number;
  /** 标记在 sentence 里的下标；窗口里找不到标记时缺省 */
  markerOffset?: number;
  sentenceTruncated: boolean;
  /** 句子窗口之外的前文 / 后文 */
  before: string;
  after: string;
}

/** 两个相邻单元之间是否是段落分界（空行）。跨页 / 跨栏拆开的同一段落拼接处没有空行 */
function paragraphBreak(text: string, previousEnd: number, nextStart: number): boolean {
  return PARAGRAPH_BREAK.test(text.slice(previousEnd, nextStart + 2));
}

/** 句子所在的原文范围：标记所在单元；正文单元延伸到同一段落的相邻正文单元 */
function sentenceBounds(chunk: PaperChunk, offset: number): { start: number; end: number } {
  const units = chunk.units;
  const whole = { start: 0, end: chunk.text.length };
  if (units === undefined || units.length === 0) {
    return whole;
  }
  const text = chunk.text;
  const at = units.findIndex((unit) => offset >= unit.start && offset < unit.end);
  if (at < 0) {
    return whole;
  }
  if (!PROSE_ROLES.has(units[at]!.role)) {
    return { start: units[at]!.start, end: units[at]!.end };
  }
  const sameParagraph = (previous: PaperChunkUnit, next: PaperChunkUnit): boolean =>
    PROSE_ROLES.has(next.role) && !paragraphBreak(text, previous.end, next.start);
  let first = at;
  while (first > 0 && sameParagraph(units[first - 1]!, units[first]!)) {
    first -= 1;
  }
  let last = at;
  while (last + 1 < units.length && sameParagraph(units[last]!, units[last + 1]!)) {
    last += 1;
  }
  return { start: units[first]!.start, end: units[last]!.end };
}

/**
 * 原文 index 处的字符是否结束一个句子。全角句末标点与半角 ; ? 一律算；半角句点要排除
 * 小数、版本号、缩写（et al. / Fig. 2 / e.g.）与人名首字母（J.）。
 */
function isSentenceTerminator(text: string, index: number): boolean {
  const char = text[index] ?? "";
  if (STRONG_TERMINATORS.has(char)) {
    return true;
  }
  if (char === "?") {
    return true;
  }
  if (char === "!") {
    return text[index + 1] !== "=";
  }
  if (char !== ".") {
    return false;
  }
  const previous = text[index - 1] ?? "";
  const next = text[index + 1] ?? "";
  if (/\d/u.test(previous) && /\d/u.test(next)) {
    return false;
  }
  if (/[A-Za-z0-9]/u.test(next)) {
    return false;
  }
  const leading = text.slice(Math.max(0, index - 8), index);
  const word = /[A-Za-z]+$/u.exec(leading)?.[0] ?? "";
  if (word === "") {
    return true;
  }
  if (ABBREVIATIONS.has(word.toLowerCase())) {
    return false;
  }
  if (/^[A-Za-z]$/u.test(word)) {
    // 单个字母：缩写链（U.S. / i.e.）或人名首字母（Smith J.）
    const before = leading.slice(0, -1);
    if (before.endsWith(".") || /^\s*$/u.test(before)) {
      return false;
    }
  }
  // Fig. 2 / No. 5 / pp. 12-14：短标签后接数字
  return !(/^\s*\d/u.test(next) && word.length <= 4);
}

/** 句末标点之后：闭合符号与紧随的句末标点仍属于前一句的收尾 */
function afterSentenceEnd(text: string, from: number, limit: number): number {
  let at = from;
  while (at < limit && (CLOSERS.has(text[at] ?? "") || STRONG_TERMINATORS.has(text[at] ?? ""))) {
    at += 1;
  }
  return at;
}

/**
 * 引用标记所在句子的确定性定位。句子 = 标记所在段落内、前后最近句末标点（或段落分界）
 * 之间的文本；旧版只认 ASCII 的 . ! ?，中文段落整段被当成一句并从头截断。
 */
export function locateCalloutSentence(
  chunk: PaperChunk,
  markerStart: number,
  markerLength: number,
): CalloutSentenceLocation {
  const text = chunk.text;
  const markerEnd = markerStart + markerLength;
  const bounds = sentenceBounds(chunk, markerStart);
  const breaks: Array<{ start: number; end: number }> = [];
  for (const match of text.slice(bounds.start, bounds.end).matchAll(/\n[^\S\n]*\n/gu)) {
    breaks.push({ start: bounds.start + (match.index ?? 0), end: bounds.start + (match.index ?? 0) + match[0].length });
  }

  let sentenceStart = bounds.start;
  for (let index = markerStart - 1; index >= bounds.start; index -= 1) {
    const paragraphEnd = breaks.find((range) => index >= range.start && index < range.end);
    if (paragraphEnd !== undefined) {
      sentenceStart = paragraphEnd.end;
      break;
    }
    if (isSentenceTerminator(text, index)) {
      sentenceStart = afterSentenceEnd(text, index + 1, markerStart);
      break;
    }
  }

  let sentenceEnd = bounds.end;
  for (let index = markerEnd; index < bounds.end; index += 1) {
    const paragraphEnd = breaks.find((range) => index >= range.start && index < range.end);
    if (paragraphEnd !== undefined) {
      sentenceEnd = paragraphEnd.start;
      break;
    }
    if (isSentenceTerminator(text, index)) {
      sentenceEnd = afterSentenceEnd(text, index + 1, bounds.end);
      break;
    }
  }

  let windowStart = sentenceStart;
  let windowEnd = sentenceEnd;
  let sentenceTruncated = false;
  if (sentenceEnd - sentenceStart > SENTENCE_MAX_CHARS) {
    sentenceTruncated = true;
    const lead = Math.min(markerStart - sentenceStart, Math.floor((sentenceEnd - sentenceStart - SENTENCE_MAX_CHARS) / 2));
    windowStart = sentenceStart + lead;
    windowEnd = windowStart + SENTENCE_MAX_CHARS;
    if (windowEnd < markerEnd) {
      windowEnd = Math.min(sentenceEnd, markerEnd);
      windowStart = Math.max(sentenceStart, windowEnd - SENTENCE_MAX_CHARS);
    }
  }
  const collapse = (value: string): string => value.replace(/\s+/gu, " ").trim();
  const window = collapseTrackingMarker(text.slice(windowStart, windowEnd), markerStart - windowStart, markerEnd - windowStart);
  return {
    sentence: window.text,
    markerStart,
    markerEnd,
    /** 标记在折叠空白后的句子里的下标（绑定按位置校验用）；窗口里找不到标记时不给 */
    ...(window.markerOffset >= 0 ? { markerOffset: window.markerOffset } : {}),
    sentenceStart: windowStart,
    sentenceEnd: windowEnd,
    sentenceTruncated,
    before: collapse(text.slice(Math.max(bounds.start, windowStart - CONTEXT_CHARS), windowStart)),
    after: collapse(text.slice(windowEnd, Math.min(bounds.end, windowEnd + CONTEXT_CHARS))),
  };
}

/** 折叠空白（与 replace(/\s+/g, " ").trim() 等价），并给出标记在折叠后文本里的下标 */
function collapseTrackingMarker(
  raw: string,
  markerStart: number,
  markerEnd: number,
): { text: string; markerOffset: number } {
  let text = "";
  let markerOffset = -1;
  let index = 0;
  while (index < raw.length) {
    if (/\s/u.test(raw[index]!)) {
      let end = index;
      while (end < raw.length && /\s/u.test(raw[end]!)) {
        end += 1;
      }
      if (text.length > 0 && end < raw.length) {
        text += " ";
      }
      index = end;
      continue;
    }
    if (index === markerStart) {
      markerOffset = text.length;
    }
    text += raw[index]!;
    index += 1;
  }
  return { text, markerOffset: markerOffset >= 0 && markerEnd <= raw.length ? markerOffset : -1 };
}
