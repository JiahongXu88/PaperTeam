/**
 * 跨章节审阅上下文可靠性（existing_paper_review PDF 路径）：
 *   1. 全文导航列出每一个章节（id / 标题 / 层级 / 页范围 / 字数），摘要只在显式预算内，
 *      被省略 / 截断的摘要如实标注——绝不静默丢章节、绝不静默截断；
 *   2. 当前章节提到的表 / 图 / 式 / 节位于其他章节时，按预算摘录其题注 + 表行 / 公式文本
 *      （不发送全文，不产生模型调用）；
 *   3. 其他章节中对本节所用术语的定义句（有界条数）进入上下文；
 *   4. 引用上下文解释核验状态（字段差异 expected / actual、检索覆盖 note、
 *      NOT_FOUND 与「检索不完整」分开、元数据核验 ≠ 语义正确）；
 *   5. context ledger：各部分实际字数、预算、截断 / 省略、检索失败；重建确定。
 *
 * 全部使用合成文本（不含任何真实论文内容）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ProjectStore } from "../../src/project/ProjectStore.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import {
  ReviewContextBuilder,
  REVIEW_CONTEXT_BUDGET,
  type CitationContextEntry,
  type ReviewContextLedger,
} from "../../src/paper/ReviewContextBuilder.js";
import type { PaperTextRole } from "../../src/paper/layoutTypes.js";
import type { PaperChunk, PaperDocument, PaperMap, PaperSection } from "../../src/paper/types.js";

// ---- 合成 fixture ----

type Part = { page: number; role?: PaperTextRole; text: string };

/** 用片段拼出 chunk 文本，并按片段生成 units（偏移首尾相接覆盖全文） */
function chunkFromParts(
  chunkId: string,
  sequence: number,
  sectionId: string,
  parts: Part[],
  options: { units?: boolean } = {},
): PaperChunk {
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
  return {
    chunkId,
    sequence,
    pageStart: parts[0]!.page,
    pageEnd: parts.at(-1)!.page,
    sectionId,
    text,
    charCount: text.length,
    ...(options.units === false ? {} : { units }),
  };
}

function section(
  sectionId: string,
  title: string,
  level: number,
  pageStart: number,
  pageEnd: number,
  source: PaperSection["source"] = "toc",
): PaperSection {
  return { sectionId, title, level, pageStart, pageEnd, charCount: 0, source };
}

/** 填充用无害正文（重复语句，便于把章节撑过最小镇字符数） */
const FILLER = "本段为合成测试文本，用于模拟论文正文篇幅，不包含任何真实论文内容。".repeat(12);

const TABLE_CAPTION = "表 1 不同方法在 MOT17 上的比较";
const TABLE_ROWS = "Method | HOTA | IDF1 | MOTA\nOurs | 63.9 | 70.1 | 77.2\nByteTrack | 63.1 | 69.6 | 77.0";
const FIGURE_CAPTION = "图 2 消融实验结果：去掉 RGF 后 HOTA 下降 1.8 个点";
const EQUATION_TEXT = "L = L_cls + λ L_box + μ L_id    (3)";
const DEFINITION_SENTENCE = "残差门控融合（以下简称 RGF）由 Zhang 等人提出，用于融合多尺度特征。";

/** 额外章节数量（撑爆导航摘要预算，验证「省略如实标注」） */
const EXTRA_SECTIONS = 30;
const EXTRA_SUMMARY = "本节讨论合成测试中的补充内容，包括数据划分、参数设置与补充实验结果的说明文字，用于验证导航摘要预算。".repeat(4);

function buildDocument(): PaperDocument {
  // 标题带章节编号（真实论文 TOC 的常见形态；「第 N 节」引用据此定位）
  const sections: PaperSection[] = [
    section("SEC00", "摘要", 1, 1, 1, "front-matter"),
    section("SEC01", "1 引言", 1, 1, 2),
    section("SEC02", "2 相关工作", 1, 2, 2),
    section("SEC03", "3 实验与结果", 1, 3, 3),
    section("SEC04", "4 方法", 1, 4, 5),
    section("SEC05", "5 结论", 1, 5, 5),
  ];
  const chunks: PaperChunk[] = [
    chunkFromParts("C0000", 1, "SEC00", [
      { page: 1, role: "abstract", text: `本文提出一种用于多目标跟踪的残差门控融合方法，在公开数据集上取得了更好的结果。${FILLER.slice(0, 200)}` },
    ]),
    chunkFromParts("C0001", 2, "SEC01", [
      { page: 1, role: "body", text: "多目标跟踪需要同时处理检测与关联。本文的方法见第 3 节。${FILLER}" },
    ]),
    chunkFromParts("C0002", 3, "SEC02", [
      {
        page: 2,
        role: "body",
        text: `${DEFINITION_SENTENCE}RGF 在行人跟踪中效果显著。其它方法如 SORT 采用卡尔曼滤波。${FILLER}RELATED_WORK_TAIL_MARKER`,
      },
    ]),
    chunkFromParts("C0003", 4, "SEC03", [
      {
        page: 3,
        role: "body",
        text: `我们在 MOT17 上进行实验。表 1 给出了与主流方法的比较，图 2 展示了消融结果。损失函数按式 (3) 计算。与第 2 节所述的 RGF 基线相比，HOTA 提升 2.1 个点。${FILLER}`,
      },
    ]),
    chunkFromParts("C0004", 5, "SEC04", [
      { page: 4, role: "body", text: `本节介绍网络结构与训练目标。${FILLER.slice(0, 400)}` },
      { page: 4, role: "caption", text: TABLE_CAPTION },
      { page: 4, role: "table", text: TABLE_ROWS },
      { page: 4, role: "body", text: `METHOD_BODY_TAIL_MARKER ${FILLER.slice(0, 300)}` },
      { page: 5, role: "equation", text: EQUATION_TEXT },
      { page: 5, role: "caption", text: FIGURE_CAPTION },
    ]),
    chunkFromParts("C0005", 6, "SEC05", [{ page: 5, role: "body", text: `本文提出了残差门控融合跟踪器。${FILLER}` }]),
  ];
  for (let index = 0; index < EXTRA_SECTIONS; index += 1) {
    const number = 6 + index;
    const page = 6 + index;
    sections.push(section(`SEC${String(number).padStart(2, "0")}`, `补充章节 ${number}`, 2, page, page));
    chunks.push(
      chunkFromParts(`C${String(chunks.length).padStart(4, "0")}`, chunks.length + 1, `SEC${String(number).padStart(2, "0")}`, [
        { page, role: "body", text: `补充章节 ${number} 的正文内容。${FILLER}` },
      ]),
    );
  }
  for (const entry of sections) {
    entry.charCount = chunks.filter((chunk) => chunk.sectionId === entry.sectionId).reduce((sum, chunk) => sum + chunk.charCount, 0);
  }
  const pageCount = 6 + EXTRA_SECTIONS;
  return {
    schemaVersion: 1,
    projectId: "p-fixture",
    documentId: "paper-1",
    title: "Synthetic Paper for Context Reliability",
    originalFileName: "synthetic.pdf",
    bytes: 1,
    sha256: "a".repeat(64),
    parse: {
      parserId: "test",
      parsedAt: "2026-12-16T00:00:00.000Z",
      durationMs: 1,
      pageCount,
      extractionQuality: "good",
    },
    pages: Array.from({ length: pageCount }, (_, index) => ({
      pageId: `P${String(index + 1).padStart(3, "0")}`,
      pageNumber: index + 1,
      text: `page ${index + 1}`,
      charCount: 8,
    })),
    sections,
    chunks,
    abstractSectionId: "SEC00",
    ingestedAt: "2026-12-16T00:00:00.000Z",
  };
}

/** PaperMap：SEC02 摘要失败、SEC03 摘要 pending；其余有摘要（额外章节摘要很长以撑爆预算） */
function buildMap(document: PaperDocument): PaperMap {
  return {
    schemaVersion: 1,
    documentTitle: document.title,
    pageCount: document.parse.pageCount,
    sections: document.sections
      .filter((entry) => entry.source !== "front-matter")
      .map((entry) => {
        const chunkCount = document.chunks.filter((chunk) => chunk.sectionId === entry.sectionId).length;
        const summary =
          entry.sectionId === "SEC02"
            ? { sectionId: entry.sectionId, status: "failed" as const, error: "fake model unavailable" }
            : entry.sectionId === "SEC03"
              ? { sectionId: entry.sectionId, status: "pending" as const }
              : {
                  sectionId: entry.sectionId,
                  status: "ok" as const,
                  summary:
                    entry.sectionId === "SEC01"
                      ? "引言介绍了多目标跟踪的检测与关联问题。"
                      : entry.sectionId === "SEC04"
                        ? "方法章节介绍网络结构与训练目标。"
                        : entry.sectionId === "SEC05"
                          ? "结论总结了全文工作。"
                          : `${entry.sectionId} ${EXTRA_SUMMARY}${EXTRA_SUMMARY}`,
                };
        return {
          sectionId: entry.sectionId,
          title: entry.title,
          level: entry.level,
          pageStart: entry.pageStart,
          pageEnd: entry.pageEnd,
          chunkCount,
          charCount: entry.charCount,
          ...(entry.source === "front-matter" ? {} : { summary }),
        };
      }),
    generatedAt: "2026-12-16T00:00:00.000Z",
    sourceFingerprint: "a".repeat(64),
  };
}

// ---- 测试 ----

describe("ReviewContextBuilder 跨章节上下文可靠性", () => {
  let root: string;
  let projects: ProjectStore;
  let store: PaperStore;
  let builder: ReviewContextBuilder;
  let projectId: string;
  let document: PaperDocument;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-ctxreliability-"));
    projects = new ProjectStore({ root });
    store = new PaperStore(projects);
    builder = new ReviewContextBuilder({ projects, store });
    const project = await projects.create("上下文可靠性");
    projectId = project.id;
    document = buildDocument();
    await store.saveIngest(projectId, document);
    await store.saveMap(projectId, buildMap(document));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function block(prompt: string, heading: string): string {
    const start = prompt.indexOf(heading);
    expect(start, `prompt 缺少块 ${heading}`).toBeGreaterThanOrEqual(0);
    const rest = prompt.slice(start + heading.length);
    const next = rest.indexOf("\n【");
    return next === -1 ? rest : rest.slice(0, next);
  }

  it("导航列出每一个章节（id / 标题 / 层级 / 页范围 / 字数）；摘要只在预算内，省略与截断如实标注", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC03");
    const navigation = block(context.prompt, "【全文导航（其他章节摘要，不含全文）】");
    const lines = navigation.split("\n").filter((line) => line.startsWith("- "));
    // 章节总数 36，当前章节 SEC03 排除 → 35 行，一个不少
    expect(document.sections).toHaveLength(36);
    expect(lines).toHaveLength(35);
    for (const entry of document.sections) {
      if (entry.sectionId === "SEC03") {
        continue;
      }
      const line = lines.find((candidate) => candidate.startsWith(`- ${entry.sectionId} `));
      expect(line, `导航缺少 ${entry.sectionId}`).toBeDefined();
      expect(line).toContain(entry.title);
      expect(line).toContain(`L${entry.level}`);
      expect(line).toContain(`p${entry.pageStart}-${entry.pageEnd}`);
      expect(line).toContain(`${entry.charCount} 字`);
    }
    // 摘要预算耗尽：后面的章节仍然列出，但标明「摘要未纳入」
    expect(navigation).toContain("摘要未纳入");
    const omitted = lines.filter((line) => line.includes("摘要未纳入"));
    expect(omitted.length).toBeGreaterThan(0);
    // 被省略的都在导航尾部（预算按文档顺序消耗）
    const firstOmitted = lines.findIndex((line) => line.includes("摘要未纳入"));
    expect(lines.slice(firstOmitted).every((line) => line.includes("摘要未纳入"))).toBe(true);
    // 没有摘要的章节（failed / pending）如实标注，不算「省略」
    expect(lines.find((line) => line.startsWith("- SEC02 "))).toContain("摘要未生成");
    // ledger：列全 + 省略计数可对账
    const ledger = context.ledger as ReviewContextLedger | undefined;
    expect(ledger).toBeDefined();
    expect(ledger!.navigation.sectionsTotal).toBe(36);
    expect(ledger!.navigation.sectionsListed).toBe(35);
    expect(ledger!.navigation.summariesOmitted).toBe(omitted.length);
    expect(ledger!.navigation.summariesIncluded + ledger!.navigation.summariesOmitted).toBeLessThanOrEqual(35);
    expect(ledger!.navigation.summaryBudgetExhausted).toBe(true);
    expect(ledger!.budgets.navigationSummaryChars).toBe(REVIEW_CONTEXT_BUDGET.navigationSummaryChars);
    // 实际字数与预算一致
    expect(ledger!.parts.navigationChars).toBe(context.budget.sectionIndexChars);
    expect(ledger!.parts.totalChars).toBe(context.prompt.length);
    expect(context.budget.totalChars).toBe(context.prompt.length);
  });

  it("front-matter 合成章节（题名 / 摘要 / 关键词）以固定描述列出，不需要模型摘要", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC03");
    const navigation = block(context.prompt, "【全文导航（其他章节摘要，不含全文）】");
    const line = navigation.split("\n").find((candidate) => candidate.startsWith("- SEC00 "))!;
    expect(line).toContain("前置部分");
    expect(line).toContain("题名 / 摘要 / 关键词");
    expect(context.ledger!.navigation.frontMatterSections).toBe(1);
  });

  it("当前章节提到的其他章节的表 / 图 / 式 / 节按预算摘录进来；不发送其他章节全文", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC03");
    const crossRef = block(context.prompt, "【跨章节引用材料");
    // 表：题注 + 表行
    expect(crossRef).toContain("表 1");
    expect(crossRef).toContain(TABLE_CAPTION);
    expect(crossRef).toContain("Method | HOTA | IDF1 | MOTA");
    expect(crossRef).toContain("ByteTrack | 63.1 | 69.6 | 77.0");
    // 图：题注（图像内容不可见——仅文本）
    expect(crossRef).toContain(FIGURE_CAPTION);
    // 式：公式文本
    expect(crossRef).toContain(EQUATION_TEXT);
    // 节：目标章节标题 + 摘要（或开头摘录）
    expect(crossRef).toContain("SEC02");
    expect(crossRef).toContain("相关工作");
    // 预算：有界
    expect(context.budget.crossReferenceChars).toBeGreaterThan(0);
    expect(context.budget.crossReferenceChars).toBeLessThanOrEqual(REVIEW_CONTEXT_BUDGET.crossReferenceTotalChars);
    // 不发送全文：其他章节正文尾部标记不在上下文里
    expect(context.prompt).not.toContain("METHOD_BODY_TAIL_MARKER");
    expect(context.prompt).not.toContain("RELATED_WORK_TAIL_MARKER");
    // ledger：逐项可审计
    const ledger = context.ledger!;
    expect(ledger.crossReference.included.map((item) => item.kind).sort()).toEqual(["equation", "figure", "section", "table"]);
    expect(ledger.crossReference.included.every((item) => item.chars > 0)).toBe(true);
    expect(ledger.parts.crossReferenceChars).toBe(context.budget.crossReferenceChars);
  });

  it("本节用到的术语在其他章节有定义 → 定义句进入上下文（有界条数）", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC03");
    const definitions = block(context.prompt, "【术语定义");
    expect(definitions).toContain(DEFINITION_SENTENCE);
    expect(definitions).toContain("SEC02");
    expect(context.budget.definitionsChars).toBeGreaterThan(0);
    expect(context.budget.definitionsChars).toBeLessThanOrEqual(REVIEW_CONTEXT_BUDGET.definitionTotalChars);
    expect(context.ledger!.definitions.included).toBe(1);
    // 定义块不夹带定义句之外的正文
    expect(definitions).not.toContain("RELATED_WORK_TAIL_MARKER");
  });

  it("引用上下文解释状态：字段差异（文中 / 权威源）、检索覆盖 note、NOT_FOUND 与检索不完整分开、元数据 ≠ 语义", async () => {
    const citations: CitationContextEntry[] = [
      {
        referenceId: "R004",
        rawText: "[4] Zhang et al. Residual Gated Fusion. 2019.",
        status: "METADATA_MISMATCH",
        mismatches: [{ field: "year", expected: "2019", actual: "2020" }],
      },
      {
        referenceId: "R005",
        rawText: "[5] Ghost Paper That Nobody Wrote. 2021.",
        status: "NOT_FOUND",
        lookupCoverage: { outcome: "complete_no_match", notFoundProviders: 3, erroredProviders: 0, note: "三个来源均检索完成且无匹配" },
      },
      {
        referenceId: "R006",
        rawText: "[6] Partially Looked Up Paper. 2022.",
        status: "NOT_FOUND",
        lookupCoverage: { outcome: "partial_no_match", notFoundProviders: 2, erroredProviders: 1, note: "Crossref 超时未回答" },
      },
      {
        referenceId: "R007",
        rawText: "[7] Rate Limited Paper. 2023.",
        status: "PROVIDER_ERROR",
        error: "429 Too Many Requests",
      },
    ];
    const context = await builder.buildSectionContext(projectId, "SEC03", { citations });
    const citationBlock = block(context.prompt, "【本章节相关引用】");
    expect(citationBlock).toContain("R004（METADATA_MISMATCH");
    expect(citationBlock).toContain("year");
    expect(citationBlock).toContain("文中 2019");
    expect(citationBlock).toContain("权威源 2020");
    // NOT_FOUND：检索完整 vs 检索不完整，文字上分开
    expect(citationBlock).toContain("R005（NOT_FOUND");
    expect(citationBlock).toContain("检索完整");
    expect(citationBlock).toContain("三个来源均检索完成且无匹配");
    expect(citationBlock).toContain("R006（NOT_FOUND");
    expect(citationBlock).toContain("检索不完整");
    expect(citationBlock).toContain("Crossref 超时未回答");
    // PROVIDER_ERROR：核验未完成 ≠ 未找到
    expect(citationBlock).toContain("R007（PROVIDER_ERROR");
    expect(citationBlock).toContain("核验未完成");
    expect(citationBlock).toContain("429 Too Many Requests");
    // 元数据核验 ≠ 语义正确
    expect(citationBlock).toContain("不等于语义");
    expect(context.ledger!.citations).toEqual({ total: 4, included: 4, omitted: 0 });
    expect(context.budget.citationsChars).toBeLessThanOrEqual(REVIEW_CONTEXT_BUDGET.citationsTotalChars);
  });

  it("引用条目超出预算时不静默丢弃：prompt 与 ledger 都登记省略数量", async () => {
    const citations: CitationContextEntry[] = Array.from({ length: 40 }, (_, index) => ({
      referenceId: `R1${String(index).padStart(2, "0")}`,
      rawText: `[${index}] Synthetic reference entry number ${index} with a moderately long raw text to exhaust the citation budget.`
        .repeat(2),
      status: "VERIFIED",
    }));
    const context = await builder.buildSectionContext(projectId, "SEC03", { citations });
    const citationBlock = block(context.prompt, "【本章节相关引用】");
    expect(context.ledger!.citations.total).toBe(40);
    expect(context.ledger!.citations.included).toBeLessThan(40);
    expect(context.ledger!.citations.omitted).toBe(40 - context.ledger!.citations.included);
    expect(citationBlock).toContain(`另有 ${context.ledger!.citations.omitted} 条引用未纳入`);
    expect(context.budget.citationsChars).toBeLessThanOrEqual(REVIEW_CONTEXT_BUDGET.citationsTotalChars);
  });

  it("ledger 记录各部分实际字数与预算；全新 builder 重建结果确定（prompt / budget / ledger 全等）", async () => {
    const first = await builder.buildSectionContext(projectId, "SEC03");
    const fresh = new ReviewContextBuilder({ projects, store: new PaperStore(projects) });
    const rebuilt = await fresh.buildSectionContext(projectId, "SEC03");
    expect(rebuilt.prompt).toBe(first.prompt);
    expect(rebuilt.budget).toEqual(first.budget);
    expect(rebuilt.ledger).toEqual(first.ledger);
    const parts = first.ledger!.parts;
    expect(parts.overviewChars).toBe(first.budget.paperOverviewChars);
    expect(parts.sectionChars).toBe(first.budget.currentSectionChars);
    expect(parts.navigationChars).toBe(first.budget.sectionIndexChars);
    expect(parts.crossReferenceChars).toBe(first.budget.crossReferenceChars);
    expect(parts.definitionsChars).toBe(first.budget.definitionsChars);
    expect(parts.citationsChars).toBe(first.budget.citationsChars);
    expect(parts.instructionChars).toBeGreaterThan(0);
    expect(parts.totalChars).toBe(first.prompt.length);
    expect(first.ledger!.failures).toEqual([]);
  });

  it("批式上下文（多小节一次调用）同样列全导航、带跨章材料与 ledger", async () => {
    const context = await builder.buildBatchedSectionContext(projectId, ["SEC03", "SEC05"], { instruction: "批式指令" });
    const navigation = block(context.prompt, "【全文导航（其他章节摘要，不含全文）】");
    const lines = navigation.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(34);
    expect(lines.some((line) => line.startsWith("- SEC04 "))).toBe(true);
    expect(context.prompt).toContain(TABLE_CAPTION);
    expect(context.prompt).toContain(DEFINITION_SENTENCE);
    expect(context.ledger).toBeDefined();
    expect(context.ledger!.navigation.sectionsListed).toBe(34);
    expect(context.ledger!.parts.totalChars).toBe(context.prompt.length);
  });
});

describe("ReviewContextBuilder 公式号不在单元末尾时的定位", () => {
  // 多行 / 分段公式经文本层线性化后，编号常落在公式单元的开头或中间，而不是末尾
  // （例如分段公式的编号排在首行、上下叠放的分式把编号夹在中间）。
  // 这些公式被其他章节引用时必须照样定位；反例：紧跟在标识符后面的括号数字是函数实参，不是公式号。
  const START_NUMBERED = "(5) |r_{x}| ≤ 30, |r_{y}| ≤ 20";
  const MIDDLE_NUMBERED = "s = min(p, q) . (6) min(p, r)^{2}";
  const END_NUMBERED = "g = a + b + c    (8)";
  const ARGUMENT_ONLY = "c = max(7, d) + f(6)";
  let root: string;
  let projects: ProjectStore;
  let builder: ReviewContextBuilder;
  let projectId: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-ctxequation-"));
    projects = new ProjectStore({ root });
    builder = new ReviewContextBuilder({ projects, store: new PaperStore(projects) });
    projectId = (await projects.create("公式号定位")).id;
    const sections: PaperSection[] = [section("SEC01", "1 实验结果", 1, 1, 1), section("SEC02", "2 方法", 1, 2, 3)];
    const chunks: PaperChunk[] = [
      chunkFromParts("C0001", 1, "SEC01", [
        { page: 1, role: "body", text: `评分按式 (5) 与式 (6) 计算，再代入式 (8)；门限见式 (7)。${FILLER}` },
      ]),
      chunkFromParts("C0002", 2, "SEC02", [
        { page: 2, role: "body", text: `本节给出全部计算式。${FILLER.slice(0, 400)}` },
        { page: 2, role: "equation", text: START_NUMBERED },
        { page: 2, role: "equation", text: MIDDLE_NUMBERED },
        { page: 3, role: "equation", text: ARGUMENT_ONLY },
        { page: 3, role: "equation", text: END_NUMBERED },
      ]),
    ];
    for (const entry of sections) {
      entry.charCount = chunks.filter((chunk) => chunk.sectionId === entry.sectionId).reduce((sum, chunk) => sum + chunk.charCount, 0);
    }
    await new PaperStore(projects).saveIngest(projectId, {
      schemaVersion: 1,
      projectId,
      documentId: "paper-equation",
      title: "Synthetic Paper for Equation Location",
      originalFileName: "synthetic.pdf",
      bytes: 1,
      sha256: "b".repeat(64),
      parse: { parserId: "test", parsedAt: "2026-12-17T00:00:00.000Z", durationMs: 1, pageCount: 3, extractionQuality: "good" },
      pages: [1, 2, 3].map((page) => ({ pageId: `P00${page}`, pageNumber: page, text: `page ${page}`, charCount: 6 })),
      sections,
      chunks,
      ingestedAt: "2026-12-17T00:00:00.000Z",
    });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function crossReference(prompt: string): string {
    const start = prompt.indexOf("【跨章节引用材料");
    expect(start, "prompt 缺少跨章节引用材料块").toBeGreaterThanOrEqual(0);
    const rest = prompt.slice(start);
    const next = rest.indexOf("\n【", 1);
    return next === -1 ? rest : rest.slice(0, next);
  }

  it("编号在单元开头 / 中间 / 末尾的公式被其他章节引用 → 公式单元文本都进入跨章材料，ledger 逐项记为已定位", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC01");
    const block = crossReference(context.prompt);
    expect(block).toContain(START_NUMBERED);
    expect(block).toContain(MIDDLE_NUMBERED);
    expect(block).toContain(END_NUMBERED);
    const included = context.ledger!.crossReference.included.filter((item) => item.kind === "equation").map((item) => item.label);
    expect(included).toEqual(["式 (5)", "式 (6)", "式 (8)"]);
    for (const label of included) {
      expect(context.ledger!.crossReference.referenced.find((item) => item.label === label)).toMatchObject({ kind: "equation", found: true });
    }
    // 只摘公式单元本身，不带方法章节正文
    expect(context.prompt).not.toContain("本节给出全部计算式");
  });

  it("反例：紧跟标识符的括号数字不是公式号——式 (7) 定位不到就如实记为未定位，不拿别的公式顶替", async () => {
    const context = await builder.buildSectionContext(projectId, "SEC01");
    const referenced = context.ledger!.crossReference.referenced.find((item) => item.label === "式 (7)");
    expect(referenced).toMatchObject({ kind: "equation", found: false });
    expect(context.ledger!.crossReference.included.some((item) => item.label === "式 (7)")).toBe(false);
    // max(7, d) 所在单元没有被当作「式 (7)」摘进来；f(6) 也没有让「式 (6)」错指到别的单元
    const block = crossReference(context.prompt);
    expect(block).not.toContain(ARGUMENT_ONLY);
    const equationSix = context.ledger!.crossReference.included.find((item) => item.label === "式 (6)");
    expect(equationSix?.chunkId).toBe("C0002");
    expect(block.indexOf(MIDDLE_NUMBERED)).toBeGreaterThan(-1);
  });
});
