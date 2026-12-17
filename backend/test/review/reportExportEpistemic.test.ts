/**
 * ReviewReportExporter：待视觉核查的条目（文本层审稿对版式 / 渲染的判断）在 Markdown 里的呈现——
 * 逐条标签（未确认 + 需对照 PDF 目视核查）、严重度段内的条数、未解决问题清单；
 * 旧报告 JSON（没有标记字段）不出现这些字样。合成意见文本。
 */

import { describe, expect, it } from "vitest";

import { ReviewReportExporter, type ReviewExportInput } from "../../src/review/ReviewReportExporter.js";
import { assessFindings } from "../../src/review/findingEpistemic.js";
import { createFinding, type ReviewFinding } from "../../src/review/finding.js";

const NOW = "2026-12-17T00:00:00.000Z";
const FORMULA_MESSAGE = "式(2)排版错乱：分子与分母被拆到两行，读者只能推测它的定义。";
const NOTATION_MESSAGE = "数据集名称在本节写作 LaTeX 形式「K^{3}-Set」，其他章节写作「K3-Set」，排版不统一。";
const PLAIN_MESSAGE = "缺少与基线方法的比较";

function raw(id: string, message: string, overrides: Partial<Parameters<typeof createFinding>[0]> = {}): ReviewFinding {
  return createFinding({ findingId: id, category: "style", severity: "minor", message, source: "section-review", now: NOW, sectionId: "SEC03", ...overrides });
}

/** 与聚合阶段同一入口：守卫标注后的 findings */
const findings: ReviewFinding[] = assessFindings([
  raw("f-visual-1", FORMULA_MESSAGE, { severity: "major", page: 10, claimText: "r_{ij} = max(1, b_{ij})" }),
  raw("f-visual-2", NOTATION_MESSAGE, { claimText: "K^{3}-Set" }),
  raw("f-plain", PLAIN_MESSAGE, { category: "academic", severity: "major" }),
]);

function exportInput(list: ReviewFinding[] = findings): ReviewExportInput {
  return {
    report: {
      round: 1,
      generatedAt: NOW,
      paper: { title: "合成导出测试论文", pageCount: 20, sections: 3 },
      review: {
        sectionsReviewed: 3,
        sectionsTotal: 3,
        findingsTotal: list.length,
        bySeverity: { critical: 0, major: 2, minor: 1, info: 0 },
        coverage: {
          reviewableSections: 3,
          reviewed: 3,
          skipped: 0,
          failed: 0,
          complete: true,
          notEvaluated: ["visual-content"],
          capabilityBoundary: { citationSemanticVerification: "off", researchEvidenceConnected: false, visualContentEvaluated: false },
        },
      },
      citationIntegrity: {},
      findings: list,
    },
    project: { title: "合成导出测试论文" },
    document: {
      originalFileName: "synthetic.pdf",
      pageCount: 20,
      parse: { parserId: "pymupdf", durationMs: 10, extractionQuality: "good", parsedAt: NOW },
      sections: [{ sectionId: "SEC03", title: "方法" }],
    },
    references: [],
    metadataRecords: [],
    claims: [],
    calloutCount: 0,
    citationSemanticMode: "off",
    gate: null,
  };
}

describe("ReviewReportExporter：待视觉核查的条目", () => {
  const exporter = new ReviewReportExporter();
  const { markdown } = exporter.export(exportInput());

  it("逐条标签：未确认的问题 + 需对照 PDF 目视核查；条目本身仍然完整呈现", () => {
    expect(markdown).toContain(FORMULA_MESSAGE);
    expect(markdown).toContain("待视觉核查");
    expect(markdown).toContain("未经确认");
    expect(markdown).toContain("对照 PDF");
    // 公式转写：点明线性转写
    expect(markdown).toContain("公式在文本层是线性转写的");
    // 解析器上下标标记：点明来源
    expect(markdown).toContain("解析器给上下标加的标记");
    // 标记只加标签：严重度与条数不变
    expect(markdown).toContain("审阅发现（findings）：3 条（严重 0 / 主要 2 / 次要 1 / 提示 0）");
  });

  it("严重度段标题标出其中待视觉核查的条数；未解决问题清单列出待核查条数", () => {
    expect(markdown).toContain("主要（Major）（2 条，其中 1 条待视觉核查）");
    expect(markdown).toContain("次要（Minor）（1 条，其中 1 条待视觉核查）");
    expect(markdown).toContain("待视觉核查的版式 / 渲染类意见：2 条");
    // 总体摘要：结论状态一行（只列非零项）
    expect(markdown).toContain("- 结论状态：待视觉核查 2 条（主要 1 / 次要 1；依据只有 PDF 文本层，未经确认）\n");
  });

  it("与版式无关的意见不带标签", () => {
    const plainBlock = markdown.slice(markdown.indexOf(PLAIN_MESSAGE) - 200, markdown.indexOf(PLAIN_MESSAGE) + 80);
    const labels = plainBlock.split("\n").filter((line) => line.includes("待视觉核查"));
    expect(labels.some((line) => line.includes(PLAIN_MESSAGE))).toBe(false);
    expect(findings[2]!.visualCheckPending).toBeUndefined();
  });

  it("旧报告（没有标记字段）不出现待视觉核查字样", () => {
    const legacy = exporter.export(
      exportInput([
        raw("f-legacy-1", FORMULA_MESSAGE, { severity: "major" }),
        raw("f-legacy-2", PLAIN_MESSAGE, { category: "academic", severity: "major" }),
      ]),
    );
    expect(legacy.markdown).toContain("主要（Major）（2 条）");
    expect(legacy.markdown).not.toContain("待视觉核查");
    expect(legacy.markdown).not.toContain("结论状态");
  });
});

describe("ReviewReportExporter：审稿方声明未能核验的意见与证据缺口", () => {
  const exporter = new ReviewReportExporter();
  const DECLARED_MESSAGE = "附录里是否给出了失败案例的完整结果？【局部无法验证】";
  const GAP_MESSAGE = "摘要声称的适用范围超出实验覆盖。";
  const { markdown } = exporter.export(
    exportInput(
      assessFindings([
        raw("f-declared", DECLARED_MESSAGE, { category: "academic", severity: "minor" }),
        raw("f-gap", GAP_MESSAGE, {
          category: "academic",
          severity: "major",
          source: "fullpaper-review",
          evidenceGap: "缺少低召回场景下的对照实验",
        }),
      ]),
    ),
  );

  it("总体摘要写明结论状态：声明未能核验 / 证据缺口的条数（没有待视觉核查的条目时不写那一项）", () => {
    expect(markdown).toContain(
      "- 结论状态：审稿方声明局部无法验证 1 条（材料不在审稿上下文里，未经核验） · 带证据缺口说明 1 条\n",
    );
    expect(markdown).not.toContain("待视觉核查");
  });

  it("逐条：声明未能核验的意见带标签；证据缺口单列一行，紧跟在对应意见的问题行之后", () => {
    expect(markdown).toContain("  - 问题：附录里是否给出了失败案例的完整结果？【局部无法验证】\n  - 标签：审稿方声明局部无法验证（待核对）：");
    expect(markdown).toContain("  - 问题：摘要声称的适用范围超出实验覆盖。\n  - 证据缺口：缺少低召回场景下的对照实验\n");
  });

  it("未解决问题清单列出声明未能核验的条数", () => {
    expect(markdown).toContain("- 审稿方声明局部无法验证的意见：1 条（");
  });

  it("旧报告（没有这些标记）不出现结论状态行、标签与证据缺口行", () => {
    const legacy = exporter.export(exportInput([raw("f-legacy", PLAIN_MESSAGE, { category: "academic", severity: "major" })]));
    expect(legacy.markdown).not.toContain("结论状态");
    expect(legacy.markdown).not.toContain("证据缺口：");
    expect(legacy.markdown).not.toContain("声明局部无法验证");
  });

  it("同根因簇的成员行同样标出声明未能核验，并保留引文与证据缺口", () => {
    const root = assessFindings([raw("f-cluster-root", DECLARED_MESSAGE, { category: "academic", severity: "minor" })])[0]!;
    const member = {
      ...assessFindings([raw("f-cluster-member", DECLARED_MESSAGE, { category: "academic", severity: "major", page: 12 })])[0]!,
      claimText: "补充材料见附录",
      evidenceGap: "缺少失败案例的逐例结果",
      clusterId: "cluster-f-cluster-root",
      duplicateOf: "f-cluster-root",
    };
    const clustered = exporter.export(exportInput([{ ...root, clusterId: "cluster-f-cluster-root", clusterSize: 2 }, member]));
    expect(clustered.markdown).toContain("主要（Major）（1 条，含 1 组同根因）");
    expect(clustered.markdown).toContain("    - 重复项 f-cluster-member｜主要（Major）｜第 12 页｜审稿方声明局部无法验证（待核对）\n      问题：");
    expect(clustered.markdown).toContain("      相关论断：「补充材料见附录」\n      证据缺口：缺少失败案例的逐例结果\n");
  });
});
