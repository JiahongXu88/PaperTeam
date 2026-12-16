/**
 * M18 后续专项（真实 Quick Review 暴露的解析缺陷）：PDF 版面 → 逻辑章节 的确定性回归。
 *
 * 夹具是四份原创虚构的合成 PDF（backend/test/fixtures/pdf/synthetic/，LaTeX 源可重建），
 * 版式对齐真实缺陷但不含任何未发表论文的内容：
 *   - 中文单栏 + 多行题名 + 中英文摘要 + 三段式页眉（节号 / 节名 / 页码）
 *   - 英文双栏、无页眉、页脚页码（反向验证：正文零误删、双栏不串接）
 *   - 无页眉无页码、每节另起一页（反向验证：页顶真实标题 / 表内数字不误删）
 *   - 中文单栏、段落跨页时被次页页顶的浮动表格隔断（含同一栏内行内表格的反向对照）
 *
 * 这些测试全部是确定性的（Python 只做提取，判断都在 TS），不调用任何模型。
 */

import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { PyMuPdfParser } from "../../src/paper/PdfParser.js";
import { ReferenceExtractor } from "../../src/paper/ReferenceExtractor.js";
import { assemblePaper, type AssembledPaper } from "../../src/paper/sectionChunking.js";
import type { PaperChunk } from "../../src/paper/types.js";
import { readGeometry } from "../../src/paper/layoutAnalysis.js";
import { collectLines, documentMetrics } from "../../src/paper/layoutRows.js";
import { detectRunningElements } from "../../src/paper/layoutRunningElements.js";

const SYNTHETIC_DIR = join(import.meta.dirname, "..", "fixtures", "pdf", "synthetic");

/** 去掉全部空白后的比较形式（行间 / 片段间的空格由排版决定，不属于内容） */
function compact(text: string): string {
  return text.replace(/\s+/g, "");
}

function normalizeSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sectionText(paper: AssembledPaper, title: string): string {
  const section = paper.sections.find((entry) => entry.title === title);
  if (section === undefined) {
    return "";
  }
  return paper.chunks
    .filter((chunk) => chunk.sectionId === section.sectionId)
    .map((chunk) => chunk.text)
    .join("\n");
}

function someChunkContains(paper: AssembledPaper, needle: string): boolean {
  return paper.chunks.some((chunk) => compact(chunk.text).includes(compact(needle)));
}

/** 非空白字符数。上下标记法 _{…} / ^{…} 只数内容：_{ ^{ } 是我们加的记法，不是原文 */
function nonSpaceLength(text: string): number {
  return text
    .replace(/\^\{[^{}]*\}|_\{[^{}]*\}/g, (markup) => markup.slice(2, -1))
    .replace(/\s+/g, "").length;
}

/** 标题作为独立的一行（可带章节编号）出现的次数——正文里提到这个词（「作结论」）不算 */
function headingLineCount(text: string, title: string): number {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (text.match(new RegExp(`^(?:\\d{1,2}(?:\\.\\d{1,2})*\\s*)?${escaped}\\s*$`, "gm")) ?? []).length;
}

function bodyChars(paper: AssembledPaper): number {
  return paper.chunks.reduce((sum, chunk) => sum + nonSpaceLength(chunk.text), 0);
}

function removedChars(paper: AssembledPaper): number {
  return (paper.layout?.removed ?? []).reduce((sum, entry) => sum + nonSpaceLength(entry.text), 0);
}

type Assembled = AssembledPaper;

let zh: Assembled | undefined;
let en: Assembled | undefined;
let noHeader: Assembled | undefined;
let floatBreak: Assembled | undefined;
let zhRawChars = 0;
let enRawChars = 0;
let noHeaderRawChars = 0;
let floatBreakRawChars = 0;

beforeAll(async () => {
  const parser = new PyMuPdfParser();
  const parse = async (name: string): Promise<{ paper: Assembled; rawChars: number }> => {
    const extraction = await parser.parseFile(join(SYNTHETIC_DIR, name));
    const rawChars = extraction.blocks.reduce((sum, block) => sum + nonSpaceLength(block.text), 0);
    return { paper: assemblePaper(extraction), rawChars };
  };
  const [zhResult, enResult, noHeaderResult, floatBreakResult] = await Promise.all([
    parse("synthetic_zh_bilingual.pdf"),
    parse("synthetic_en_twocolumn.pdf"),
    parse("synthetic_zh_noheader.pdf"),
    parse("synthetic_zh_floatbreak.pdf"),
  ]);
  zh = zhResult.paper;
  zhRawChars = zhResult.rawChars;
  en = enResult.paper;
  enRawChars = enResult.rawChars;
  noHeader = noHeaderResult.paper;
  noHeaderRawChars = noHeaderResult.rawChars;
  floatBreak = floatBreakResult.paper;
  floatBreakRawChars = floatBreakResult.rawChars;
}, 120_000);

describe("A：页眉页脚识别（版面证据，不是正则删数字）", () => {
  it("中文单栏：每一页的三段式页眉都被移出正文，且留有可审计台账", () => {
    const paper = zh!;
    expect(paper.layout).toBeDefined();
    const headers = (paper.layout?.removed ?? []).filter((entry) => entry.kind === "header");
    expect([...new Set(headers.map((entry) => entry.page))].sort()).toEqual([1, 2, 3, 4, 5]);
    // 页码行按「页序 + 常数偏移」成簇识别；同行的节号 / 节名是它的伴随行
    const pageNumbers = headers.filter((entry) => entry.evidence === "page-number-sequence");
    expect(pageNumbers.map((entry) => entry.text).sort()).toEqual(["1", "2", "3", "4", "5"]);
    // 台账保留原始坐标（ provenance）
    for (const entry of headers) {
      expect(entry.bbox).toHaveLength(4);
      expect(entry.bbox[1]).toBeLessThan(60); // 页顶页眉带
      expect(entry.text).not.toBe("");
    }
    // 守恒：正文 + 台账 = 原始提取（按非空白字符计，允许连字符 / 软连字符归一带来的极小差异）
    expect(bodyChars(paper) + removedChars(paper)).toBeGreaterThanOrEqual(zhRawChars - 4);
    expect(bodyChars(paper) + removedChars(paper)).toBeLessThanOrEqual(zhRawChars + 40);
    expect(removedChars(paper)).toBeGreaterThan(0);
  });

  it("中文单栏：正文里不再出现页眉（真实标题只出现一次、页码不混入）", () => {
    const paper = zh!;
    const text = paper.chunks.map((chunk) => chunk.text).join("\n");
    for (const title of ["引言", "取件时长的分阶段估计", "实验设置与结果分析", "讨论与局限", "结论", "参考文献"]) {
      expect(headingLineCount(text, title), `标题「${title}」只应出现一次`).toBe(1);
    }
    expect(text).not.toMatch(/(^|\n)\d{1,2}\n(?:引言|结论|参考文献)\n\d{1,2}(\n|$)/);
    // 页文本同样干净
    expect(paper.pages[3]!.text).not.toMatch(/^\s*4\n讨论与局限\n4/m);
  });

  it("英文双栏（无页眉）：只移除页脚页码，正文零删除", () => {
    const paper = en!;
    const removed = paper.layout?.removed ?? [];
    expect(removed).toHaveLength(2);
    expect(removed.every((entry) => entry.kind === "footer" && entry.evidence === "page-number-sequence")).toBe(true);
    expect(removed.map((entry) => entry.page).sort()).toEqual([1, 2]);
    // 守恒：正文 + 台账 = 原始提取（按非空白字符计，允许连字符 / 软连字符归一带来的极小差异）
    expect(bodyChars(paper) + removedChars(paper)).toBeGreaterThanOrEqual(enRawChars - 4);
    expect(bodyChars(paper) + removedChars(paper)).toBeLessThanOrEqual(enRawChars + 40);
  });

  it("无页眉无页码：什么都不删——页顶真实标题、表内与页码同值的数字都保留", () => {
    const paper = noHeader!;
    expect(paper.layout?.removed ?? []).toHaveLength(0);
    expect(bodyChars(paper)).toBeGreaterThanOrEqual(noHeaderRawChars - 4);
    const text = paper.chunks.map((chunk) => chunk.text).join("\n");
    expect(text.split("方法").length - 1).toBe(1);
    expect(text.split("结论").length - 1).toBe(1);
    // 第 3 页底部表格：单元格 3 / 4 / 2 / 1 与页码同值，不得被当作页码
    expect(compact(text)).toContain("先到先服务|3|11.2|4");
    expect(compact(text)).toContain("按体积分柜|2|8.4|1");
  });

  it("没有书签的文档同样保护页顶真实标题：标题里的编号与页码同值、同位置，不算页码序列", async () => {
    // 同一份无页眉夹具，但不调用锚点标记（模拟没有 PDF outline 的文档）：
    // 第 2~4 页页顶是居中的「2 方法」「3 实验」「4 结论」，编号恰等于页码且逐页同位置
    const extraction = await new PyMuPdfParser().parseFile(join(SYNTHETIC_DIR, "synthetic_zh_noheader.pdf"));
    const geometry = readGeometry(extraction);
    expect(geometry).toBeDefined();
    const lines = collectLines(extraction, geometry!);
    const metrics = documentMetrics(lines);
    expect(detectRunningElements(lines, geometry!, metrics)).toHaveLength(0);
  });
});

describe("A：跨页逻辑章节（TOC 锚点 + 标题行，不再按页首整体切换）", () => {
  it("页中节标题：标题之前的正文留在上一节，之后的归新节", () => {
    const paper = zh!;
    // 第 4 页：「讨论与局限」的跨页续段在前，「结论」标题在页中
    const discussion = sectionText(paper, "讨论与局限");
    const conclusion = sectionText(paper, "结论");
    expect(discussion).toContain("本文的估计依赖日志中的包裹体积类别");
    expect(discussion).toContain("的日志只覆盖一个学期");
    expect(discussion).toContain("解释降幅时需要同时给出置信区间，而不是只报告点估计。");
    expect(conclusion).not.toContain("的日志只覆盖一个学期");
    expect(conclusion).toContain("本文把一次取件拆分为寻件、扫描和离柜三个阶段");
    // 第 3 页：页首的图注与正文仍在小节 2.2 里，「实验设置与结果分析」从标题行开始。
    // TOC 章节是扁平的（一级章节下有小节时正文归小节），所以对着小节断言
    const queueLength = sectionText(paper, "队长估计");
    const protocol = sectionText(paper, "数据与评价协议");
    expect(queueLength).toContain("图1 展示了两种策略下队长随时间的变化");
    expect(queueLength).toContain("本文不对晚间时段的收益作结论。");
    expect(protocol).not.toContain("本文不对晚间时段的收益作结论。");
    expect(protocol).toContain("实验使用某校区十二周的自助柜日志");
  });

  it("跨页段落连续成段，句子不被分页割裂", () => {
    const paper = zh!;
    // 第 3 页末 → 第 4 页首（同一节内）
    expect(someChunkContains(paper, "此外，十二周的日志只覆盖一个学期，假期前后的取件模式可能与学期内明显不同。")).toBe(true);
    // 第 1 页末 → 第 2 页首
    expect(
      someChunkContains(paper, "体积较大的包裹需要更长的时间搬离柜格，而小件信封类包裹的扫码时间几乎可以忽略。"),
    ).toBe(true);
  });

  it("章节页范围与 charCount 如实反映归属", () => {
    const paper = zh!;
    const discussion = paper.sections.find((section) => section.title === "讨论与局限")!;
    expect(discussion.pageStart).toBe(3);
    expect(discussion.pageEnd).toBe(4);
    const conclusion = paper.sections.find((section) => section.title === "结论")!;
    expect(conclusion.charCount).toBeGreaterThan(200);
    const total = paper.sections.reduce((sum, section) => sum + section.charCount, 0);
    expect(total).toBe(paper.chunks.reduce((sum, chunk) => sum + chunk.charCount, 0));
  });

  it("英文双栏：节标题在栏中——标题之前的正文留在上一节，栏内段落与跨栏续段不丢", () => {
    const paper = en!;
    // 「5 Conclusion」在右栏栏中：标题之前的正文留在上一节（正文归小节 3.1 / 4）
    const setup = sectionText(paper, "Data and Protocol");
    expect(setup).toContain("The experiments use twelve weeks of self-service locker logs");
    expect(normalizeSpaces(setup)).toContain("48,210 pickup records in total. Each record carries a pickup timestamp");
    const discussion = sectionText(paper, "Discussion and Limitations");
    expect(normalizeSpaces(discussion)).toContain(
      "but a shorter queue may attract some students to shift their pickup time, so the real benefit may be smaller",
    );
    const conclusion = sectionText(paper, "Conclusion");
    expect(conclusion).not.toContain("A second limitation is the assumption behind the replay.");
    expect(normalizeSpaces(conclusion)).toContain("We decomposed one pickup into searching, scanning and leaving stages");
  });
});

describe("A：行内上下标拆分的行要复原；表格 / 公式 / 图注不并入正文", () => {
  it("中文单栏：数学片段拼回原句", () => {
    const paper = zh!;
    // 行内上下标统一渲染成 _{…} / ^{…}（与下一行的 t^{s}_{k} 同一写法）
    expect(someChunkContains(paper, "三个阶段的时长分别为t^{s}_{k}、t^{c}_{k}和t^{l}_{k}。服务时间写成三段之和：")).toBe(true);
    expect(someChunkContains(paper, "记第k次取件的服务时间为T_{k}，三个阶段的时长分别为")).toBe(true);
  });

  it("中文单栏：公式独立成单元（带编号），前后正文不与它拼接", () => {
    const paper = zh!;
    const chunk = paper.chunks.find((entry) => entry.text.includes("T_{k} = t^{s}_{k}"));
    expect(chunk).toBeDefined();
    expect(chunk!.text).toMatch(/三段之和：\n\nT_\{k\} = t\^\{s\}_\{k\} \+ t\^\{c\}_\{k\} \+ t\^\{l\}_\{k\}\. \(1\)\n\n其中寻件阶段/);
  });

  it("中文单栏：表格按「单元格 | 单元格」成行，图注跨行连续", () => {
    const paper = zh!;
    const text = paper.chunks.map((chunk) => chunk.text).join("\n");
    // 表题两行拼合、表头与数据行按「单元格 | 单元格」成行、表题与表格之间只隔一个换行。
    // 中文与数字 / 百分号之间的空格由排版胶水决定（有无不算内容），这里不敏感。
    expect(text).toMatch(
      /表1: 两种柜口分配策略在某校区十二周日志上的高峰时段表现。等待时间以分钟计，括号内为跨周的95%\s*置信区间。\n策略 \| 平均等待（分钟） \| 队长\s*P95 \| 超时次数\n先到先服务 \| 4\.85 \| 11\.2 \| 63\n按体积分柜 \| 3\.62 \| 8\.4 \| 31\n\n表1 给出两种策略的对比。/,
    );
    expect(someChunkContains(paper, "横轴为距下课的分钟数，纵轴为排队人数。")).toBe(true);
  });

  it("英文双栏：行末连字符按文档词表决定，不臆断", () => {
    const paper = en!;
    const text = normalizeSpaces(paper.chunks.map((chunk) => chunk.text).join("\n"));
    // 文档里别处出现过 first-come-first-served → 断行处的连字符保留
    expect(text).toContain("we compared first-come-first-served allocation");
    expect(text).not.toMatch(/first-come-first-\s+served/);
  });
});

describe("B：多行题名、中英文摘要、逐条位置与覆盖台账", () => {
  it("中文单栏：多行中文题名拼成一句，英文题名单独给出，不混入作者", () => {
    const paper = zh!;
    expect(paper.title).toBe("面向校园快递柜取件高峰期的排队时长估计与柜口调度方法");
    expect(paper.englishTitle).toBe("Queueing Delay Estimation and Locker-Port Scheduling for Campus Parcel Lockers during Peak Hours");
    expect(paper.abstract).toMatch(/^课间与午休时段/);
    expect(paper.abstract).toContain("晚间时段的收益仍需进一步验证。");
    expect(paper.abstract).not.toContain("During class breaks");
  });

  it("中文单栏：中英文摘要各自成节（front-matter），不再混进「引言」", () => {
    const paper = zh!;
    const frontMatter = paper.sections.filter((section) => section.source === "front-matter");
    expect(frontMatter.map((section) => section.title)).toEqual(["摘要", "Abstract"]);
    expect(paper.abstractSectionId).toBe(frontMatter[0]!.sectionId);
    const zhAbstract = sectionText(paper, "摘要");
    expect(zhAbstract).toContain("面向校园快递柜取件高峰期的排队时长估计与柜口调度方法");
    expect(zhAbstract).toContain("课间与午休时段");
    // 标签与正文在同一段里（「摘要　课间…」「关键词　快递柜；…」，中间是源文档里的真实空格）
    expect(compact(zhAbstract)).toContain("摘要课间与午休时段");
    expect(compact(zhAbstract)).toContain("关键词快递柜；排队估计；柜口调度；服务时间；校园物流");
    expect(zhAbstract).not.toContain("During class breaks");
    const enAbstract = sectionText(paper, "Abstract");
    expect(enAbstract).toContain("Queueing Delay Estimation and Locker-Port Scheduling");
    expect(enAbstract).toContain("During class breaks");
    expect(enAbstract).toContain("campus logistics");
    expect(enAbstract).not.toContain("课间与午休时段");
    expect(sectionText(paper, "引言")).not.toContain("课间与午休时段");
    expect(sectionText(paper, "引言")).toContain("校园快递柜在课间和午休时段承担了全天大部分的取件量");
  });

  it("英文双栏：题名两行拼合，作者行不并入题名；摘要独立成节", () => {
    const paper = en!;
    expect(paper.title).toBe("Queueing Delay Estimation and Locker-Port Scheduling for Campus Parcel Lockers during Peak Hours");
    expect(paper.abstract).toMatch(/^During class breaks/);
    expect(paper.abstract).not.toContain("Fiction");
    const frontMatter = paper.sections.filter((section) => section.source === "front-matter");
    expect(frontMatter.map((section) => section.title)).toEqual(["Abstract"]);
    expect(sectionText(paper, "Abstract")).not.toContain("Campus parcel lockers absorb most of the daily");
    expect(sectionText(paper, "Introduction")).not.toContain("During class breaks");
  });

  it("参考文献逐条位置：跨页的条目给出自己所在页，而不是章节首页", () => {
    const references = new ReferenceExtractor().extract({
      referencesSectionId: zh!.referencesSectionId,
      chunks: zh!.chunks,
    }).references;
    expect(references.map((reference) => reference.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(references.slice(0, 6).map((reference) => reference.page)).toEqual([4, 4, 4, 4, 4, 4]);
    expect(references[6]!.page).toBe(5);
  });

  it("每个 chunk 都带 units 位置台账（页 + 字符区间，首尾相接覆盖全文）", () => {
    for (const paper of [zh!, en!, noHeader!, floatBreak!]) {
      for (const chunk of paper.chunks as PaperChunk[]) {
        const units = chunk.units ?? [];
        expect(units.length, `${chunk.chunkId} 应有 units`).toBeGreaterThan(0);
        let cursor = 0;
        for (const unit of units) {
          expect(unit.start).toBe(cursor);
          expect(unit.end).toBeGreaterThan(unit.start);
          expect(unit.page).toBeGreaterThanOrEqual(chunk.pageStart);
          expect(unit.page).toBeLessThanOrEqual(chunk.pageEnd);
          cursor = unit.end;
        }
        expect(cursor).toBe(chunk.text.length);
      }
    }
  });
});

describe("A：跨页段落被次页页顶的浮动表格隔断", () => {
  // 夹具版面：第 1 页页底断在「…第十六项，」，续段「结果按工作日…」排在第 2 页页顶的表格之下。
  // 修复前的顺序是「段落前半截 → 表格 → 段落后半截」，一句话被表格文字截断。
  const PARAGRAPH_START = "回放设置逐项如下。";
  const PARAGRAPH_END = "以上为全部回放设置。";
  const FLOAT_CAPTION = "表1:回放所用的柜口配置。";
  const INLINE_CAPTION = "表2:回放终止条件的判定项与阈值。";
  const ITEM_ORDINALS = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十"];

  /** 从 start 到 end（含）之间的文字；缺任一端点返回 undefined */
  function between(text: string, start: string, end: string): string | undefined {
    const from = text.indexOf(start);
    if (from < 0) {
      return undefined;
    }
    const to = text.indexOf(end, from);
    return to < 0 ? undefined : text.slice(from, to + end.length);
  }

  /** 「回放设置」一节的 chunk：整节在一个 chunk 里，含被隔断的段落、浮动表和行内对照表 */
  function settingsChunk(): PaperChunk {
    const section = floatBreak!.sections.find((entry) => entry.title === "回放设置");
    const chunks = floatBreak!.chunks.filter((chunk) => chunk.sectionId === section?.sectionId);
    expect(chunks, "「回放设置」一节应组装成一个 chunk").toHaveLength(1);
    return chunks[0]!;
  }

  it("段落接回一段：跨页的句子连续、二十项齐全，表格文字不夹在段落中间", () => {
    const text = compact(settingsChunk().text);
    const body = between(text, PARAGRAPH_START, PARAGRAPH_END);
    expect(body, "设置段落应完整出现在一个 chunk 里").toBeDefined();
    expect(body, "段落内部不应夹着浮动表格的文字").not.toContain(FLOAT_CAPTION);
    // 跨页的那一句：第 1 页末行以「第十六项，」结尾，第 2 页表下首行以「结果按工作日」开始
    expect(body).toContain("种子取周序号与回放序号之和。第十六项，结果按工作日与周末分别汇总");
    let cursor = 0;
    for (const ordinal of ITEM_ORDINALS) {
      const at = body!.indexOf(`第${ordinal}项`, cursor);
      expect(at, `第${ordinal}项应按顺序出现`).toBeGreaterThan(cursor);
      cursor = at + 1;
    }
    // 浮动表格（表题 + 表体）保留在段落之后：不丢，也不插进段落
    const captionAt = text.indexOf(FLOAT_CAPTION);
    expect(captionAt).toBeGreaterThan(text.indexOf(PARAGRAPH_END));
    for (const row of ["柜组|标准口|宽口|日均取件（件）", "东门柜组|6|2|1,204", "食堂柜组|2|0|418"]) {
      expect(text.indexOf(row), row).toBeGreaterThan(captionAt);
    }
  });

  it("页级定位仍然如实：段落两截在台账里各自指向第 1 页 / 第 2 页，整段属于同一节", () => {
    const chunk = settingsChunk();
    expect(chunk.pageStart).toBe(1);
    expect(chunk.pageEnd).toBe(2);
    const units = chunk.units ?? [];
    const firstHalf = units.find((unit) => chunk.text.slice(unit.start, unit.end).includes(PARAGRAPH_START));
    const secondHalf = units.find((unit) => chunk.text.slice(unit.start, unit.end).includes(PARAGRAPH_END));
    expect(firstHalf).toBeDefined();
    expect(secondHalf).toBeDefined();
    expect(firstHalf!.page).toBe(1);
    expect(secondHalf!.page).toBe(2);
    expect(firstHalf!.role).toBe("body");
    expect(secondHalf!.role).toBe("body");
    // 两截在台账里相邻：接回的是同一段，中间没有被别的单元替换
    expect(units.indexOf(secondHalf!)).toBe(units.indexOf(firstHalf!) + 1);
    expect(compact(chunk.text.slice(firstHalf!.start, firstHalf!.end))).toMatch(/第十六项，$/);
    expect(compact(chunk.text.slice(secondHalf!.start, secondHalf!.end))).toMatch(/^结果按工作日与/);
    const section = floatBreak!.sections.find((entry) => entry.sectionId === chunk.sectionId);
    expect(section?.pageStart).toBe(1);
    expect(section?.pageEnd).toBe(2);
  });

  it("反向对照：同一栏内夹在两个完整段落之间的行内表格原地不动，前后两段不合并", () => {
    const chunk = settingsChunk();
    const text = compact(chunk.text);
    const paragraphBeforeEnd = text.indexOf("避免把截断的记录计入分位数。");
    const inlineCaptionAt = text.indexOf(INLINE_CAPTION);
    const paragraphAfterStart = text.indexOf("终止条件只在每组设置回放开始前检查一次");
    expect(paragraphBeforeEnd).toBeGreaterThan(text.indexOf(PARAGRAPH_END));
    expect(inlineCaptionAt).toBeGreaterThan(paragraphBeforeEnd);
    expect(text.indexOf("单人等待|30分钟|中止并丢弃")).toBeGreaterThan(inlineCaptionAt);
    expect(paragraphAfterStart).toBeGreaterThan(inlineCaptionAt);
    // 这一节的阅读顺序：节标题 → 接回的设置段落（两页两截）→ 浮动表 → 完整段落 → 行内表 → 完整段落
    expect((chunk.units ?? []).map((unit) => unit.role ?? "?")).toEqual(["heading", "body", "body", "table", "body", "table", "body"]);
  });

  it("守恒与页眉页脚台账：只移除两页的页脚页码，正文一字不丢", () => {
    const paper = floatBreak!;
    expect(paper.layout).toBeDefined();
    expect((paper.layout?.removed ?? []).map((entry) => [entry.page, entry.kind, entry.text])).toEqual([
      [1, "footer", "1"],
      [2, "footer", "2"],
    ]);
    expect(bodyChars(paper) + removedChars(paper)).toBeGreaterThanOrEqual(floatBreakRawChars - 4);
    expect(bodyChars(paper) + removedChars(paper)).toBeLessThanOrEqual(floatBreakRawChars + 40);
  });
});
