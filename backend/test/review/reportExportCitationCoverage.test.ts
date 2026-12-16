/**
 * Review Markdown 导出——引用真实性状态 / 检索覆盖文案（Module D）。
 *
 * 「未核验（检索不完整 / 查询不充分）」「元数据不一致（列出字段）」「经完整查询无匹配（列出回答的来源）」
 * 必须在报告里可区分；旧记录（无 lookupCoverage）保持原文案。
 */

import { describe, expect, it } from "vitest";

import { ReviewReportExporter, type ReviewExportInput } from "../../src/review/ReviewReportExporter.js";
import type { CitationVerificationRecord, ReferenceEntry } from "../../src/citation/integrity.js";

const NOW = "2026-12-16T00:00:00.000Z";

function reference(referenceId: string, number: number, title: string): ReferenceEntry {
  return {
    referenceId,
    number,
    rawText: `[${number}] ${title}`,
    title,
    authors: ["A. Author"],
    year: 2024,
    page: 17,
    sectionId: "SEC26",
    fingerprint: `fp-${referenceId}`,
  };
}

function record(referenceId: string, overrides: Partial<CitationVerificationRecord>): CitationVerificationRecord {
  return {
    referenceId,
    status: "NOT_FOUND",
    probableFabrication: false,
    attempts: [],
    checkedAt: NOW,
    fingerprint: `fp-${referenceId}`,
    algorithmVersion: "v5.n3",
    ...overrides,
  };
}

const COMPLETE = {
  outcome: "complete_no_match" as const,
  notFoundProviders: 4,
  erroredProviders: 0,
  note: "Crossref、OpenAlex、Semantic Scholar、arXiv 均已完成检索并回答无匹配。",
};
const PARTIAL = {
  outcome: "partial_no_match" as const,
  notFoundProviders: 2,
  erroredProviders: 2,
  note: "Crossref、OpenAlex 回答无匹配；Semantic Scholar、arXiv 查询失败（检索不完整）。",
};
const DEGRADED = {
  outcome: "query_degraded" as const,
  notFoundProviders: 2,
  erroredProviders: 2,
  note: "查询不充分（标题疑似出版项而非题名）。",
};
const NO_ANSWER = {
  outcome: "no_answer" as const,
  notFoundProviders: 0,
  erroredProviders: 4,
  note: "Crossref、OpenAlex、Semantic Scholar、arXiv 均查询失败，没有任何来源给出结论。",
};

function exportInput(metadataRecords: CitationVerificationRecord[]): ReviewExportInput {
  return {
    report: {
      round: 1,
      generatedAt: NOW,
      paper: { title: "多目标跟踪中的遮挡恢复研究", pageCount: 18, sections: 9 },
      review: { sectionsReviewed: 9, sectionsTotal: 9, findingsTotal: 0 },
      citationIntegrity: { metadataByStatus: { VERIFIED: 0, METADATA_MISMATCH: 1, NOT_FOUND: 3, PROVIDER_ERROR: 1, UNRESOLVED: 1 } },
      findings: [],
    },
    project: { title: "多目标跟踪中的遮挡恢复研究" },
    document: null,
    references: [
      reference("R004", 4, "A progressive uncertainty suppression framework"),
      reference("R007", 7, "基于状态预测和运动结构的在线多目标跟踪"),
      reference("R009", 9, "On implementing 2D rectangular assignment algorithms"),
      reference("R010", 10, "BDD100K: A Diverse Driving Dataset"),
      reference("R011", 11, "Scalability in Perception for Autonomous Driving"),
      reference("R013", 13, "HOTA: A Higher Order Metric"),
    ],
    metadataRecords,
    claims: [],
    calloutCount: 3,
    run: null,
    gate: null,
  };
}

describe("ReviewReportExporter：引用真实性状态与检索覆盖文案", () => {
  const exporter = new ReviewReportExporter();

  it("经完整查询无匹配：状态文案点明「完整」，并逐个列出回答无匹配的来源", () => {
    const { markdown } = exporter.export(
      exportInput([
        record("R009", { status: "NOT_FOUND", lookupCoverage: COMPLETE }),
      ]),
    );
    expect(markdown).toContain("经完整查询无匹配");
    expect(markdown).toContain("Crossref、OpenAlex、Semantic Scholar、arXiv");
  });

  it("部分来源未回答：不算「经完整查询」，回答与失败的来源分别列出", () => {
    const { markdown } = exporter.export(
      exportInput([
        record("R010", { status: "NOT_FOUND", lookupCoverage: PARTIAL }),
      ]),
    );
    expect(markdown).toContain("无匹配（部分来源未回答）");
    expect(markdown).not.toContain("经完整查询无匹配");
    expect(markdown).toContain("Crossref、OpenAlex 回答无匹配；Semantic Scholar、arXiv 查询失败");
  });

  it("未核验：查询不充分 / 检索不完整各自点明原因，不写成「未找到」", () => {
    const { markdown } = exporter.export(
      exportInput([
        record("R007", { status: "UNRESOLVED", error: "查询不充分", lookupCoverage: DEGRADED }),
        record("R011", { status: "PROVIDER_ERROR", error: "timeout", lookupCoverage: NO_ANSWER }),
      ]),
    );
    expect(markdown).toContain("未核验（查询不充分）");
    expect(markdown).toContain("未核验（检索不完整）");
    const block = markdown.slice(markdown.indexOf("#### [7]"), markdown.indexOf("#### [11]"));
    expect(block).toContain("查询不充分（标题疑似出版项而非题名）");
    expect(block).not.toContain("未找到");
  });

  it("元数据不一致：列出不一致的字段；说明文字点明真实性核验不代表语义上支持论断", () => {
    const { markdown } = exporter.export(
      exportInput([
        record("R004", {
          status: "METADATA_MISMATCH",
          canonical: {
            provider: "crossref",
            recordId: "10.1016/j.imavis.2026.106254",
            title: "BusTrack-RST: A progressive uncertainty suppression framework",
            year: 2027,
            doi: "10.1016/j.imavis.2026.106254",
            retrievedAt: NOW,
          },
          mismatches: [{ field: "title", expected: "A progressive uncertainty suppression framework", actual: "BusTrack-RST: A progressive uncertainty suppression framework" }],
        }),
      ]),
    );
    expect(markdown).toContain("元数据不一致");
    expect(markdown).toContain("字段差异：title：文中 A progressive uncertainty suppression framework");
    expect(markdown).toContain("不代表该引用在语义上支持正文论断");
  });

  it("旧记录（无 lookupCoverage）保持原文案：未找到 / 核验暂未完成", () => {
    const { markdown } = exporter.export(
      exportInput([
        record("R009", { status: "NOT_FOUND" }),
        record("R011", { status: "PROVIDER_ERROR", error: "timeout" }),
      ]),
    );
    expect(markdown).toContain("状态：❌ 未找到");
    expect(markdown).toContain("状态：⚡ 核验暂未完成");
    expect(markdown).not.toContain("经完整查询无匹配");
  });
});
