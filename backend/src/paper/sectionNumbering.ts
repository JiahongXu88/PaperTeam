/**
 * 印刷节号 ↔ 章节 id 的映射（分节审阅的导航与跨章节引用、全文级 pass 的导航索引共用）。
 *
 * 两套命名空间：文档内部的章节 id（SEC01…）按出现顺序编号；论文印刷的节号（「0 引言」
 * 「1.1 …」）由作者 / 模板决定，两者没有位置对应关系。此前正文里「第 N 节」的解析取语料里
 * 第一个「以 N 开头」的 heading 单元：伪代码行「4: end if」、坐标刻度「0.2 0.4 …」一旦被
 * 版面分析误标成 heading，就会抢在真正的节标题前面，把「第 4 节」对应到无关章节。
 *
 * 这里只认章节自己的标题，节号来自两处：
 *   1) 章节标题自带节号（目录形态：「4 实验结果与分析」）；
 *   2) 语料里（上一节命中之后）第一个「去掉节号后与章节标题一致」的 heading 单元
 *      （「4.1 主实验」↔ 标题「主实验」）。标题在文本层带 LaTeX 式标记（R^{2}）时归一后比对。
 * 节号 → 章节 id 的索引里同一节号出现多次（附录重新编号等）即视为歧义；文档有印刷节号时
 * 不再按章节位置推断（节号从 0 起、有的节不编号时，位置推断必然错位）。
 *
 * 范围：只识别数字节号（整数与多级）。字母 / 罗马数字编号（附录 A、II.）不进索引——
 * 正文的「节」引用模式本身只匹配数字。
 */

import type { PaperChunk } from "./types.js";

export interface NumberedSection {
  sectionId: string;
  title: string;
  level: number;
}

export interface SectionNumberIndex {
  /** 印刷节号 → 带这个节号的章节 id（文档序；多于一个 = 节号重复，如附录另起编号） */
  readonly byNumber: ReadonlyMap<string, readonly string[]>;
  /** 章节 id → 印刷节号（只含能确定节号的章节） */
  readonly bySection: ReadonlyMap<string, string>;
}

export interface PrintedHeading {
  number: string;
  rest: string;
}

export type SectionNumberResolution =
  | { status: "unique"; sectionId: string }
  | { status: "ambiguous"; sectionIds: string[] }
  | { status: "not_numbered" };

/** 标题开头的数字节号 + 分隔符（空白，或其后不是数字的 . 、 : 等标点）+ 其余标题 */
const PRINTED_NUMBER_PATTERN = /^\s*(\d{1,2}(?:\.\d{1,2}){0,3})(?:\s+|[.．、:：，,](?!\d)\s*)(\S.*)$/u;

/** 「4 实验结果」→ { number: "4", rest: "实验结果" }；没有节号前缀 → undefined */
export function splitPrintedHeading(text: string): PrintedHeading | undefined {
  const match = PRINTED_NUMBER_PATTERN.exec(text);
  if (match === null) {
    return undefined;
  }
  return { number: match[1]!, rest: match[2]!.trim() };
}

/** 标题比对用的归一化：全半角统一、去掉 LaTeX 式标记与空白、小写 */
function normalizeHeadingText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[{}^_$\\]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function depthOf(number: string): number {
  return number.split(".").length;
}

/**
 * 建立印刷节号索引。chunks 按文档序给出；没有 chunks 时只能识别标题自带的节号。
 */
export function buildSectionNumberIndex(sections: readonly NumberedSection[], chunks: readonly PaperChunk[]): SectionNumberIndex {
  interface HeadingUnit {
    text: string;
  }
  const headingUnits: HeadingUnit[] = [];
  const firstChunkBySection = new Map<string, PaperChunk>();
  for (const chunk of chunks) {
    if (!firstChunkBySection.has(chunk.sectionId)) {
      firstChunkBySection.set(chunk.sectionId, chunk);
    }
    for (const unit of chunk.units ?? []) {
      if (unit.role === "heading") {
        headingUnits.push({ text: chunk.text.slice(unit.start, unit.end) });
      }
    }
  }

  const byNumber = new Map<string, string[]>();
  const bySection = new Map<string, string>();
  let cursor = 0;
  for (const section of sections) {
    const fromTitle = splitPrintedHeading(section.title);
    let number: string | undefined;
    if (fromTitle !== undefined && fromTitle.rest !== "") {
      number = fromTitle.number;
    } else {
      const target = normalizeHeadingText(section.title);
      if (target !== "") {
        // 2) 上一次命中之后，第一个去掉节号后与章节标题一致的 heading 单元
        for (let position = cursor; position < headingUnits.length; position += 1) {
          const split = splitPrintedHeading(headingUnits[position]!.text);
          if (split === undefined || split.rest === "" || normalizeHeadingText(split.rest) !== target) {
            continue;
          }
          number = split.number;
          cursor = position + 1;
          break;
        }
        if (number === undefined) {
          // 3) 标题行没有被识别成 heading 单元时，看该节第一个 chunk 的开头几行（同样要求与标题一致）
          const lines = (firstChunkBySection.get(section.sectionId)?.text ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "")
            .slice(0, 3);
          for (const line of lines) {
            const split = splitPrintedHeading(line);
            if (split !== undefined && split.rest !== "" && normalizeHeadingText(split.rest) === target) {
              number = split.number;
              break;
            }
          }
        }
      }
    }
    if (number === undefined) {
      continue;
    }
    bySection.set(section.sectionId, number);
    const holders = byNumber.get(number) ?? [];
    holders.push(section.sectionId);
    byNumber.set(number, holders);
  }
  return { byNumber, bySection };
}

/** 印刷节号 → 章节：唯一对应才给结论；对应多节是歧义；不在索引里 = 文档没有这个节号 */
export function resolveSectionNumber(index: SectionNumberIndex, number: string): SectionNumberResolution {
  const holders = index.byNumber.get(number.trim());
  if (holders === undefined || holders.length === 0) {
    return { status: "not_numbered" };
  }
  return holders.length === 1 ? { status: "unique", sectionId: holders[0]! } : { status: "ambiguous", sectionIds: [...holders] };
}

/**
 * 导航行 / 索引行的印刷节号（「节号 4」）。章节标题本身已经带节号（「4 实验结果」）时
 * 不重复给出；无法确定节号的章节 → undefined。
 */
export function printedNumberOf(section: { sectionId: string; title: string }, index: SectionNumberIndex): string | undefined {
  const number = index.bySection.get(section.sectionId);
  if (number === undefined) {
    return undefined;
  }
  const fromTitle = splitPrintedHeading(section.title);
  return fromTitle !== undefined && fromTitle.number === number ? undefined : number;
}

/** 索引里有多少层的节号（调试 / 台账用：0 = 文档没有可识别的印刷节号） */
export function sectionNumberDepth(index: SectionNumberIndex): number {
  let max = 0;
  for (const number of index.bySection.values()) {
    max = Math.max(max, depthOf(number));
  }
  return max;
}
