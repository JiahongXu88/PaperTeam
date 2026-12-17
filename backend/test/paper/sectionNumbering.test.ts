/**
 * 印刷节号 ↔ 章节 id 的映射（合成稿件；不调用模型）。
 *
 * 两套命名空间：文档内部的章节 id（SEC01…）按出现顺序编号；论文印刷的节号（「0 引言」
 * 「1.1 …」）由作者 / 模板决定，两者没有位置对应关系。真实全文审稿暴露的缺陷：
 * 正文里的「第 4 节」被对应到无关章节——此前取语料里第一个「以 4 开头」的 heading 单元，
 * 伪代码行「4: end if」被版面分析误标成 heading，抢在真正的节标题前面。
 *
 * 这里锁定：节号只来自章节自己的标题（标题自带节号，或去掉节号后与章节标题一致的
 * heading 单元）；文档有印刷节号时不再按章节位置推断；同一节号对应多节时如实记为歧义。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSectionNumberIndex, resolveSectionNumber, splitPrintedHeading } from "../../src/paper/sectionNumbering.js";
import { ReviewContextBuilder } from "../../src/paper/ReviewContextBuilder.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";
import type { PaperTextRole } from "../../src/paper/layoutTypes.js";
import type { PaperChunk, PaperDocument, PaperMap, PaperSection } from "../../src/paper/types.js";

type Part = { page: number; role?: PaperTextRole; text: string };

function chunkFromParts(chunkId: string, sequence: number, sectionId: string, parts: Part[]): PaperChunk {
  let text = "";
  const units: PaperChunk["units"] = [];
  for (const [index, part] of parts.entries()) {
    if (index > 0) {
      text += "\n";
    }
    const start = text.length;
    text += part.text;
    units.push({ page: part.page, start, end: text.length, ...(part.role !== undefined ? { role: part.role } : {}) });
  }
  return { chunkId, sequence, pageStart: parts[0]!.page, pageEnd: parts.at(-1)!.page, sectionId, text, charCount: text.length, units };
}

function section(sectionId: string, title: string, level: number, pageStart: number, pageEnd: number, source: PaperSection["source"] = "toc"): PaperSection {
  return { sectionId, title, level, pageStart, pageEnd, charCount: 0, source };
}

const FILLER = "本段为合成测试文本，用于模拟论文正文篇幅，不包含任何真实论文内容。".repeat(8);
const heading = (page: number, text: string): Part => ({ page, role: "heading", text });
const body = (page: number, text: string): Part => ({ page, role: "body", text });

function assemble(projectId: string, sections: PaperSection[], chunks: PaperChunk[], abstractSectionId?: string): { document: PaperDocument; map: PaperMap } {
  for (const entry of sections) {
    entry.charCount = chunks.filter((chunk) => chunk.sectionId === entry.sectionId).reduce((sum, chunk) => sum + chunk.charCount, 0);
  }
  const pageCount = Math.max(...sections.map((entry) => entry.pageEnd));
  return {
    document: {
      schemaVersion: 1,
      projectId,
      documentId: `paper-${projectId}`,
      title: "Synthetic Paper for Section Numbering",
      originalFileName: "synthetic.pdf",
      bytes: 1,
      sha256: "a".repeat(64),
      parse: { parserId: "test", parsedAt: "2026-12-17T00:00:00.000Z", durationMs: 1, pageCount, extractionQuality: "good" },
      pages: Array.from({ length: pageCount }, (_, index) => ({ pageId: `P${String(index + 1).padStart(3, "0")}`, pageNumber: index + 1, text: `page ${index + 1}`, charCount: 8 })),
      sections,
      chunks,
      ...(abstractSectionId !== undefined ? { abstractSectionId } : {}),
      ingestedAt: "2026-12-17T00:00:00.000Z",
    },
    map: {
      schemaVersion: 1,
      documentTitle: "Synthetic Paper for Section Numbering",
      abstract: "本文提出一种合成去雾方法的摘要。",
      pageCount,
      sections: sections
        .filter((entry) => entry.source !== "front-matter")
        .map((entry) => ({
          sectionId: entry.sectionId,
          title: entry.title,
          level: entry.level,
          pageStart: entry.pageStart,
          pageEnd: entry.pageEnd,
          chunkCount: chunks.filter((chunk) => chunk.sectionId === entry.sectionId).length,
          charCount: entry.charCount,
          summary: { sectionId: entry.sectionId, status: "ok" as const, summary: `${entry.title} 的合成摘要。` },
        })),
      generatedAt: "2026-12-17T00:00:00.000Z",
      sourceFingerprint: "a".repeat(64),
    },
  };
}

/** 节号从 0 起、标题不带节号；伪代码行与坐标刻度被误标成 heading */
function numberedPaper(projectId = "p-numbered") {
  return assemble(
    projectId,
    [
      section("SEC01", "摘要", 1, 1, 1, "front-matter"),
      section("SEC02", "引言", 1, 2, 2),
      section("SEC03", "相关研究", 1, 3, 3),
      section("SEC04", "快速去雾方法", 2, 3, 3),
      section("SEC05", "迭代求解方法", 2, 3, 3),
      section("SEC06", "去雾网络设计", 1, 4, 4),
      section("SEC07", "特征提取模块", 2, 4, 4),
      section("SEC08", "复杂度分析", 2, 5, 5),
      section("SEC09", "实验设置", 1, 6, 6),
      section("SEC10", "数据集", 2, 6, 6),
      section("SEC11", "实验结果", 1, 7, 7),
      section("SEC12", "讨论与局限", 1, 8, 8),
      section("SEC13", "结论", 1, 8, 8),
      section("SEC14", "参考文献", 1, 9, 9, "heading-pattern"),
    ],
    [
      chunkFromParts("C0001", 1, "SEC01", [body(1, `本文提出一种合成去雾方法。${FILLER}`)]),
      chunkFromParts("C0002", 2, "SEC02", [heading(2, "0 引言"), body(2, `引言正文。${FILLER}`)]),
      chunkFromParts("C0003", 3, "SEC03", [heading(3, "1 相关研究"), body(3, `相关研究正文。${FILLER}`)]),
      chunkFromParts("C0004", 4, "SEC04", [heading(3, "1.1 快速去雾方法"), body(3, `早期方法正文。${FILLER}`)]),
      chunkFromParts("C0005", 5, "SEC05", [heading(3, "1.2 迭代求解方法"), body(3, `迭代方法正文。${FILLER}`)]),
      chunkFromParts("C0006", 6, "SEC06", [heading(4, "2 去雾网络设计"), body(4, `网络总体设计。${FILLER}`)]),
      chunkFromParts("C0007", 7, "SEC07", [
        heading(4, "2.1 特征提取模块"),
        body(4, `特征提取正文：消融结果见第 4 节，复杂度分析见第 2.2 节，实验设置见第 3 节，另见第 9 节。${FILLER}`),
      ]),
      chunkFromParts("C0008", 8, "SEC08", [heading(5, "2.2 复杂度分析"), body(5, `复杂度正文。${FILLER.slice(0, 200)}`)]),
      chunkFromParts("C0009", 9, "SEC08", [heading(5, "4: end if"), body(5, "x ← x + 1"), heading(5, "6: end for")]),
      chunkFromParts("C0010", 10, "SEC09", [heading(6, "3 实验设置"), body(6, `实验设置正文。${FILLER}`)]),
      chunkFromParts("C0011", 11, "SEC10", [heading(6, "3.1 数据集"), body(6, `数据集正文。${FILLER}`)]),
      chunkFromParts("C0012", 12, "SEC11", [heading(7, "4 实验结果"), body(7, `主实验结果正文。${FILLER}`)]),
      chunkFromParts("C0013", 13, "SEC11", [heading(7, "0.2 0.4 0.6 0.8"), body(7, `结果分析正文。${FILLER}`)]),
      chunkFromParts("C0014", 14, "SEC12", [heading(8, "5 讨论与局限"), body(8, `讨论正文。${FILLER}`)]),
      chunkFromParts("C0015", 15, "SEC13", [heading(8, "6 结论"), body(8, `结论正文。${FILLER}`)]),
      chunkFromParts("C0016", 16, "SEC14", [heading(9, "参考文献"), body(9, "参考文献列表。")]),
    ],
    "SEC01",
  );
}

describe("splitPrintedHeading：标题开头的印刷节号", () => {
  it("数字节号（整数 / 多级）+ 分隔符 + 其余标题；单个字母、数字紧贴字母、年份都不是节号", () => {
    expect(splitPrintedHeading("4 实验结果")).toEqual({ number: "4", rest: "实验结果" });
    expect(splitPrintedHeading("2.2 复杂度分析")).toEqual({ number: "2.2", rest: "复杂度分析" });
    expect(splitPrintedHeading("3. Method")).toEqual({ number: "3", rest: "Method" });
    expect(splitPrintedHeading("\n\n4: end if")).toEqual({ number: "4", rest: "end if" });
    expect(splitPrintedHeading("A Preliminary Study")).toBeUndefined();
    expect(splitPrintedHeading("5G 网络中的资源调度")).toBeUndefined();
    expect(splitPrintedHeading("Introduction")).toBeUndefined();
    expect(splitPrintedHeading("2020 年度报告")).toBeUndefined();
  });
});

describe("buildSectionNumberIndex / resolveSectionNumber", () => {
  it("节号只来自章节自己的标题：去掉节号后与章节标题一致的 heading 单元（或标题自带的节号）", () => {
    const { document } = numberedPaper();
    const index = buildSectionNumberIndex(document.sections, document.chunks);
    expect(Object.fromEntries(index.bySection)).toEqual({
      SEC02: "0",
      SEC03: "1",
      SEC04: "1.1",
      SEC05: "1.2",
      SEC06: "2",
      SEC07: "2.1",
      SEC08: "2.2",
      SEC09: "3",
      SEC10: "3.1",
      SEC11: "4",
      SEC12: "5",
      SEC13: "6",
    });
    expect(resolveSectionNumber(index, "4")).toEqual({ status: "unique", sectionId: "SEC11" });
    expect(resolveSectionNumber(index, "2.2")).toEqual({ status: "unique", sectionId: "SEC08" });
    expect(resolveSectionNumber(index, "0")).toEqual({ status: "unique", sectionId: "SEC02" });
    expect(resolveSectionNumber(index, "9")).toEqual({ status: "not_numbered" });
  });

  it("标题自带节号（目录形态）：直接入索引", () => {
    const sections = [section("SEC01", "1 绪论", 1, 1, 1), section("SEC02", "2 方法设计", 1, 2, 2), section("SEC03", "3 实验验证", 1, 3, 3)];
    const index = buildSectionNumberIndex(sections, []);
    expect(Object.fromEntries(index.bySection)).toEqual({ SEC01: "1", SEC02: "2", SEC03: "3" });
    expect(resolveSectionNumber(index, "3")).toEqual({ status: "unique", sectionId: "SEC03" });
  });

  it("标题在文本层带 LaTeX 式标记（R^{2}）时与章节标题归一后一致", () => {
    const sections = [section("SEC01", "R2 拟合优度分析", 1, 2, 2)];
    const chunks = [chunkFromParts("C0001", 1, "SEC01", [heading(2, "2.3 R^{2} 拟合优度分析"), body(2, "正文。")])];
    const index = buildSectionNumberIndex(sections, chunks);
    expect(index.bySection.get("SEC01")).toBe("2.3");
  });

  it("节号重新开始（附录另起编号）→ 同一节号对应多节：歧义，不猜", () => {
    const sections = [
      section("SEC01", "主实验", 2, 1, 1),
      section("SEC02", "补充材料", 1, 2, 2),
      section("SEC03", "补充实验", 2, 2, 2),
    ];
    const chunks = [
      chunkFromParts("C0001", 1, "SEC01", [heading(1, "4.1 主实验"), body(1, "正文。")]),
      chunkFromParts("C0002", 2, "SEC02", [heading(2, "A 补充材料")]),
      chunkFromParts("C0003", 3, "SEC03", [heading(2, "4.1 补充实验"), body(2, "正文。")]),
    ];
    const index = buildSectionNumberIndex(sections, chunks);
    expect(resolveSectionNumber(index, "4.1")).toEqual({ status: "ambiguous", sectionIds: ["SEC01", "SEC03"] });
  });
});

describe("ReviewContextBuilder：正文里的「第 N 节」按印刷节号定位", () => {
  let root: string;
  let builder: ReviewContextBuilder;
  let projectId: string;
  let unnumberedProjectId: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-section-number-"));
    const projects = new ProjectStore({ root });
    const store = new PaperStore(projects);
    builder = new ReviewContextBuilder({ projects, store });
    const numbered = numberedPaper("p-numbered-stored");
    projectId = (await projects.create("带印刷节号的合成稿件")).id;
    numbered.document.projectId = projectId;
    await store.saveIngest(projectId, numbered.document);
    await store.saveMap(projectId, numbered.map);

    // 没有任何可识别印刷节号的稿件：沿用既有行为（标题 / heading 单元 / 按一级章节位置推断）
    const plain = assemble(
      "p-plain-stored",
      [section("SEC01", "引言", 1, 1, 1), section("SEC02", "实验设计", 1, 2, 2), section("SEC03", "结果分析", 1, 3, 3)],
      [
        chunkFromParts("C0001", 1, "SEC01", [heading(1, "引言"), body(1, `本文的方法在第 3 节给出。${FILLER}`)]),
        chunkFromParts("C0002", 2, "SEC02", [heading(2, "实验设计"), body(2, `实验设计正文。${FILLER}`)]),
        chunkFromParts("C0003", 3, "SEC03", [heading(3, "结果分析"), body(3, `结果分析正文。${FILLER}`)]),
      ],
      "SEC01",
    );
    plain.map.abstract = undefined;
    unnumberedProjectId = (await projects.create("无节号的合成稿件")).id;
    plain.document.projectId = unnumberedProjectId;
    plain.document.abstractSectionId = undefined;
    await store.saveIngest(unnumberedProjectId, plain.document);
    await store.saveMap(unnumberedProjectId, plain.map);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function block(prompt: string, headingText: string): string {
    const start = prompt.indexOf(headingText);
    expect(start, `prompt 缺少块 ${headingText}`).toBeGreaterThanOrEqual(0);
    const rest = prompt.slice(start + headingText.length);
    const next = rest.indexOf("\n【");
    return next === -1 ? rest : rest.slice(0, next);
  }

  it("「第 4 节」对应到印刷节号为 4 的章节，不被误标成标题的伪代码行 / 坐标刻度抢走", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC07");
    const crossReference = block(context.prompt, "【跨章节引用材料");
    expect(crossReference).toContain("第 4 节（SEC11 实验结果");
    expect(crossReference).not.toContain("第 4 节（SEC08");
    expect(crossReference).toContain("第 2.2 节（SEC08 复杂度分析");
    expect(crossReference).toContain("第 3 节（SEC09 实验设置");
    const included = context.ledger!.crossReference.included.filter((item) => item.kind === "section");
    expect(included.map((item) => [item.label, item.sectionId])).toEqual([
      ["第 4 节", "SEC11"],
      ["第 2.2 节", "SEC08"],
      ["第 3 节", "SEC09"],
    ]);
    expect(included.every((item) => item.inferred === undefined)).toBe(true);
    // 论文没有节号 9：如实记为未定位，不按章节位置猜
    expect(context.ledger!.crossReference.referenced.find((item) => item.label === "第 9 节")).toMatchObject({ kind: "section", found: false });
    expect(crossReference).toContain("第 9 节");
    expect(crossReference).toContain("没有唯一对应的章节");
  });

  it("导航行标出印刷节号（标题本身不带节号时）；摘要 / 参考文献等没有节号的节不标", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC07");
    const navigation = block(context.prompt, "【全文导航");
    const lineOf = (sectionId: string) => navigation.split("\n").find((line) => line.startsWith(`- ${sectionId} `))!;
    expect(lineOf("SEC11")).toContain("节号 4");
    expect(lineOf("SEC08")).toContain("节号 2.2");
    expect(lineOf("SEC02")).toContain("节号 0");
    expect(lineOf("SEC01")).not.toContain("节号");
    expect(lineOf("SEC14")).not.toContain("节号");
  });

  it("标题自带节号的稿件：导航不重复标注，「第 N 节」照常定位（既有行为）", async () => {
    const projects = new ProjectStore({ root });
    const store = new PaperStore(projects);
    const toc = assemble(
      "p-toc-stored",
      [section("SEC01", "1 绪论", 1, 1, 1), section("SEC02", "2 方法设计", 1, 2, 2), section("SEC03", "3 实验验证", 1, 3, 3)],
      [
        chunkFromParts("C0001", 1, "SEC01", [heading(1, "1 绪论"), body(1, `方法在第 3 节验证。${FILLER}`)]),
        chunkFromParts("C0002", 2, "SEC02", [heading(2, "2 方法设计"), body(2, `正文。${FILLER}`)]),
        chunkFromParts("C0003", 3, "SEC03", [heading(3, "3 实验验证"), body(3, `正文。${FILLER}`)]),
      ],
    );
    const id = (await projects.create("目录形态标题")).id;
    toc.document.projectId = id;
    await store.saveIngest(id, toc.document);
    await store.saveMap(id, toc.map);
    const context = await new ReviewContextBuilder({ projects, store }).buildSectionContext(id, "SEC01");
    const navigation = block(context.prompt, "【全文导航");
    expect(navigation.split("\n").find((line) => line.startsWith("- SEC03 "))).toContain("3 实验验证");
    expect(navigation).not.toContain("节号");
    const included = context.ledger!.crossReference.included.filter((item) => item.kind === "section");
    expect(included.map((item) => [item.label, item.sectionId])).toEqual([["第 3 节", "SEC03"]]);
  });

  it("没有任何印刷节号的稿件：沿用既有行为（按一级章节位置推断，并如实标注）", async () => {
    const context = await builder.buildSectionContext(unnumberedProjectId, "SEC01");
    const included = context.ledger!.crossReference.included.filter((item) => item.kind === "section");
    expect(included).toEqual([{ kind: "section", label: "第 3 节", sectionId: "SEC03", chars: expect.any(Number), truncated: false, inferred: true }]);
    expect(block(context.prompt, "【跨章节引用材料")).toContain("按位置推断");
  });
});
