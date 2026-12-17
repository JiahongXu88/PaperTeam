import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

import { CitationsPanel } from "../src/components/project/CitationsPanel.js";
import { metadataStatusText } from "../src/components/common/status.js";
import type { IntegrityReportView, MetadataRecordView, MetadataStatus } from "../src/types/paper.js";
import { renderWithProviders } from "./helpers.js";

/**
 * 双语题名的书目身份（合成数据）：中文期刊在学术库里常以英文译名著录。DOI 精确命中、
 * 题名语种不同且权威源没有原文题名 → 差异未经证实，界面写「题名语言差异（待核验）」，
 * 不写成「title 文中 X，库中 Y」的字段错误；按原文题名核验一致的条目就是「已验证」。
 * 带其他字段差异的记录仍是「元数据不一致」。与后端报告文案一致（citation/titleLanguage.ts）。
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

const ZH_TITLE = "基于邻域聚合的在线实体链接";
const EN_TITLE = "Online Entity Linking Based on Neighborhood Aggregation";

const REFERENCES = [
  { referenceId: "R001", number: 1, rawText: `[1] 林一杰，窦长红. ${ZH_TITLE}.`, title: ZH_TITLE, authors: ["林一杰", "窦长红"], year: 2020, page: 8 },
  { referenceId: "R002", number: 2, rawText: `[2] 林一杰，窦长红. ${ZH_TITLE}.`, title: ZH_TITLE, authors: ["林一杰", "窦长红"], year: 2020, page: 8 },
  { referenceId: "R003", number: 3, rawText: `[3] 林一杰，窦长红. ${ZH_TITLE}.`, title: ZH_TITLE, authors: ["林一杰", "窦长红"], year: 2020, page: 8 },
];

const RECORDS: MetadataRecordView[] = [
  {
    referenceId: "R001",
    status: "METADATA_MISMATCH",
    probableFabrication: false,
    canonical: { provider: "crossref", recordId: "10.1000/synthetic.1", title: EN_TITLE, year: 2020, doi: "10.1000/synthetic.1" },
    mismatches: [{ field: "title", expected: ZH_TITLE, actual: EN_TITLE, kind: "cross_language_unconfirmed" }],
    titleLanguage: { kind: "cross_language_unconfirmed", cited: "han", canonical: "non_han" },
    attempts: [{ provider: "crossref", outcome: "mismatch" }],
    checkedAt: "2026-12-17T00:00:00.000Z",
  },
  {
    referenceId: "R002",
    status: "VERIFIED",
    probableFabrication: false,
    canonical: { provider: "crossref", recordId: "10.1000/synthetic.2", title: EN_TITLE, year: 2020, doi: "10.1000/synthetic.2" },
    titleLanguage: { kind: "bilingual_verified", cited: "han", canonical: "non_han" },
    attempts: [{ provider: "crossref", outcome: "match" }],
    checkedAt: "2026-12-17T00:00:01.000Z",
  },
  {
    referenceId: "R003",
    status: "METADATA_MISMATCH",
    probableFabrication: false,
    canonical: { provider: "crossref", recordId: "10.1000/synthetic.3", title: EN_TITLE, year: 2022, doi: "10.1000/synthetic.3" },
    mismatches: [
      { field: "title", expected: ZH_TITLE, actual: EN_TITLE, kind: "cross_language_unconfirmed" },
      { field: "year", expected: "2020", actual: "2022" },
    ],
    titleLanguage: { kind: "cross_language_unconfirmed", cited: "han", canonical: "non_han" },
    attempts: [{ provider: "crossref", outcome: "mismatch" }],
    checkedAt: "2026-12-17T00:00:02.000Z",
  },
];

function report(byStatus: Partial<Record<MetadataStatus, number>>): IntegrityReportView {
  return {
    metadataByStatus: { VERIFIED: 0, METADATA_MISMATCH: 0, AMBIGUOUS: 0, NOT_FOUND: 0, PROVIDER_ERROR: 0, UNRESOLVED: 0, ...byStatus },
    probableFabrications: [],
    semantic: {
      total: 0,
      byVerdict: { SUPPORTED: 0, PARTIALLY_SUPPORTED: 0, UNSUPPORTED: 0, CONTRADICTED: 0, INSUFFICIENT_EVIDENCE: 0, SKIPPED: 0, NO_CONTRADICTION_DETECTED: 0 },
      gate: { probableFabricated: 0, notFoundObligatory: 0, unsupportedCritical: 0, mismatchCritical: 0, insufficientEvidence: 0, titleLanguagePending: 1 },
    },
  };
}

function mockPanelData() {
  vi.mocked(listCitations).mockResolvedValue({
    summary: { extracted: true, references: 3, callouts: 0, resolvedRelations: 0, unresolvedRelations: 0, invalidRelations: 0, referencesWithDoi: 0 },
    references: REFERENCES,
  });
  vi.mocked(getCitationIntegrity).mockResolvedValue({ report: report({ VERIFIED: 1, METADATA_MISMATCH: 2 }) });
  vi.mocked(getMetadataRecords).mockResolvedValue(RECORDS);
  vi.mocked(getClaimRecords).mockResolvedValue([]);
}

describe("引用真实性状态文案：题名语言差异", () => {
  it("只有题名语言差异的记录写「题名语言差异（待核验）」；带其他字段差异仍是「元数据不一致」", () => {
    expect(metadataStatusText(RECORDS[0]!)).toBe("题名语言差异（待核验）");
    expect(metadataStatusText(RECORDS[2]!)).toBe("元数据不一致");
    expect(metadataStatusText(RECORDS[1]!)).toBe("已验证");
  });
});

describe("CitationsPanel：双语题名条目", () => {
  it("待核验条目说明「不是引用错误」，不显示成 title 字段差异；已按原文题名核验的条目说明依据", async () => {
    mockPanelData();
    renderWithProviders(<CitationsPanel projectId="p-x1" />);

    const rowOf = async (label: string) => (await screen.findByTitle(label)).closest("article")!;
    const pending = await rowOf("R001");
    expect(within(pending).getByText("题名语言差异（待核验）")).toBeInTheDocument();
    expect(within(pending).getByText(/待人工核验，不构成引用错误/)).toBeInTheDocument();
    expect(within(pending).getByText(/权威源记录为外文题名，未给出原文题名/)).toBeInTheDocument();
    expect(within(pending).queryByText(/title：文中/)).toBeNull();

    const verified = await rowOf("R002");
    expect(within(verified).getByText("已验证")).toBeInTheDocument();
    expect(within(verified).getByText("题名语种不同，按权威源给出的原文题名核验一致")).toBeInTheDocument();

    const withYear = await rowOf("R003");
    expect(within(withYear).getByText("元数据不一致")).toBeInTheDocument();
    expect(within(withYear).getByText(/year：文中 2020，库中 2022/)).toBeInTheDocument();
    expect(within(withYear).queryByText(/title：文中/)).toBeNull();

    // 账目仍按状态对平；题名语言差异作为其中的说明，不另立状态
    expect(screen.getByText("元数据不一致 2")).toBeInTheDocument();
    expect(screen.getByText(/题名语言差异（待核验）1/)).toBeInTheDocument();
  });
});
