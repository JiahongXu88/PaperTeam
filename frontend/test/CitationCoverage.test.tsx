import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

import { CitationsPanel } from "../src/components/project/CitationsPanel.js";
import type { IntegrityReportView, MetadataRecordView } from "../src/types/paper.js";
import { renderWithProviders } from "./helpers.js";

/**
 * 引用真实性状态文案（Module D）：按后端 status + lookupCoverage 区分
 * 「未核验（检索不完整 / 查询不充分）」「元数据不一致（列出字段）」「经完整查询无匹配（列出回答的来源）」；
 * 前端只消费后端结论，不对任何文献做特判。
 */

vi.mock("../src/api/paper.js", () => ({
  getPaper: vi.fn(),
  uploadPaperPdf: vi.fn(),
  listCitations: vi.fn(),
  extractCitations: vi.fn(),
  verifyMetadata: vi.fn(),
  verifyClaims: vi.fn(),
  getCitationIntegrity: vi.fn(),
  getMetadataRecords: vi.fn(),
  getClaimRecords: vi.fn(),
  exportReviewReport: vi.fn(),
}));

const { listCitations, getCitationIntegrity, getMetadataRecords, getClaimRecords } = await import("../src/api/paper.js");

function report(byStatus: Partial<Record<string, number>>): IntegrityReportView {
  return {
    metadataByStatus: { VERIFIED: 0, METADATA_MISMATCH: 1, AMBIGUOUS: 0, NOT_FOUND: 2, PROVIDER_ERROR: 1, UNRESOLVED: 1, ...byStatus },
    probableFabrications: [],
    semantic: {
      total: 0,
      byVerdict: { SUPPORTED: 0, PARTIALLY_SUPPORTED: 0, UNSUPPORTED: 0, CONTRADICTED: 0, INSUFFICIENT_EVIDENCE: 0, SKIPPED: 0, NO_CONTRADICTION_DETECTED: 0 },
      gate: { probableFabricated: 0, notFoundObligatory: 0, unsupportedCritical: 0, mismatchCritical: 0, insufficientEvidence: 0 },
    },
  };
}

const REFERENCES = [
  { referenceId: "R004", number: 4, rawText: "[4] Wenjing Gao and Nan Zou. A progressive uncertainty suppression framework.", title: "A progressive uncertainty suppression framework", authors: ["Wenjing Gao"], year: 2027, page: 17 },
  { referenceId: "R007", number: 7, rawText: "[7] 刘玉杰，窦长红. 基于状态预测和运动结构的在线多目标跟踪.", title: "基于状态预测和运动结构的在线多目标跟踪", authors: ["刘玉杰"], year: 2018, page: 17 },
  { referenceId: "R009", number: 9, rawText: "[9] David F. Crouse. On implementing 2D rectangular assignment algorithms.", title: "On implementing 2D rectangular assignment algorithms", authors: ["David F. Crouse"], year: 2016, page: 17 },
  { referenceId: "R010", number: 10, rawText: "[10] Fisher Yu. BDD100K: A Diverse Driving Dataset.", title: "BDD100K: A Diverse Driving Dataset", authors: ["Fisher Yu"], year: 2020, page: 17 },
  { referenceId: "R011", number: 11, rawText: "[11] Pei Sun. Scalability in Perception for Autonomous Driving.", title: "Scalability in Perception for Autonomous Driving", authors: ["Pei Sun"], year: 2020, page: 18 },
];

const RECORDS: MetadataRecordView[] = [
  {
    referenceId: "R004",
    status: "METADATA_MISMATCH",
    probableFabrication: false,
    canonical: { provider: "crossref", recordId: "10.1016/j.imavis.2026.106254", title: "BusTrack-RST: A progressive uncertainty suppression framework", year: 2027, doi: "10.1016/j.imavis.2026.106254" },
    mismatches: [{ field: "title", expected: "A progressive uncertainty suppression framework", actual: "BusTrack-RST: A progressive uncertainty suppression framework" }],
    attempts: [{ provider: "crossref", outcome: "mismatch" }],
    checkedAt: "2026-12-16T10:00:00.000Z",
  },
  {
    referenceId: "R007",
    status: "UNRESOLVED",
    probableFabrication: false,
    attempts: [
      { provider: "crossref", outcome: "not_found" },
      { provider: "openalex", outcome: "not_found" },
    ],
    checkedAt: "2026-12-16T10:00:01.000Z",
    lookupCoverage: {
      outcome: "query_degraded",
      notFoundProviders: 2,
      erroredProviders: 0,
      note: "查询不充分（标题疑似出版项而非题名）；Crossref、OpenAlex 的回答不构成证据。",
    },
  },
  {
    referenceId: "R009",
    status: "NOT_FOUND",
    probableFabrication: true,
    attempts: [
      { provider: "crossref", outcome: "not_found" },
      { provider: "openalex", outcome: "not_found" },
      { provider: "semantic-scholar", outcome: "not_found" },
      { provider: "arxiv", outcome: "not_found" },
    ],
    checkedAt: "2026-12-16T10:00:02.000Z",
    lookupCoverage: {
      outcome: "complete_no_match",
      notFoundProviders: 4,
      erroredProviders: 0,
      note: "Crossref、OpenAlex、Semantic Scholar、arXiv 均已完成检索并回答无匹配。",
    },
  },
  {
    referenceId: "R010",
    status: "NOT_FOUND",
    probableFabrication: false,
    attempts: [
      { provider: "crossref", outcome: "not_found" },
      { provider: "openalex", outcome: "not_found" },
      { provider: "semantic-scholar", outcome: "error" },
      { provider: "arxiv", outcome: "error" },
    ],
    checkedAt: "2026-12-16T10:00:03.000Z",
    lookupCoverage: {
      outcome: "partial_no_match",
      notFoundProviders: 2,
      erroredProviders: 2,
      note: "Crossref、OpenAlex 回答无匹配；Semantic Scholar、arXiv 查询失败（检索不完整）。",
    },
  },
  {
    referenceId: "R011",
    status: "PROVIDER_ERROR",
    probableFabrication: false,
    attempts: [{ provider: "crossref", outcome: "error" }],
    checkedAt: "2026-12-16T10:00:04.000Z",
    lookupCoverage: {
      outcome: "no_answer",
      notFoundProviders: 0,
      erroredProviders: 4,
      note: "Crossref、OpenAlex、Semantic Scholar、arXiv 均查询失败，没有任何来源给出结论。",
    },
  },
];

function mockPanelData() {
  vi.mocked(listCitations).mockResolvedValue({
    summary: { extracted: true, references: REFERENCES.length, callouts: 3, resolvedRelations: 3, unresolvedRelations: 0, invalidRelations: 0, referencesWithDoi: 0 },
    references: REFERENCES,
  });
  vi.mocked(getCitationIntegrity).mockResolvedValue({ report: report({ METADATA_MISMATCH: 1, UNRESOLVED: 1, NOT_FOUND: 2, PROVIDER_ERROR: 1 }) });
  vi.mocked(getMetadataRecords).mockResolvedValue(RECORDS);
  vi.mocked(getClaimRecords).mockResolvedValue([]);
}

describe("CitationsPanel：状态文案区分 未核验 / 元数据不一致 / 无匹配", () => {
  it("经完整查询无匹配：状态与回答来源都可见", async () => {
    mockPanelData();
    renderWithProviders(<CitationsPanel projectId="p-cov" />);
    const row = (await screen.findByTitle("R009")).closest("article")!;
    expect(within(row).getByText("经完整查询无匹配")).toBeInTheDocument();
    expect(within(row).getByText(/Crossref、OpenAlex、Semantic Scholar、arXiv/)).toBeInTheDocument();
    expect(within(row).getByText(/疑似捏造/)).toBeInTheDocument();
  });

  it("部分来源未回答的无匹配：不写成「经完整查询」，回答与失败来源分列", async () => {
    mockPanelData();
    renderWithProviders(<CitationsPanel projectId="p-cov" />);
    const row = (await screen.findByTitle("R010")).closest("article")!;
    expect(within(row).getByText("无匹配（部分来源未回答）")).toBeInTheDocument();
    expect(within(row).queryByText(/疑似捏造/)).toBeNull();
    expect(within(row).getByText(/Crossref、OpenAlex 回答无匹配；Semantic Scholar、arXiv 查询失败/)).toBeInTheDocument();
  });

  it("未核验：查询不充分 / 检索不完整各自点明，不显示「未找到」", async () => {
    mockPanelData();
    renderWithProviders(<CitationsPanel projectId="p-cov" />);
    const degraded = (await screen.findByTitle("R007")).closest("article")!;
    expect(within(degraded).getByText("未核验（查询不充分）")).toBeInTheDocument();
    expect(within(degraded).getByText(/查询不充分（标题疑似出版项而非题名）/)).toBeInTheDocument();
    expect(within(degraded).queryByText(/未找到|无匹配/)).toBeNull();
    const incomplete = (await screen.findByTitle("R011")).closest("article")!;
    expect(within(incomplete).getByText("未核验（检索不完整）")).toBeInTheDocument();
    expect(within(incomplete).queryByText(/未找到|无匹配/)).toBeNull();
  });

  it("元数据不一致：列出字段；说明文字点明真实性核验不代表语义上支持论断", async () => {
    mockPanelData();
    renderWithProviders(<CitationsPanel projectId="p-cov" />);
    const row = (await screen.findByTitle("R004")).closest("article")!;
    expect(within(row).getByText("元数据不一致")).toBeInTheDocument();
    expect(within(row).getByText(/title：文中 A progressive uncertainty suppression framework/)).toBeInTheDocument();
    expect(screen.getByText(/不代表该引用在语义上支持正文论断/)).toBeInTheDocument();
  });
});
