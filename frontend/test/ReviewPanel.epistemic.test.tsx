import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

import { ReviewPanel } from "../src/components/project/ReviewPanel.js";
import type { ExistingReviewReportView, WorkflowRunView } from "../src/types/api.js";
import type { PaperResponse } from "../src/types/paper.js";
import { renderWithProviders } from "./helpers.js";

/**
 * 待视觉核查的条目（文本层审稿对版式 / 公式 / 图表呈现效果的判断；与后端 ReviewReportExporter 同一 schema）：
 * - 卡片带「待视觉核查（未确认）」标签，意见本身、严重度徽标照常呈现（只加标签，不删条目）；
 * - 与版式无关的意见不带标签；严重度计数不因标签变化。
 */

vi.mock("../src/api/paper.js", () => ({
  getPaper: vi.fn(),
  getPaperReviewReport: vi.fn(),
  exportReviewReport: vi.fn(),
}));

vi.mock("../src/api/runs.js", () => ({
  listProjectRuns: vi.fn(),
  createWorkflowRun: vi.fn(),
}));

vi.mock("../src/api/externalInstructions.js", () => ({
  listExternalInstructions: vi.fn(async () => ({ instructions: [], sectionOptions: [] })),
  addExternalInstruction: vi.fn(),
  deleteExternalInstruction: vi.fn(),
  getRevisionPlan: vi.fn(async () => ({ round: null, plan: null })),
}));

vi.mock("../src/api/runtime.js", () => ({
  getRuntimeStatus: vi.fn(async () => ({
    backend: { ok: true },
    runtime: { provider: "pi", phase: "healthy", version: "0.84.4", detail: "ok", latencyMs: 1 },
    model: { phase: "configured", providers: ["zai"], detail: "ok" },
    agents: { roles: [] },
    sessions: { activeRuns: 0, managedSessions: 0 },
  })),
}));

const paperApi = await import("../src/api/paper.js");
const runsApi = await import("../src/api/runs.js");

const paper: PaperResponse = {
  document: {
    projectId: "p-epistemic01",
    documentId: "paper-1",
    title: "合成前端测试论文",
    originalFileName: "paper.pdf",
    bytes: 1,
    sha256: "abc",
    parse: { parserId: "pymupdf", parsedAt: "2026-12-17T00:00:00.000Z", durationMs: 1, pageCount: 12, extractionQuality: "good" },
    pageCount: 12,
    sectionCount: 2,
    chunkCount: 4,
    ingestedAt: "2026-12-17T00:00:00.000Z",
  },
  sections: [
    { sectionId: "SEC02", title: "相关工作", level: 1, pageStart: 1, pageEnd: 4, charCount: 100, source: "toc" },
    { sectionId: "SEC03", title: "方法", level: 1, pageStart: 5, pageEnd: 8, charCount: 100, source: "toc" },
  ],
};

const completedRun: WorkflowRunView = {
  runId: "w-epi1",
  projectId: "p-epistemic01",
  workflowKind: "existing_paper_review",
  status: "completed",
  createdAt: "2026-12-17T00:00:00.000Z",
  updatedAt: "2026-12-17T01:00:00.000Z",
};

const FORMULA_MESSAGE = "式(2)排版错乱：分子与分母被拆到两行，读者只能推测它的定义。";
const NOTATION_MESSAGE = "数据集名称在本节写作 LaTeX 形式「K^{3}-Set」，其他章节写作「K3-Set」，排版不统一。";
const PLAIN_MESSAGE = "缺少与基线方法的比较";

const report: ExistingReviewReportView = {
  schemaVersion: 1,
  kind: "existing_paper_review",
  round: 1,
  generatedAt: "2026-12-17T01:00:00.000Z",
  citationSemanticMode: "off",
  paper: { title: paper.document!.title!, pageCount: 12, sections: 2 },
  review: {
    sectionsReviewed: 2,
    sectionsTotal: 2,
    findingsTotal: 3,
    bySeverity: { critical: 0, major: 2, minor: 1, info: 0 },
    byCategory: { style: 2, academic: 1 },
    coverage: {
      reviewableSections: 2,
      reviewed: 2,
      skipped: 0,
      failed: 0,
      complete: true,
      textCoverage: { totalTextChars: 2000, reviewedChars: 2000, skippedChars: 0, failedChars: 0, unreviewed: [] },
      notEvaluated: ["visual-content"],
      capabilityBoundary: {
        citationSemanticVerification: "off",
        researchEvidenceConnected: false,
        visualContentEvaluated: false,
      },
    },
  },
  citationIntegrity: { probableFabrications: [] },
  findings: [
    {
      findingId: "f-visual-formula",
      category: "style",
      severity: "major",
      sectionId: "SEC03",
      page: 6,
      claimText: "r_{ij} = max(1, b_{ij})",
      message: FORMULA_MESSAGE,
      status: "open",
      source: "section-review",
      visualCheckPending: true,
      visualCheckBasis: ["layout-claim", "math-linearized"],
      grounding: { quoteLocated: true, pages: [6], reportedPage: 6, location: "exact", pageSource: "unit", pageCorrected: false },
    },
    {
      findingId: "f-visual-notation",
      category: "style",
      severity: "minor",
      sectionId: "SEC03",
      page: 7,
      claimText: "K^{3}-Set",
      message: NOTATION_MESSAGE,
      status: "open",
      source: "section-review",
      visualCheckPending: true,
      visualCheckBasis: ["layout-claim", "math-linearized", "parser-script-notation"],
      grounding: { quoteLocated: true, pages: [7], reportedPage: 7, location: "exact", pageSource: "unit", pageCorrected: false },
    },
    {
      findingId: "f-plain",
      category: "academic",
      severity: "major",
      sectionId: "SEC02",
      page: 2,
      message: PLAIN_MESSAGE,
      status: "open",
      source: "section-review",
      grounding: { quoteLocated: false, pages: [], reportedPage: 2, location: "section-level", pageSource: "none", pageCorrected: false },
    },
  ],
};

function renderReport() {
  vi.mocked(paperApi.getPaper).mockResolvedValue(paper);
  vi.mocked(paperApi.getPaperReviewReport).mockResolvedValue(report);
  vi.mocked(runsApi.listProjectRuns).mockResolvedValue([completedRun]);
  return renderWithProviders(<ReviewPanel projectId="p-epistemic01" onOpenTab={() => {}} />);
}

function cardOf(id: string): HTMLElement {
  const cards = screen.getAllByTestId("finding-card");
  const card = cards.find((candidate) => candidate.getAttribute("data-finding-id") === id);
  expect(card, `缺少 finding 卡片 ${id}`).toBeDefined();
  return card!;
}

describe("ReviewPanel 待视觉核查标签", () => {
  it("版式 / 渲染判断的卡片带「待视觉核查（未确认）」标签，意见与严重度徽标照常呈现", async () => {
    renderReport();
    await screen.findByTestId("review-report");
    const formula = cardOf("f-visual-formula");
    expect(formula).toHaveTextContent("待视觉核查（未确认");
    expect(formula).toHaveTextContent(FORMULA_MESSAGE);
    expect(formula).toHaveAttribute("data-visual-check-pending", "true");
    // 严重度徽标不被标签替换（模型自评严重度原样保留）
    expect(within(formula).getByText("主要")).toBeInTheDocument();
    const notation = cardOf("f-visual-notation");
    expect(notation).toHaveTextContent("待视觉核查（未确认");
    expect(notation).toHaveAttribute("data-visual-check-pending", "true");
  });

  it("解析器的上下标标记被当成 LaTeX 残留：标签点明标记来自解析器", async () => {
    renderReport();
    await screen.findByTestId("review-report");
    expect(cardOf("f-visual-notation")).toHaveTextContent("解析器给上下标加的标记");
    expect(cardOf("f-visual-formula")).not.toHaveTextContent("解析器给上下标加的标记");
  });

  it("与版式无关的意见不带标签；严重度计数不因标签变化", async () => {
    renderReport();
    const reportBlock = await screen.findByTestId("review-report");
    const plain = cardOf("f-plain");
    expect(plain).not.toHaveTextContent("待视觉核查");
    expect(plain).not.toHaveAttribute("data-visual-check-pending");
    expect(within(reportBlock).getByText(/共 3 条/)).toBeInTheDocument();
  });
});
