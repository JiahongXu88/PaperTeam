/**
 * ReviewReportExporter：finding 定位标签 / 版面残留 / 同根因簇折叠（成员全部可见）/
 * 正文覆盖清单与能力边界的渲染；以及旧报告 JSON（无新字段）仍可渲染。
 */

import { describe, expect, it } from "vitest";

import { ReviewReportExporter, type ReviewExportInput } from "../../src/review/ReviewReportExporter.js";
import type { ReviewFinding } from "../../src/review/finding.js";

const NOW = "2026-12-16T00:00:00.000Z";

function finding(id: string, overrides: Partial<ReviewFinding>): ReviewFinding {
  return {
    findingId: id,
    category: "consistency",
    severity: "minor",
    sectionId: "SEC03",
    message: "表 1 与正文样本量不一致",
    status: "open",
    source: "section-review",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as ReviewFinding;
}

const ROOT_MESSAGE = "表 1 与正文样本量不一致";
const findings: ReviewFinding[] = [
  finding("f-root", {
    severity: "critical",
    page: 16,
    claimText: "表 1 报告样本量 1000",
    clusterId: "cluster-f-root",
    clusterSize: 3,
    grounding: { quoteLocated: true, pages: [15], reportedPage: 16, location: "exact", pageSource: "unit", pageCorrected: true },
  }),
  finding("f-dup-a", {
    severity: "minor",
    page: 15,
    duplicateOf: "f-root",
    clusterId: "cluster-f-root",
    grounding: { quoteLocated: true, pages: [15], reportedPage: 15, location: "exact", pageSource: "unit", pageCorrected: false },
  }),
  finding("f-dup-b", {
    severity: "info",
    page: 15,
    message: `${ROOT_MESSAGE}（再次提醒）`,
    duplicateOf: "f-root",
    clusterId: "cluster-f-root",
    grounding: { quoteLocated: true, pages: [15], reportedPage: 15, location: "exact", pageSource: "unit", pageCorrected: false },
  }),
  finding("f-unlocated", {
    category: "academic",
    severity: "major",
    sectionId: "SEC02",
    page: 7,
    claimText: "原文里找不到的一句足够长的话用来测试未定位标签",
    message: "缺少与 X 的比较",
    grounding: { quoteLocated: false, pages: [], reportedPage: 7, location: "not-located", pageSource: "none", pageCorrected: false },
  }),
  finding("f-artifact", {
    sectionId: "SEC04",
    page: 8,
    claimText: "IEEE Transactions on Pattern Analysis",
    message: "正文中出现期刊名",
    artifactSuspect: true,
    artifactSuspectReason: "removed-header",
    artifactSuspectDetail: 'header p4："IEEE Transactions on Pattern Analysis"',
    grounding: { quoteLocated: true, pages: [8], reportedPage: 8, location: "exact", pageSource: "unit", pageCorrected: false },
  }),
  finding("f-legacy", { sectionId: "SEC02", page: 3, message: "相关工作覆盖不足" }),
];

function exportInput(overrides: Partial<ReviewExportInput> = {}): ReviewExportInput {
  return {
    report: {
      round: 1,
      generatedAt: NOW,
      paper: { title: "合成导出测试论文", pageCount: 20, sections: 4 },
      review: {
        sectionsReviewed: 3,
        sectionsTotal: 4,
        skippedSections: 1,
        failedSections: 0,
        findingsTotal: findings.length,
        bySeverity: { critical: 1, major: 1, minor: 2, info: 1 },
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
      citationIntegrity: {},
      findings,
    },
    project: { title: "合成导出测试论文" },
    document: {
      originalFileName: "synthetic.pdf",
      pageCount: 20,
      parse: { parserId: "pymupdf", durationMs: 10, extractionQuality: "good", parsedAt: NOW },
      sections: [
        { sectionId: "SEC02", title: "相关工作" },
        { sectionId: "SEC03", title: "实验" },
        { sectionId: "SEC04", title: "结论" },
      ],
    },
    references: [],
    metadataRecords: [],
    claims: [],
    calloutCount: 0,
    citationSemanticMode: "off",
    gate: null,
    ...overrides,
  };
}

describe("ReviewReportExporter：finding 定位标签与同根因簇", () => {
  const exporter = new ReviewReportExporter();

  it("原文定位页 + 模型自报页校正；未定位 → 仅章节级 + 未核实意见", () => {
    const { markdown } = exporter.export(exportInput());
    expect(markdown).toContain("第 15 页（原文定位）");
    expect(markdown).toContain("模型自报第 16 页，已按原文校正");
    expect(markdown).toContain("仅章节级定位");
    expect(markdown).toContain("引文未在原文定位，属未核实意见");
  });

  it("版面残留嫌疑只打标签（疑似版面残留 + 命中已移除的页眉）", () => {
    const { markdown } = exporter.export(exportInput());
    expect(markdown).toContain("疑似版面残留");
    expect(markdown).toContain("已移除的页眉");
    // 该 finding 仍然出现在报告里
    expect(markdown).toContain("正文中出现期刊名");
  });

  it("同根因簇：root 行标注「同根因 N 条」，成员折叠在 root 下且全部可见；不按严重度丢成员", () => {
    const { markdown } = exporter.export(exportInput());
    expect(markdown).toContain("同根因 3 条");
    // 两个成员都在 root 下逐条可见（含各自的严重度标签）
    const dupLines = markdown.split("\n").filter((line) => line.includes("重复项"));
    expect(dupLines).toHaveLength(2);
    expect(dupLines.some((line) => line.includes("f-dup-a"))).toBe(true);
    expect(dupLines.some((line) => line.includes("f-dup-b"))).toBe(true);
    // 成员不再作为独立条目重复出现（root 所在 severity 段只列一次 headline）
    expect(markdown.match(/表 1 与正文样本量不一致/g)?.length).toBeGreaterThanOrEqual(3);
    // 簇按成员最高严重度展示（critical），不被折叠进低严重度段
    const criticalSection = markdown.slice(markdown.indexOf("### 严重（Critical）"), markdown.indexOf("### 主要（Major）"));
    expect(criticalSection).toContain("同根因 3 条");
    expect(criticalSection).toContain("f-dup-b");
  });

  it("旧报告（无 grounding / 簇字段）按原样渲染页码与章节", () => {
    const legacy = exportInput();
    const { markdown } = exporter.export({
      ...legacy,
      report: {
        ...legacy.report,
        review: { ...legacy.report.review, coverage: undefined, bySeverity: { minor: 1 } },
        findings: [finding("f-legacy", { sectionId: "SEC02", page: 3, message: "相关工作覆盖不足" })],
      },
    });
    expect(markdown).toContain("第 3 页（相关工作）｜一致性");
    expect(markdown).not.toContain("原文定位");
    expect(markdown).not.toContain("同根因");
  });
});

describe("ReviewReportExporter：正文覆盖清单与能力边界", () => {
  const exporter = new ReviewReportExporter();

  it("渲染字符覆盖（已审阅 / 跳过 / 失败 / 未审阅清单与原因）、未评估项与本次 run 的能力边界", () => {
    const { markdown } = exporter.export(exportInput());
    expect(markdown).toContain("## 正文覆盖与能力边界");
    expect(markdown).toContain("正文覆盖：已审阅 12340 / 20000 字（62%）");
    expect(markdown).toContain("跳过 5000 字");
    expect(markdown).toContain("失败 2660 字");
    expect(markdown).toContain("SEC02 相关工作：2660 字");
    expect(markdown).toContain("审阅失败");
    expect(markdown).toContain("SEC04 结论：5000 字");
    expect(markdown).toContain("低于最小镇字符数");
    expect(markdown).toContain("未评估：图表等视觉内容");
    expect(markdown).toContain("引用语义核验：未开启");
    expect(markdown).toContain("研究证据：未接入");
    expect(markdown).toContain("视觉内容：未评估");
    // 章节计数 / 解析质量不等于文本覆盖
    expect(markdown).toContain("不等于文本覆盖");
  });

  it("旧报告没有 textCoverage / notEvaluated / capabilityBoundary：如实说明未记录，不假装全覆盖", () => {
    const legacy = exportInput();
    const { markdown } = exporter.export({
      ...legacy,
      citationSemanticMode: undefined,
      report: {
        ...legacy.report,
        review: { ...legacy.report.review, coverage: undefined },
      },
    });
    expect(markdown).toContain("该报告未记录正文覆盖清单");
    expect(markdown).not.toContain("正文覆盖：已审阅");
    // 能力边界仍按已知事实渲染（旧报告无模式字段 → 语义核验按 full 解释，不臆断 off）
    expect(markdown).toContain("引用语义核验：完整核验（full；");
  });

  it("部分字段缺失的半新报告：有 textCoverage 但无 capabilityBoundary 也能渲染", () => {
    const legacy = exportInput();
    const coverage = { ...legacy.report.review.coverage!, capabilityBoundary: undefined, notEvaluated: undefined };
    const { markdown } = exporter.export({
      ...legacy,
      report: { ...legacy.report, review: { ...legacy.report.review, coverage } },
    });
    expect(markdown).toContain("正文覆盖：已审阅 12340 / 20000 字");
    expect(markdown).toContain("图表等视觉内容");
  });
});
