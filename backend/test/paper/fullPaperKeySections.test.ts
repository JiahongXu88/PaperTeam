/**
 * 全文级 pass 的关键章节选择与上下文覆盖（合成中英文稿件；不调用真实模型）。
 *
 * 真实全文审稿暴露的缺陷：关键节只按英文标题词（intro / conclu / …）匹配——中文稿件的
 * 「引言」「结论」「讨论与局限」一篇都选不中，抽取调用只拿到导航摘要；批判调用只带
 * 模型引用到的节，引言 / 局限全文不在场，却要判断「摘要 / 引言 / 结论中的声称是否被
 * 实验支撑」。另外容器节（自己只有标题行）被当作「全文」发送，截断时不作说明。
 *
 * 这里锁定：关键节按角色选（层级优先，标题规则是有控制的补充），中英文都认；关键节带
 * 下级节的正文；逐节 / 总量预算与「发了什么、截断了什么、漏了什么」的台账；批判调用
 * 先保底关键节，再补模型引用的节，不重复。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FullPaperReviewService, buildFullPaperPrompts, type FullPaperCoverageLedger } from "../../src/paper/FullPaperReviewService.js";
import { selectKeySections, sectionSubtree } from "../../src/paper/keySections.js";
import { ReviewContextBuilder } from "../../src/paper/ReviewContextBuilder.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";
import { createFinding } from "../../src/review/finding.js";
import type { PaperTextRole } from "../../src/paper/layoutTypes.js";
import type { PaperChunk, PaperDocument, PaperMap, PaperSection } from "../../src/paper/types.js";
import type { AgentRuntime, AgentTask, RuntimeHealth } from "../../src/runtime/types.js";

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

const section = (sectionId: string, title: string, level: number, page: number, source: PaperSection["source"] = "toc"): PaperSection => ({
  sectionId,
  title,
  level,
  pageStart: page,
  pageEnd: page,
  charCount: 0,
  source,
});
const heading = (page: number, text: string): Part => ({ page, role: "heading", text });
const body = (page: number, text: string): Part => ({ page, role: "body", text });
const pad = (chars: number): string => "甲".repeat(chars);

interface Paper {
  document: PaperDocument;
  map: PaperMap;
}

function assemble(projectId: string, sections: PaperSection[], chunks: PaperChunk[], options: { abstractSectionId?: string; abstract?: string } = {}): Paper {
  for (const entry of sections) {
    entry.charCount = chunks.filter((chunk) => chunk.sectionId === entry.sectionId).reduce((sum, chunk) => sum + chunk.charCount, 0);
  }
  const pageCount = Math.max(...sections.map((entry) => entry.pageEnd));
  return {
    document: {
      schemaVersion: 1,
      projectId,
      documentId: `paper-${projectId}`,
      title: "Synthetic Paper for Full Paper Pass",
      originalFileName: "synthetic.pdf",
      bytes: 1,
      sha256: "a".repeat(64),
      parse: { parserId: "test", parsedAt: "2026-12-17T00:00:00.000Z", durationMs: 1, pageCount, extractionQuality: "good" },
      pages: Array.from({ length: pageCount }, (_, index) => ({ pageId: `P${String(index + 1).padStart(3, "0")}`, pageNumber: index + 1, text: `page ${index + 1}`, charCount: 8 })),
      sections,
      chunks,
      ...(options.abstractSectionId !== undefined ? { abstractSectionId: options.abstractSectionId } : {}),
      ingestedAt: "2026-12-17T00:00:00.000Z",
    },
    map: {
      schemaVersion: 1,
      documentTitle: "Synthetic Paper for Full Paper Pass",
      ...(options.abstract !== undefined ? { abstract: options.abstract } : {}),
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

/** 中文稿件：节号在标题行里、章节标题不带节号；引言带「主要贡献」下级节；两个容器节自己只有标题行 */
function chinesePaper(projectId = "p-zh"): Paper {
  return assemble(
    projectId,
    [
      section("SEC01", "摘要", 1, 1, "front-matter"),
      section("SEC02", "Abstract", 1, 1, "front-matter"),
      section("SEC03", "引言", 1, 2),
      section("SEC04", "主要贡献", 2, 2),
      section("SEC05", "相关工作", 1, 3),
      section("SEC06", "方法", 1, 4),
      section("SEC07", "模块甲", 2, 4),
      section("SEC08", "模块乙", 2, 4),
      section("SEC09", "实验结果与分析", 1, 5),
      section("SEC10", "主实验", 2, 5),
      section("SEC11", "讨论与局限", 1, 6),
      section("SEC12", "结论", 1, 6),
      section("SEC13", "参考文献", 1, 7, "heading-pattern"),
    ],
    [
      chunkFromParts("C0001", 1, "SEC01", [body(1, `ZH_ABSTRACT_MARKER 本文提出一种合成方法。${pad(300)}`)]),
      chunkFromParts("C0002", 2, "SEC02", [body(1, `EN_ABSTRACT_MARKER We propose a synthetic method. ${pad(400)}`)]),
      chunkFromParts("C0003", 3, "SEC03", [heading(2, "1 引言"), body(2, `INTRO_MARKER 引言正文，交代研究目标。${pad(300)}`)]),
      chunkFromParts("C0004", 4, "SEC04", [heading(2, "1.1 主要贡献"), body(2, `CONTRIBUTION_MARKER 本文贡献有三。${pad(200)}`)]),
      chunkFromParts("C0005", 5, "SEC05", [heading(3, "2 相关工作"), body(3, `RELATED_MARKER 相关工作正文。${pad(300)}`)]),
      chunkFromParts("C0006", 6, "SEC06", [heading(4, "3 方法")]),
      chunkFromParts("C0007", 7, "SEC07", [heading(4, "3.1 模块甲"), body(4, `METHOD_A_MARKER 模块甲正文。${pad(300)}`)]),
      chunkFromParts("C0008", 8, "SEC08", [heading(4, "3.2 模块乙"), body(4, `METHOD_B_MARKER 模块乙正文。${pad(300)}`)]),
      chunkFromParts("C0009", 9, "SEC09", [heading(5, "4 实验结果与分析")]),
      chunkFromParts("C0010", 10, "SEC10", [heading(5, "4.1 主实验"), body(5, `RESULT_MARKER 主实验结果。${pad(300)}`)]),
      chunkFromParts("C0011", 11, "SEC11", [heading(6, "5 讨论与局限"), body(6, `DISCUSSION_MARKER 局限一。${pad(200)}`)]),
      chunkFromParts("C0012", 12, "SEC12", [heading(6, "6 结论"), body(6, `CONCLUSION_MARKER 结论正文。${pad(10_500)}`)]),
      chunkFromParts("C0013", 13, "SEC13", [heading(7, "参考文献"), body(7, "参考文献列表。")]),
    ],
    { abstractSectionId: "SEC01", abstract: "ZH_ABSTRACT_MARKER 本文提出一种合成方法。" },
  );
}

/** 英文稿件：章节标题自带节号（目录形态） */
function englishPaper(projectId = "p-en"): Paper {
  return assemble(
    projectId,
    [
      section("SEC01", "Abstract", 1, 1, "front-matter"),
      section("SEC02", "1 Introduction", 1, 2),
      section("SEC03", "1.1 Contributions", 2, 2),
      section("SEC04", "2 Related Work", 1, 3),
      section("SEC05", "3 Method", 1, 4),
      section("SEC06", "4 Experiments", 1, 5),
      section("SEC07", "5 Limitations", 1, 6),
      section("SEC08", "6 Conclusion", 1, 6),
    ],
    [
      chunkFromParts("C0001", 1, "SEC01", [body(1, `EN_ABSTRACT_MARKER We propose a synthetic method. ${pad(200)}`)]),
      chunkFromParts("C0002", 2, "SEC02", [body(2, `INTRO_MARKER The introduction states the goal. ${pad(200)}`)]),
      chunkFromParts("C0003", 3, "SEC03", [body(2, `CONTRIBUTION_MARKER Our contributions are threefold. ${pad(100)}`)]),
      chunkFromParts("C0004", 4, "SEC04", [body(3, `RELATED_MARKER Related work. ${pad(200)}`)]),
      chunkFromParts("C0005", 5, "SEC05", [body(4, `METHOD_MARKER The method. ${pad(200)}`)]),
      chunkFromParts("C0006", 6, "SEC06", [body(5, `RESULT_MARKER The experiments. ${pad(200)}`)]),
      chunkFromParts("C0007", 7, "SEC07", [body(6, `LIMITATION_MARKER A limitation. ${pad(100)}`)]),
      chunkFromParts("C0008", 8, "SEC08", [body(6, `CONCLUSION_MARKER We conclude. ${pad(100)}`)]),
    ],
    { abstractSectionId: "SEC01", abstract: "EN_ABSTRACT_MARKER We propose a synthetic method." },
  );
}

/** 预算夹具：四个关键节都超过单节上限（各 11,000 字），总预算 30,000 只装得下三个 */
function heavyPaper(projectId = "p-heavy"): Paper {
  return assemble(
    projectId,
    [
      section("SEC01", "引言", 1, 1),
      section("SEC02", "结论", 1, 2),
      section("SEC03", "本文贡献", 1, 3),
      section("SEC04", "讨论与局限", 1, 4),
      section("SEC05", "实验", 1, 5),
    ],
    [
      chunkFromParts("C0001", 1, "SEC01", [body(1, `INTRO_MARKER ${pad(11_000)}`)]),
      chunkFromParts("C0002", 2, "SEC02", [body(2, `CONCLUSION_MARKER ${pad(11_000)}`)]),
      chunkFromParts("C0003", 3, "SEC03", [body(3, `CONTRIBUTION_MARKER ${pad(11_000)}`)]),
      chunkFromParts("C0004", 4, "SEC04", [body(4, `DISCUSSION_MARKER ${pad(11_000)}`)]),
      chunkFromParts("C0005", 5, "SEC05", [body(5, `RESULT_MARKER ${pad(5_000)}`)]),
    ],
    { abstract: "合成摘要。" },
  );
}

const EXTRACTION = {
  research_goal: "提出一种合成方法",
  task_definition: "合成任务",
  claimed_contributions: ["贡献一"],
  method_modules: [{ name: "模块甲", claimed_mechanism: "合成机制", sectionId: "SEC07" }],
  key_claims: [{ claim: "主实验提升", where: "表 1", sectionId: "SEC10" }],
  evidence_map: [{ claim: "主实验提升", evidence: "表 1", sectionId: "SEC10" }],
};

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("selectKeySections：按角色选关键节（中英文；层级优先）", () => {
  it("中文稿件：引言 / 结论 / 讨论与局限；英文摘要与概览里的摘要重复，不选；「主要贡献」在引言的下级节里，不单列", () => {
    const { document, map } = chinesePaper();
    expect(selectKeySections(document, map)).toEqual([
      { sectionId: "SEC03", title: "引言", level: 1, role: "introduction" },
      { sectionId: "SEC12", title: "结论", level: 1, role: "conclusion" },
      { sectionId: "SEC11", title: "讨论与局限", level: 1, role: "discussion" },
    ]);
  });

  it("英文稿件（标题自带节号）：Introduction（含 Contributions）/ Conclusion / Limitations", () => {
    const { document, map } = englishPaper();
    expect(selectKeySections(document, map).map((entry) => [entry.sectionId, entry.role])).toEqual([
      ["SEC02", "introduction"],
      ["SEC08", "conclusion"],
      ["SEC07", "discussion"],
    ]);
  });

  it("概览里没有摘要时，摘要节作为关键节补入（优先级排在引言之后）", () => {
    const { document, map } = chinesePaper();
    expect(selectKeySections(document, { ...map, abstract: undefined }).map((entry) => [entry.sectionId, entry.role])).toEqual([
      ["SEC03", "introduction"],
      ["SEC01", "abstract"],
      ["SEC12", "conclusion"],
      ["SEC11", "discussion"],
    ]);
    expect(selectKeySections(document, { ...map, abstract: "" })[1]).toMatchObject({ sectionId: "SEC01", role: "abstract" });
    // 英文摘要节（Abstract）不是 document.abstractSectionId，不补
    expect(selectKeySections(document, { ...map, abstract: undefined }).some((entry) => entry.sectionId === "SEC02")).toBe(false);
  });

  it("关键节的正文包含下级节（容器节自己只有标题行时也不为空）", () => {
    const { document } = chinesePaper();
    const intro = sectionSubtree(document, "SEC03");
    expect(intro.text).toContain("INTRO_MARKER");
    expect(intro.text).toContain("CONTRIBUTION_MARKER");
    expect(intro.descendantIds).toEqual(["SEC04"]);
    const results = sectionSubtree(document, "SEC09");
    expect(results.text).toContain("RESULT_MARKER");
    expect(results.descendantIds).toEqual(["SEC10"]);
    // 下级节只属于最近的上级：模块甲不进方法的兄弟节
    expect(sectionSubtree(document, "SEC08").descendantIds).toEqual([]);
  });
});

describe("buildFullPaperPrompts：抽取与批判两次调用实际发了什么", () => {
  it("抽取：关键节全文（含下级节）+ 带印刷节号的导航；英文摘要 / 相关工作 / 参考文献不占关键节名额", () => {
    const { document, map } = chinesePaper();
    const { extractPrompt } = buildFullPaperPrompts({ document, map, sectionFindings: [], extraction: EXTRACTION });
    expect(extractPrompt).toContain("【SEC03 引言 全文（含下级节 SEC04）】");
    expect(extractPrompt).toContain("INTRO_MARKER");
    expect(extractPrompt).toContain("CONTRIBUTION_MARKER");
    expect(extractPrompt).toContain("DISCUSSION_MARKER");
    // 超过单节上限：标题行如实写明截断，正文尾部带截断标记
    expect(extractPrompt).toContain("【SEC12 结论 全文（前 10000 字，已截断）】");
    expect(count(extractPrompt, "CONCLUSION_MARKER")).toBe(1);
    expect(extractPrompt).not.toContain("EN_ABSTRACT_MARKER");
    expect(extractPrompt).not.toContain("RELATED_MARKER");
    expect(extractPrompt).not.toContain("METHOD_A_MARKER");
    expect(extractPrompt).not.toContain("RESULT_MARKER");
    expect(extractPrompt).not.toContain("参考文献列表。");
    // 导航索引：章节 id 与印刷节号并列
    expect(extractPrompt).toContain("SEC09 实验结果与分析（p5-5；节号 4）");
    expect(extractPrompt).toContain("SEC13 参考文献（p7-7）：");
  });

  it("批判：模型引用的节 + 保底的关键节（不重复）；容器节带下级节正文", () => {
    const { document, map } = chinesePaper();
    const { critiquePrompt, coverage } = buildFullPaperPrompts({
      document,
      map,
      sectionFindings: [],
      extraction: { ...EXTRACTION, method_modules: [{ name: "实验结果", claimed_mechanism: "合成机制", sectionId: "SEC09" }] },
    });
    expect(critiquePrompt).toContain("【SEC09 实验结果与分析 全文（含下级节 SEC10）】");
    expect(critiquePrompt).toContain("RESULT_MARKER");
    // 抽取没有引用引言 / 局限：作为关键节补入；结论带截断说明
    expect(critiquePrompt).toContain("【SEC03 引言 全文（含下级节 SEC04）】");
    expect(critiquePrompt).toContain("【SEC11 讨论与局限 全文】");
    expect(critiquePrompt).toContain("【SEC12 结论 全文（前 10000 字，已截断）】");
    expect(critiquePrompt).toContain("KEY SECTIONS");
    // 每个节只出现一次
    for (const header of ["【SEC03 ", "【SEC09 ", "【SEC11 ", "【SEC12 "]) {
      expect(count(critiquePrompt, header), header).toBe(1);
    }
    const ledger = coverage as FullPaperCoverageLedger;
    expect(ledger.keySectionsIncluded).toBe(3);
    expect(ledger.keySections?.map((entry) => [entry.sectionId, entry.role, entry.truncated])).toEqual([
      ["SEC03", "introduction", false],
      ["SEC12", "conclusion", true],
      ["SEC11", "discussion", false],
    ]);
    expect(ledger.keySectionsOmitted).toEqual([]);
    // SEC09 与它的下级节 SEC10 都被抽取引用：下级节正文已在上级的块里，不重复发送，但计入已覆盖
    expect(ledger.referencedSections).toBe(2);
    expect(count(critiquePrompt, "【SEC10 ")).toBe(0);
    expect(ledger.reservedKeySections).toBe(3);
    expect(ledger.referencedOmitted).toEqual([]);
    expect(ledger.referencedTruncated).toBe(false);
  });

  it("抽取解析失败：批判调用的确定性回退仍是关键节全文", () => {
    const { document, map } = chinesePaper();
    const { critiquePrompt, coverage } = buildFullPaperPrompts({ document, map, sectionFindings: [], extraction: undefined });
    expect(critiquePrompt).toContain("【SEC03 引言 全文（含下级节 SEC04）】");
    expect(critiquePrompt).toContain("【SEC11 讨论与局限 全文】");
    expect(coverage.referencedSections).toBe(3);
    expect(coverage.reservedKeySections).toBe(0);
  });

  it("预算：单节 10,000 字、关键节合计 30,000 字；装不下的如实登记为未纳入，不静默丢弃", () => {
    const { document, map } = heavyPaper();
    const { extractPrompt, critiquePrompt, coverage } = buildFullPaperPrompts({
      document,
      map,
      sectionFindings: [],
      extraction: { ...EXTRACTION, method_modules: [], key_claims: [{ claim: "实验", where: "表 1", sectionId: "SEC05" }], evidence_map: [] },
    });
    const ledger = coverage as FullPaperCoverageLedger;
    // 抽取：引言 / 结论 / 贡献各 10,000 字用满总预算 → 讨论与局限未纳入
    expect(ledger.keySectionsIncluded).toBe(3);
    expect(ledger.keySectionsOmitted).toEqual(["SEC04"]);
    expect(extractPrompt).toContain("INTRO_MARKER");
    expect(extractPrompt).toContain("CONTRIBUTION_MARKER");
    expect(extractPrompt).not.toContain("DISCUSSION_MARKER");
    expect(extractPrompt).toContain("关键节未纳入：SEC04 讨论与局限");
    // 批判：关键节保底合计不超过批判预算的一半（17,500，截断标记也计入）→ 引言 10,000 + 结论约 7,500（截断）；其余关键节不补
    const conclusionHeader = /【SEC02 结论 全文（前 (\d+) 字，已截断）】/.exec(critiquePrompt);
    expect(conclusionHeader).not.toBeNull();
    expect(Number(conclusionHeader![1])).toBeGreaterThan(7000);
    expect(Number(conclusionHeader![1])).toBeLessThanOrEqual(7500);
    expect(critiquePrompt).not.toContain("CONTRIBUTION_MARKER");
    expect(critiquePrompt).not.toContain("DISCUSSION_MARKER");
    // 模型引用的实验节照常纳入
    expect(critiquePrompt).toContain("【SEC05 实验 全文】");
    expect(critiquePrompt).toContain("RESULT_MARKER");
    expect(ledger.reservedKeySections).toBe(2);
    expect(ledger.reservedKeySectionsOmitted).toEqual(["SEC03", "SEC04"]);
  });

  it("英文稿件：同一套角色规则", () => {
    const { document, map } = englishPaper();
    const { extractPrompt, critiquePrompt } = buildFullPaperPrompts({ document, map, sectionFindings: [], extraction: EXTRACTION });
    expect(extractPrompt).toContain("【SEC02 1 Introduction 全文（含下级节 SEC03）】");
    expect(extractPrompt).toContain("CONTRIBUTION_MARKER");
    expect(extractPrompt).toContain("【SEC08 6 Conclusion 全文】");
    expect(extractPrompt).toContain("【SEC07 5 Limitations 全文】");
    // EXTRACTION 引用的 SEC07 / SEC10 在这份稿件里是局限节 / 不存在的节
    expect(critiquePrompt).toContain("LIMITATION_MARKER");
    expect(count(critiquePrompt, "【SEC07 ")).toBe(1);
  });
});

class FakeRuntime implements AgentRuntime {
  readonly provider = "pi" as const;
  readonly calls: Array<{ contextScope: string; task: string }> = [];
  private counter = 0;

  async healthCheck(): Promise<RuntimeHealth> {
    return { ok: true, provider: "pi", status: "healthy", detail: "fake", latencyMs: 1, checkedAt: new Date().toISOString() };
  }

  async runAgent(input: { agentId: string; contextScope?: string; task: string }): Promise<AgentTask> {
    this.counter += 1;
    this.calls.push({ contextScope: input.contextScope ?? "", task: input.task });
    const now = new Date().toISOString();
    return { taskId: `fake-${this.counter}`, agentId: input.agentId, status: "completed", createdAt: now, updatedAt: now, output: "" };
  }

  async startAgent(input: Parameters<AgentRuntime["startAgent"]>[0]) {
    const task = await this.runAgent(input);
    return { taskId: task.taskId, sessionKey: "fake", events: async function* () {}, cancel: async () => {}, result: async () => task };
  }

  async getTask(): Promise<AgentTask> {
    throw new Error("not implemented");
  }

  async close() {}
}

describe("FullPaperReviewService.reviewFullPaper：中文稿件的关键节进入实际调用", () => {
  let root: string;
  let service: FullPaperReviewService;
  let runtime: FakeRuntime;
  let projectId: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-fullpaper-key-"));
    const projects = new ProjectStore({ root });
    const store = new PaperStore(projects);
    runtime = new FakeRuntime();
    service = new FullPaperReviewService({ store, runtime, reviewerAgentId: "reviewer" });
    projectId = (await projects.create("全文 pass 关键节")).id;
    const paper = chinesePaper("p-service");
    paper.document.projectId = projectId;
    await store.saveIngest(projectId, paper.document);
    await store.saveMap(projectId, paper.map);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("两次调用都带引言 / 局限全文；coverage 台账列出关键节明细（两次调用都解析失败也如实登记）", async () => {
    const sectionFindings = [
      createFinding({ findingId: "f-run-sec03-1", category: "style", severity: "minor", message: "术语不统一", source: "section-review", now: "2026-12-17T00:00:00.000Z", sectionId: "SEC03" }),
    ];
    const outcome = await service.reviewFullPaper({ projectId, runId: "run", sectionFindings });
    // 空输出 → 两次调用各解析失败并各重试一次（共 4 次物理调用）
    expect(runtime.calls.map((call) => call.contextScope)).toEqual([
      "review/fullpaper/extract",
      "review/fullpaper/extract",
      "review/fullpaper/critique",
      "review/fullpaper/critique",
    ]);
    for (const task of runtime.calls.map((call) => call.task)) {
      expect(task).toContain("【SEC03 引言 全文（含下级节 SEC04）】");
      expect(task).toContain("【SEC11 讨论与局限 全文】");
    }
    expect(outcome.extractParseFailed).toBe(true);
    expect(outcome.critiqueParseFailed).toBe(true);
    expect(outcome.coverage.keySectionsIncluded).toBe(3);
    expect(outcome.coverage.keySections?.map((entry) => entry.sectionId)).toEqual(["SEC03", "SEC12", "SEC11"]);
    expect(outcome.coverage.referencedSections).toBe(3);
  });
});

describe("章节导航里的印刷节号：分节审阅与全文 pass 用同一套映射", () => {
  it("分节审阅的导航行在标题之后标出印刷节号；标题自带节号时不重复", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperteam-fullpaper-nav-"));
    try {
      const projects = new ProjectStore({ root });
      const store = new PaperStore(projects);
      const builder = new ReviewContextBuilder({ projects, store });
      const zhId = (await projects.create("导航印刷节号（中文）")).id;
      const zh = chinesePaper(zhId);
      await store.saveIngest(zhId, zh.document);
      await store.saveMap(zhId, zh.map);
      const context = await builder.buildSectionContext(zhId, "SEC05");
      const line = context.prompt.split("\n").find((candidate) => candidate.startsWith("- SEC09 "))!;
      expect(line).toContain("实验结果与分析");
      expect(line).toMatch(/节号 4/);
      const enId = (await projects.create("导航印刷节号（英文）")).id;
      const en = englishPaper(enId);
      await store.saveIngest(enId, en.document);
      await store.saveMap(enId, en.map);
      const enContext = await builder.buildSectionContext(enId, "SEC04");
      expect(enContext.prompt.split("\n").find((candidate) => candidate.startsWith("- SEC06 "))).toContain("4 Experiments");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
