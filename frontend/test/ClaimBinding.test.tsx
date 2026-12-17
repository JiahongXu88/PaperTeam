import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

import { SemanticClaimsSection } from "../src/components/project/SemanticClaims.js";
import type { ClaimRecordView, MetadataRecordView, ReferenceView } from "../src/types/paper.js";
import { renderWithProviders } from "./helpers.js";

/**
 * 语义核验明细里的「论断与引用对应关系」状态（合成数据）：
 * 对应关系未定 / 资源出处引用的记录没有进入语义判断，界面不能把它们显示成
 * 「未获得足够证据」；旧记录（没有绑定状态）保持原文案。
 */

vi.mock("../src/api/paper.js", () => ({
  getPaper: vi.fn(),
}));

const { getPaper } = await import("../src/api/paper.js");

const REFERENCE: ReferenceView = {
  referenceId: "R001",
  number: 1,
  rawText: "[1] A. Author. Neighborhood aggregation for entity linking.",
  title: "Neighborhood aggregation for entity linking",
  authors: ["A. Author"],
  year: 2024,
  page: 9,
};

const METADATA: MetadataRecordView = {
  referenceId: "R001",
  status: "VERIFIED",
  probableFabrication: false,
  checkedAt: "2026-12-17T00:00:00.000Z",
};

function claim(id: string, overrides: Partial<ClaimRecordView>): ClaimRecordView {
  return {
    claimCitationId: id,
    citationId: id.split("-")[0]!,
    referenceId: "R001",
    claimText: "论断",
    sectionId: "SEC04",
    page: 1,
    priority: "helpful",
    metadataStatus: "VERIFIED",
    verdict: "INSUFFICIENT_EVIDENCE",
    evidence: [],
    severity: "info",
    status: "verified",
    ...overrides,
  };
}

const CLAIMS: ClaimRecordView[] = [
  claim("CT001-AC0", {
    claimText: "出处整句甲",
    sourceSentence: "出处整句甲[1]",
    binding: { method: "unresolved" },
    reasonCode: "CITATION_BINDING_UNRESOLVED",
    reason: "引用标记与原子论断的对应关系无法确定；未作语义判断（不代表引用存在问题）",
  }),
  claim("CT002-AC1", {
    claimText: "本文在该基准上训练并评估",
    binding: { method: "sentence" },
    verdict: "SKIPPED",
    status: "skipped",
    reasonCode: "OWN_EXPERIMENT_RESOURCE_CITATION",
    reason: "引用用于标识本文实验所用数据的来源",
  }),
  claim("CT003-AC1", {
    claimText: "编码器通过邻域聚合生成实体表示",
    binding: { method: "model", rejectedCitationIds: ["CT004"] },
    verdict: "SUPPORTED",
    evidence: [{ source: "openalex:w-R001", text: "A synthetic abstract used as evidence.", evidenceLevel: "abstract" }],
    reason: "证据描述了邻域聚合",
  }),
  claim("CT004-AC1", { claimText: "旧记录论断", reasonCode: "NO_EVIDENCE" }),
];

describe("SemanticClaimsSection：论断与引用对应关系的展示", () => {
  it("对应关系未定：标明出处整句与未定状态，不显示成「未获得足够证据」", async () => {
    vi.mocked(getPaper).mockResolvedValue({ document: null, note: "" } as never);
    renderWithProviders(
      <SemanticClaimsSection
        projectId="p-binding"
        claims={CLAIMS}
        references={[REFERENCE]}
        metadataById={new Map([[REFERENCE.referenceId, METADATA]])}
        filter="all"
        onFilterChange={() => {}}
      />,
    );
    const rows = await screen.findAllByTestId("claim-row");
    expect(rows).toHaveLength(4);
    const unresolved = rows[0]!;
    expect(within(unresolved).getByText("对应关系未定")).toBeInTheDocument();
    expect(within(unresolved).getByText(/出处整句（未确定该引用支撑哪条论断）/)).toBeInTheDocument();
    expect(within(unresolved).queryByText(/未获得足够可核验的原文证据/)).toBeNull();
    expect(within(unresolved).getAllByText(/未作语义判断/).length).toBeGreaterThan(0);
  });

  it("资源出处引用：标明语义核验跳过；被剔除的站不住绑定可见；旧记录保持原文案", async () => {
    vi.mocked(getPaper).mockResolvedValue({ document: null, note: "" } as never);
    renderWithProviders(
      <SemanticClaimsSection
        projectId="p-binding"
        claims={CLAIMS}
        references={[REFERENCE]}
        metadataById={new Map([[REFERENCE.referenceId, METADATA]])}
        filter="all"
        onFilterChange={() => {}}
      />,
    );
    const rows = await screen.findAllByTestId("claim-row");
    const resource = rows[1]!;
    expect(within(resource).getByText("资源出处引用")).toBeInTheDocument();
    expect(within(resource).getByText(/语义核验跳过/)).toBeInTheDocument();
    expect(within(resource).queryByText(/未获得足够可核验的原文证据/)).toBeNull();

    expect(within(rows[2]!).getByText(/已剔除 1 个站不住的绑定/)).toBeInTheDocument();

    const legacy = rows[3]!;
    expect(within(legacy).getByText(/未获得足够可核验的原文证据——自动核验无法判断，不代表引用存在错误/)).toBeInTheDocument();
  });
});
