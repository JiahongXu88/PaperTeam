import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ReviewPanel } from "../src/components/project/ReviewPanel.js";
import type { ExistingReviewReportView, WorkflowRunView } from "../src/types/api.js";
import type { PaperResponse } from "../src/types/paper.js";
import { renderWithProviders } from "./helpers.js";

/**
 * Review 报告视图的定位标签 / 同根因簇 / 正文覆盖清单（与后端 ReviewReportExporter 同一 schema）：
 * - 卡片显示按原文定位的页码（而非模型自报页码）与「原文定位 / 已校正 / 未核实意见 / 疑似版面残留」标签；
 * - 同根因簇默认折叠、可展开，成员全部可见；筛选把 root 滤掉时成员独立显示，不丢条目；
 * - 正文覆盖按字符呈现，并列出未评估项；不把章节计数当成文本覆盖。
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
    projectId: "p-ground0001",
    documentId: "paper-1",
    title: "合成前端测试论文",
    originalFileName: "paper.pdf",
    bytes: 1,
    sha256: "abc",
    parse: { parserId: "pymupdf", parsedAt: "2026-12-16T00:00:00.000Z", durationMs: 1, pageCount: 20, extractionQuality: "good" },
    pageCount: 20,
    sectionCount: 3,
    chunkCount: 5,
    ingestedAt: "2026-12-16T00:00:00.000Z",
  },
  sections: [
    { sectionId: "SEC02", title: "相关工作", level: 1, pageStart: 5, pageEnd: 9, charCount: 100, source: "toc" },
    { sectionId: "SEC03", title: "实验", level: 1, pageStart: 10, pageEnd: 14, charCount: 100, source: "toc" },
    { sectionId: "SEC04", title: "结论", level: 1, pageStart: 15, pageEnd: 16, charCount: 100, source: "toc" },
  ],
};

const completedRun: WorkflowRunView = {
  runId: "w-g1",
  projectId: "p-ground0001",
  workflowKind: "existing_paper_review",
  status: "completed",
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T01:00:00.000Z",
};

const report: ExistingReviewReportView = {
  schemaVersion: 1,
  kind: "existing_paper_review",
  round: 1,
  generatedAt: "2026-12-16T01:00:00.000Z",
  citationSemanticMode: "off",
  paper: { title: paper.document!.title!, pageCount: 20, sections: 3 },
  review: {
    sectionsReviewed: 3,
    sectionsTotal: 4,
    skippedSections: 1,
    emptySections: 0,
    failedSections: 0,
    findingsTotal: 6,
    bySeverity: { critical: 1, major: 1, minor: 2, info: 1 },
    byCategory: { consistency: 3, academic: 1, style: 2 },
    clusters: { total: 1, duplicateFindings: 2 },
    coverage: {
      reviewableSections: 4,
      reviewed: 3,
      skipped: 1,
      failed: 0,
      complete: true,
      textCoverage: {
        totalTextChars: 20000,
        reviewedChars: 12340,
        skippedChars: 5000,
        failedChars: 2660,
        unreviewed: [
          { sectionId: "SEC02", title: "相关工作", chars: 2660, reason: "review-failed" },
          { sectionId: "SEC04", title: "结论", chars: 5000, reason: "below-min-chars" },
        ],
      },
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
      findingId: "f-unlocated",
      category: "academic",
      severity: "major",
      sectionId: "SEC02",
      page: 7,
      claimText: "原文里找不到的一句足够长的话用来测试未定位标签",
      message: "缺少与 X 的比较",
      status: "open",
      source: "section-review",
      grounding: { quoteLocated: false, pages: [], reportedPage: 7, location: "not-located", pageSource: "none", pageCorrected: false },
    },
    {
      findingId: "f-root",
      category: "consistency",
      severity: "critical",
      sectionId: "SEC03",
      page: 16,
      claimText: "表 1 报告样本量 1000",
      message: "表 1 与正文样本量不一致",
      status: "open",
      source: "section-review",
      grounding: { quoteLocated: true, pages: [15], reportedPage: 16, location: "exact", pageSource: "unit", pageCorrected: true },
      clusterId: "cluster-f-root",
      clusterSize: 3,
    },
    {
      findingId: "f-dup-a",
      category: "consistency",
      severity: "minor",
      sectionId: "SEC03",
      page: 15,
      claimText: "表 1 报告样本量 1000",
      message: "表 1 与正文样本量不一致",
      status: "open",
      source: "section-review",
      grounding: { quoteLocated: true, pages: [15], reportedPage: 15, location: "exact", pageSource: "unit", pageCorrected: false },
      duplicateOf: "f-root",
      clusterId: "cluster-f-root",
    },
    {
      findingId: "f-dup-b",
      category: "consistency",
      severity: "info",
      sectionId: "SEC03",
      page: 15,
      message: "表 1 与正文样本量不一致（再次提醒）",
      status: "open",
      source: "section-review",
      duplicateOf: "f-root",
      clusterId: "cluster-f-root",
    },
    {
      findingId: "f-artifact",
      category: "style",
      severity: "minor",
      sectionId: "SEC04",
      page: 8,
      claimText: "IEEE Transactions on Pattern Analysis",
      message: "正文中出现期刊名",
      status: "open",
      source: "section-review",
      artifactSuspect: true,
      artifactSuspectReason: "removed-header",
      grounding: { quoteLocated: true, pages: [8], reportedPage: 8, location: "exact", pageSource: "unit", pageCorrected: false },
    },
  ],
};

function renderGrounded() {
  vi.mocked(paperApi.getPaper).mockResolvedValue(paper);
  vi.mocked(paperApi.getPaperReviewReport).mockResolvedValue(report);
  vi.mocked(runsApi.listProjectRuns).mockResolvedValue([completedRun]);
  return renderWithProviders(<ReviewPanel projectId="p-ground0001" onOpenTab={() => {}} />);
}

function cardOf(id: string): HTMLElement {
  const cards = screen.getAllByTestId("finding-card");
  const card = cards.find((candidate) => candidate.getAttribute("data-finding-id") === id);
  expect(card, `缺少 finding 卡片 ${id}`).toBeDefined();
  return card!;
}

describe("ReviewPanel 定位标签与同根因簇", () => {
  it("卡片显示按原文定位的页码与标签：原文定位 / 已校正 / 未核实意见 / 疑似版面残留", async () => {
    renderGrounded();
    await screen.findByTestId("review-report");
    const root = cardOf("f-root");
    // 卡片自己的页码徽标（簇成员的徽标嵌套在折叠区内，不算）
    expect(root.querySelector(":scope > .finding-page")).toHaveTextContent("p15");
    expect(root.querySelector(":scope > .finding-page")).toHaveAttribute("title", "第 15 页（原文定位）");
    expect(root).toHaveTextContent("原文定位");
    expect(root).toHaveTextContent("模型自报第 16 页，已按原文校正");
    // 原始自报页码不被丢弃：可追溯
    expect(root).toHaveTextContent("16");
    const unlocated = cardOf("f-unlocated");
    expect(unlocated).toHaveTextContent("仅章节级定位");
    expect(unlocated).toHaveTextContent("引文未在原文定位，属未核实意见");
    const artifact = cardOf("f-artifact");
    expect(artifact).toHaveTextContent("疑似版面残留");
    expect(artifact).toHaveTextContent("页眉");
  });

  it("同根因簇默认折叠、可展开；成员全部可见且标注重复于 root", async () => {
    renderGrounded();
    await screen.findByTestId("review-report");
    const root = cardOf("f-root");
    expect(root).toHaveTextContent("同根因 3 条");
    const cluster = within(root).getByTestId("finding-cluster") as HTMLDetailsElement;
    expect(cluster.open).toBe(false);
    const members = within(cluster).getAllByTestId("finding-card");
    expect(members).toHaveLength(2);
    expect(members.map((member) => member.getAttribute("data-finding-id"))).toEqual(["f-dup-a", "f-dup-b"]);
    for (const member of members) {
      expect(member).toHaveTextContent("重复于 f-root");
    }
    await userEvent.setup().click(within(root).getByText(/重复项/));
    expect(cluster.open).toBe(true);
    // 列表计数不因折叠而少报
    expect(screen.getByText(/共 5 条/)).toBeInTheDocument();
  });

  it("筛选把 root 滤掉时，成员独立显示（不随 root 消失）", async () => {
    renderGrounded();
    await screen.findByTestId("review-report");
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /^提示/ }));
    const cards = screen.getAllByTestId("finding-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute("data-finding-id")).toBe("f-dup-b");
    expect(cards[0]).toHaveTextContent("重复于 f-root");
  });
});

describe("ReviewPanel 正文覆盖清单", () => {
  it("按字符呈现正文覆盖、未审阅清单与未评估项；不把章节计数当成文本覆盖", async () => {
    renderGrounded();
    const reportBlock = await screen.findByTestId("review-report");
    const coverage = within(reportBlock).getByTestId("review-text-coverage");
    expect(coverage).toHaveTextContent("正文覆盖：已审阅 12340 / 20000 字（62%）");
    expect(coverage).toHaveTextContent("审阅失败 2660 字");
    expect(coverage).toHaveTextContent("低于最小镇字符数 5000 字");
    expect(coverage).toHaveTextContent("相关工作");
    expect(coverage).toHaveTextContent("图表等视觉内容未评估");
    expect(coverage).toHaveTextContent("引用语义核验未开启");
    expect(coverage).toHaveTextContent("未接入研究证据");
    expect(coverage).toHaveTextContent("不等于文本覆盖");
    // 章节进度环仍是章节口径（旧字段），与文本覆盖分开表述
    expect(within(reportBlock).getByRole("img", { name: "章节完成 3 / 4" })).toBeInTheDocument();
  });

  it("旧报告（无 coverage 新字段）不显示正文覆盖块，也不报错", async () => {
    vi.mocked(paperApi.getPaper).mockResolvedValue(paper);
    vi.mocked(paperApi.getPaperReviewReport).mockResolvedValue({
      ...report,
      review: { ...report.review, coverage: undefined, clusters: undefined },
      findings: report.findings.map((finding) => ({
        findingId: finding.findingId,
        category: finding.category,
        severity: finding.severity,
        sectionId: finding.sectionId,
        page: finding.page,
        message: finding.message,
        status: "open",
        source: "section-review",
      })),
    });
    vi.mocked(runsApi.listProjectRuns).mockResolvedValue([completedRun]);
    renderWithProviders(<ReviewPanel projectId="p-ground0001" onOpenTab={() => {}} />);
    const reportBlock = await screen.findByTestId("review-report");
    expect(within(reportBlock).queryByTestId("review-text-coverage")).toBeNull();
    expect(screen.getAllByTestId("finding-card")).toHaveLength(5);
    expect(screen.queryByText(/原文定位/)).toBeNull();
  });
});
