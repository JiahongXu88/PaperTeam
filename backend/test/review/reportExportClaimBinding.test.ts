/**
 * Review Markdown 导出——论断与引用对应关系的结构化状态（绑定未定 / 资源出处 /
 * 绑定方式），以及已支撑、部分支撑记录在报告里可见。
 *
 * 「对应关系未定」与「证据不足」是两回事，报告里必须分开；未定记录保留出处整句、
 * 明确写着未作语义判断；全部终态记录（含 SUPPORTED / PARTIALLY_SUPPORTED）都能在
 * 原生报告里看到。旧记录（没有绑定状态）保持原文案。
 */

import { describe, expect, it } from "vitest";

import { ReviewReportExporter, type ReviewExportInput } from "../../src/review/ReviewReportExporter.js";
import type { ClaimCitationRecord, CitationVerificationRecord, ReferenceEntry } from "../../src/citation/integrity.js";

const NOW = "2026-12-17T00:00:00.000Z";

function reference(referenceId: string, number: number, title: string): ReferenceEntry {
  return {
    referenceId,
    number,
    rawText: `[${number}] ${title}`,
    title,
    authors: ["A. Author"],
    year: 2024,
    page: 9,
    sectionId: "SEC20",
    fingerprint: `fp-${referenceId}`,
  };
}

function metadata(referenceId: string): CitationVerificationRecord {
  return {
    referenceId,
    status: "VERIFIED",
    probableFabrication: false,
    attempts: [],
    checkedAt: NOW,
    fingerprint: `fp-${referenceId}`,
    algorithmVersion: "v5.n3",
    canonical: {
      provider: "openalex",
      recordId: `w-${referenceId}`,
      title: "Synthetic record",
      year: 2024,
      retrievedAt: NOW,
      abstract: "A synthetic abstract used as evidence.",
    },
  };
}

function claim(id: string, referenceId: string, overrides: Partial<ClaimCitationRecord>): ClaimCitationRecord {
  return {
    claimCitationId: id,
    citationId: id.split("-")[0]!,
    referenceId,
    referenceIds: [referenceId],
    claimText: "论断文本",
    sectionId: "SEC04",
    page: 3,
    chunkId: "C0007",
    priority: "helpful",
    metadataStatus: "VERIFIED",
    verdict: "INSUFFICIENT_EVIDENCE",
    evidence: [],
    severity: "info",
    status: "verified",
    fingerprint: `fp-${id}`,
    ...overrides,
  };
}

function exportInput(claims: ClaimCitationRecord[]): ReviewExportInput {
  const references = [reference("R001", 1, "Neighborhood aggregation for entity linking"), reference("R002", 2, "A synthetic benchmark for entity linking")];
  return {
    report: {
      round: 1,
      generatedAt: NOW,
      paper: { title: "合成稿件", pageCount: 10, sections: 6 },
      review: { sectionsReviewed: 6, sectionsTotal: 6, findingsTotal: 0 },
      citationIntegrity: { metadataByStatus: { VERIFIED: 2 } },
      findings: [],
    },
    project: { title: "合成稿件" },
    document: null,
    references,
    metadataRecords: [metadata("R001"), metadata("R002")],
    claims,
    calloutCount: claims.length,
    run: null,
    gate: null,
  };
}

const SENTENCE = "编码器通过邻域聚合生成实体表示，解码器把关系路径当作序列逐步生成，训练时使用教师强制。";

describe("ReviewReportExporter：论断与引用对应关系的结构化状态", () => {
  const exporter = new ReviewReportExporter();

  it("对应关系未定：单独成节，保留出处整句，写明未作语义判断；不混进「证据不足」", () => {
    const unresolved = claim("CT001-AC0", "R001", {
      claimText: SENTENCE,
      sourceSentence: `${SENTENCE.slice(0, 18)}[1]${SENTENCE.slice(18)}`,
      binding: { method: "unresolved" },
      reasonCode: "CITATION_BINDING_UNRESOLVED",
      reason: "引用标记与原子论断的对应关系无法确定（论断拆解不可用）；保留出处整句，未作语义判断（不代表引用存在问题）",
    });
    const { markdown } = exporter.export(exportInput([unresolved]));
    expect(markdown).toContain("对应关系未定");
    const block = markdown.slice(markdown.indexOf("### 对应关系未定"), markdown.indexOf("## Review Findings"));
    expect(block).toContain("出处整句");
    expect(block).toContain("未确定该引用支撑哪条论断");
    expect(block).not.toContain("### 无法自动判断（证据不足");
  });

  it("证据不足与对应关系未定同在时分成两节；未定 + 没有证据的记录归「证据不足」", () => {
    const { markdown } = exporter.export(
      exportInput([
        claim("CT001-AC0", "R001", { claimText: "甲句出处整句", binding: { method: "unresolved" }, reasonCode: "CITATION_BINDING_UNRESOLVED" }),
        claim("CT002-AC0", "R001", { claimText: "乙句出处整句", binding: { method: "unresolved" }, reasonCode: "NO_EVIDENCE", reason: "只获取到书目 metadata" }),
        claim("CT003-AC1", "R001", { claimText: "丙论断", binding: { method: "sentence" }, reasonCode: "ABSTRACT_ONLY", reason: "摘要未提及" }),
      ]),
    );
    const unresolvedBlock = markdown.slice(markdown.indexOf("### 对应关系未定"), markdown.indexOf("### 无法自动判断"));
    const insufficientBlock = markdown.slice(markdown.indexOf("### 无法自动判断"), markdown.indexOf("## Review Findings"));
    expect(unresolvedBlock).toContain("甲句出处整句");
    expect(unresolvedBlock).not.toContain("乙句出处整句");
    expect(insufficientBlock).toContain("乙句出处整句");
    expect(insufficientBlock).toContain("丙论断");
    expect(insufficientBlock).toContain("对应方式仍是未定");
    // 结论表之后的对应方式概览
    expect(markdown).toContain("模型拆解绑定 0");
    expect(markdown).toContain("整句绑定 1");
    expect(markdown).toContain("对应关系未定 2");
    // 结论表：「无法自动判断」一行点明其中有多少是未定
    expect(markdown).toMatch(/无法自动判断（证据不足）\s*\|\s*3（其中对应关系未定 1 条）/);
  });

  it("资源出处引用：列出跳过的记录与原因，不算作证据不足", () => {
    const { markdown } = exporter.export(
      exportInput([
        claim("CT004-AC1", "R002", {
          claimText: "本文在该基准上训练并评估模型",
          binding: { method: "sentence" },
          verdict: "SKIPPED",
          status: "skipped",
          reasonCode: "OWN_EXPERIMENT_RESOURCE_CITATION",
          reason: "引用用于标识本文实验所用数据 / 工具的来源",
        }),
      ]),
    );
    expect(markdown).toContain("资源出处引用");
    expect(markdown).toContain("本文在该基准上训练并评估模型");
    expect(markdown).not.toContain("### 无法自动判断（证据不足");
  });

  it("已支撑 / 部分支撑的记录在报告里可见（论断 + 被引文献 + 证据）", () => {
    const evidence = { source: "openalex:w-R001", text: "A synthetic abstract used as evidence.", evidenceLevel: "abstract" as const, retrievedAt: NOW };
    const { markdown } = exporter.export(
      exportInput([
        claim("CT005-AC1", "R001", {
          claimText: "编码器通过邻域聚合生成实体表示",
          verdict: "SUPPORTED",
          binding: { method: "model" },
          evidence: [evidence],
          reason: "证据描述了用邻域聚合构建实体表示的编码器",
          keyQuote: "A synthetic abstract used as evidence.",
        }),
        claim("CT006-AC2", "R001", {
          claimText: "解码器把关系路径当作序列逐步生成",
          verdict: "PARTIALLY_SUPPORTED",
          severity: "minor",
          binding: { method: "model" },
          evidence: [evidence],
          reason: "证据只覆盖编码器",
        }),
      ]),
    );
    expect(markdown).toContain("### 部分支持（1 条）");
    expect(markdown).toContain("解码器把关系路径当作序列逐步生成");
    expect(markdown).toContain("### 支持（1 条）");
    expect(markdown).toContain("编码器通过邻域聚合生成实体表示");
    // 证据摘录可见
    expect(markdown).toContain("A synthetic abstract used as evidence.");
    expect(markdown).toContain("模型拆解绑定 2");
  });

  it("明确不支撑的记录写明对应方式；被剔除的标记一并列出", () => {
    const { markdown } = exporter.export(
      exportInput([
        claim("CT007-AC1", "R001", {
          claimText: "编码器通过邻域聚合生成实体表示",
          verdict: "UNSUPPORTED",
          severity: "minor",
          binding: { method: "model", rejectedCitationIds: ["CT008"] },
          reason: "证据与论断主题无关",
        }),
      ]),
    );
    expect(markdown).toContain("论断与引用的对应方式：模型拆解绑定（经原文位置校验）");
    expect(markdown).toContain("模型给出但不采信的标记：CT008");
  });

  it("旧记录（没有绑定状态）保持原文案，不出现对应方式行", () => {
    const { markdown } = exporter.export(
      exportInput([claim("CT009-AC1", "R001", { claimText: "旧记录论断", reasonCode: "ABSTRACT_ONLY" })]),
    );
    expect(markdown).toContain("### 无法自动判断（证据不足");
    expect(markdown).not.toContain("论断与引用的对应方式");
    expect(markdown).not.toContain("### 对应关系未定");
  });
});
