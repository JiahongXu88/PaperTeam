/**
 * 确定性 finding grounding（PDF 文档；零模型）：
 *   - claimText 在 chunk 文本中的定位（exact / fuzzy / not-located / section-level），
 *     偏移经 chunk.units 映射到真实页码；绝不改写原始 page / claimText；
 *   - 版面残留嫌疑（被移除的页眉 / 页脚片段、被页眉重复的标题）只打标签、不删除；
 *   - 同根因重复聚类（归一化 claim + message 的 token Jaccard ≥ 0.8，同章节或相邻页）：
 *     保留每一条 finding、不合并不同问题、不按严重度过滤；
 *   - readFinding 对新 additive 字段的防御性读取。
 *
 * 全部使用合成文本。
 */

import { describe, expect, it } from "vitest";

import { createFinding, readFinding, type ReviewFinding } from "../../src/review/finding.js";
import { groundFindings, type FindingGrounding } from "../../src/paper/findingGrounding.js";
import type { PaperLayoutLedger } from "../../src/paper/layoutTypes.js";
import type { PaperChunk, PaperDocument } from "../../src/paper/types.js";

const NOW = "2026-12-16T00:00:00.000Z";
const PARA_A = "本节方法的总体流程如图 1 所示。";
const PARA_B = "门控单元的输出由残差分支与主分支的加权和决定。";
const RUNNING_HEADER = "IEEE Transactions on Pattern Analysis";

function chunkWithUnits(): PaperChunk {
  const text = `${PARA_A}\n${PARA_B}`;
  return {
    chunkId: "C0002",
    sequence: 3,
    pageStart: 3,
    pageEnd: 4,
    sectionId: "SEC02",
    text,
    charCount: text.length,
    units: [
      { page: 3, start: 0, end: PARA_A.length, role: "body" },
      { page: 4, start: PARA_A.length + 1, end: text.length, role: "body" },
    ],
  };
}

function chunkSinglePage(): PaperChunk {
  const text = "实验结果表明所提方法在多个数据集上均优于基线。";
  return { chunkId: "C0003", sequence: 4, pageStart: 5, pageEnd: 5, sectionId: "SEC02", text, charCount: text.length };
}

function chunkDiscussion(): PaperChunk {
  const text = "讨论部分的合成文本。";
  return { chunkId: "C0003", sequence: 4, pageStart: 6, pageEnd: 6, sectionId: "SEC05", text, charCount: text.length };
}

function chunkNoUnits(): PaperChunk {
  const text = "实验设置遵循常规协议。消融实验结果表明注意力模块贡献最大。";
  return { chunkId: "C0004", sequence: 5, pageStart: 8, pageEnd: 9, sectionId: "SEC03", text, charCount: text.length };
}

function chunkWithRunningHeader(): PaperChunk {
  const text = `实验与结果\n本文工作总结如下：所提方法有效。`;
  return { chunkId: "C0005", sequence: 6, pageStart: 10, pageEnd: 10, sectionId: "SEC04", text, charCount: text.length };
}

function documentFixture(): PaperDocument {
  const chunks = [chunkWithUnits(), chunkSinglePage(), chunkDiscussion(), chunkNoUnits(), chunkWithRunningHeader()];
  const section = (sectionId: string, title: string, pageStart: number, pageEnd: number) => ({
    sectionId,
    title,
    level: 1,
    pageStart,
    pageEnd,
    charCount: chunks.filter((chunk) => chunk.sectionId === sectionId).reduce((sum, chunk) => sum + chunk.charCount, 0),
    source: "toc" as const,
  });
  const layout: PaperLayoutLedger = {
    version: 1,
    bodyFontSize: 10,
    linePitch: 12,
    removed: [
      { page: 4, bbox: [0, 0, 300, 12], text: RUNNING_HEADER, kind: "header", evidence: "repeated-text-position" },
    ],
    stats: {
      lines: 2,
      units: 2,
      paragraphs: 2,
      crossPageJoins: 0,
      crossColumnJoins: 0,
      hyphenKept: 0,
      hyphenDropped: 0,
      tableUnits: 0,
      equationUnits: 0,
      rotatedLines: 0,
      pagesWithColumns: 0,
    },
  };
  const pageCount = 10;
  return {
    schemaVersion: 1,
    projectId: "p-ground",
    documentId: "paper-1",
    originalFileName: "synthetic.pdf",
    bytes: 1,
    sha256: "b".repeat(64),
    parse: { parserId: "test", parsedAt: NOW, durationMs: 1, pageCount, extractionQuality: "good" },
    pages: Array.from({ length: pageCount }, (_, index) => ({
      pageId: `P${String(index + 1).padStart(3, "0")}`,
      pageNumber: index + 1,
      text: `page ${index + 1}`,
      charCount: 8,
    })),
    sections: [section("SEC02", "方法", 3, 5), section("SEC05", "讨论", 6, 6), section("SEC03", "实验与结果", 8, 9), section("SEC04", "结论", 10, 10)],
    chunks,
    layout,
    ingestedAt: NOW,
  };
}

function finding(id: string, input: Partial<ReviewFinding> & Pick<ReviewFinding, "message">): ReviewFinding {
  return createFinding({
    findingId: id,
    category: input.category ?? "consistency",
    severity: input.severity ?? "minor",
    message: input.message,
    source: "section-review",
    now: NOW,
    ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
    ...(input.page !== undefined ? { page: input.page } : {}),
    ...(input.chunkId !== undefined ? { chunkId: input.chunkId } : {}),
    ...(input.claimText !== undefined ? { claimText: input.claimText } : {}),
  });
}

describe("groundFindings：claimText 定位与真实页码映射", () => {
  const document = documentFixture();

  it("claimText 落在跨页 chunk 的第二页：按 chunk.units 校正页码；原始 page / claimText 不改写", () => {
    const input = [
      finding("f-exact", {
        sectionId: "SEC02",
        chunkId: "C0002",
        page: 3, // 模型只报了 chunk 的首页
        claimText: PARA_B,
        message: "门控单元的描述与图 1 不一致",
      }),
    ];
    const [grounded] = groundFindings(input, document);
    expect(grounded!.page).toBe(3);
    expect(grounded!.claimText).toBe(PARA_B);
    expect(grounded!.grounding).toEqual({
      quoteLocated: true,
      pages: [4],
      reportedPage: 3,
      location: "exact",
      pageSource: "unit",
      pageCorrected: true,
      chunkId: "C0002",
    } satisfies FindingGrounding);
    expect(grounded!.artifactSuspect).toBeUndefined();
  });

  it("模型改写 / 截长了引文 → fuzzy 定位（窗口命中），仍给出真实页码", () => {
    const input = [
      finding("f-fuzzy", {
        sectionId: "SEC02",
        page: 4,
        claimText: "门控单元的输出由残差分支与主分支的加权和决定，并经 sigmoid 归一化后输出。",
        message: "公式缺少条件",
      }),
    ];
    const [grounded] = groundFindings(input, document);
    expect(grounded!.grounding!.location).toBe("fuzzy");
    expect(grounded!.grounding!.quoteLocated).toBe(true);
    expect(grounded!.grounding!.pages).toEqual([4]);
    expect(grounded!.grounding!.pageCorrected).toBe(false);
    expect(grounded!.grounding!.matchedChars).toBeLessThan(grounded!.claimText!.length);
  });

  it("原文中不存在的引文 → not-located（不编造页码）", () => {
    const [grounded] = groundFindings(
      [
        finding("f-missing", {
          sectionId: "SEC02",
          page: 4,
          claimText: "这句话在原文中根本不存在而且足够长以便定位必然失败",
          message: "疑似编造的论断",
        }),
      ],
      document,
    );
    expect(grounded!.grounding!.quoteLocated).toBe(false);
    expect(grounded!.grounding!.location).toBe("not-located");
    expect(grounded!.grounding!.pages).toEqual([]);
    expect(grounded!.grounding!.pageCorrected).toBe(false);
  });

  it("没有 claimText 但有章节锚 → section-level；无 units 的旧产物 → chunk 页范围（chunk-range）", () => {
    const [sectionLevel, chunkRange] = groundFindings(
      [
        finding("f-section", { sectionId: "SEC02", page: 3, message: "术语前后不一致" }),
        finding("f-legacy", {
          sectionId: "SEC03",
          page: 8,
          claimText: "消融实验结果表明注意力模块贡献最大。",
          message: "消融描述不完整",
        }),
      ],
      document,
    );
    expect(sectionLevel!.grounding!.location).toBe("section-level");
    expect(sectionLevel!.grounding!.pages).toEqual([]);
    expect(chunkRange!.grounding!.location).toBe("exact");
    expect(chunkRange!.grounding!.pages).toEqual([8, 9]);
    expect(chunkRange!.grounding!.pageSource).toBe("chunk-range");
    expect(chunkRange!.grounding!.pageCorrected).toBe(false);
  });

  it("只报了页码、正文里没有 → not-located 且 pageSource=none；document 为空时也不抛错", () => {
    const [grounded] = groundFindings(
      [finding("f-page-only", { page: 12, claimText: "没有任何章节锚点的引文而且足够长", message: "问题" })],
      document,
    );
    expect(grounded!.grounding!.location).toBe("not-located");
    expect(grounded!.grounding!.pageSource).toBe("none");
    const [noDocument] = groundFindings(
      [finding("f-nodoc", { sectionId: "SEC02", page: 3, claimText: PARA_B, message: "问题" })],
      null,
    );
    expect(noDocument!.grounding!.location).toBe("not-located");
  });
});

describe("groundFindings：版面残留嫌疑只打标签不删除", () => {
  const document = documentFixture();

  it("引文等于被移除的页眉片段 → artifactSuspect + reason", () => {
    const [grounded] = groundFindings(
      [finding("f-header", { sectionId: "SEC02", page: 4, claimText: RUNNING_HEADER, message: "正文中出现期刊名，疑似排版错误" })],
      document,
    );
    expect(grounded!.artifactSuspect).toBe(true);
    expect(grounded!.artifactSuspectReason).toBe("removed-header");
    expect(grounded!.artifactSuspectDetail).toContain("header");
    // 标签而已：finding 仍然存在、原文不变
    expect(grounded!.message).toBe("正文中出现期刊名，疑似排版错误");
    expect(grounded!.claimText).toBe(RUNNING_HEADER);
  });

  it("引文是被页眉重复到别的章节的章节标题 → duplicated-section-title", () => {
    const [grounded] = groundFindings(
      [finding("f-duptitle", { sectionId: "SEC04", page: 8, claimText: "实验与结果", message: "标题重复出现" })],
      document,
    );
    expect(grounded!.artifactSuspect).toBe(true);
    expect(grounded!.artifactSuspectReason).toBe("duplicated-section-title");
    expect(grounded!.artifactSuspectDetail).toContain("SEC03");
  });

  it("正常的正文引文不被误标", () => {
    const [grounded] = groundFindings(
      [finding("f-normal", { sectionId: "SEC02", page: 4, claimText: PARA_A, message: "图 1 引用与图注不符" })],
      document,
    );
    expect(grounded!.artifactSuspect).toBeUndefined();
  });
});

describe("同根因重复聚类：保留全部、不合并不同问题、不按严重度过滤", () => {
  const document = documentFixture();
  const sameClaim = PARA_B;
  const sameMessage = "图 1 的图注与正文描述不一致";
  const inputs = [
    finding("d1", { sectionId: "SEC02", page: 4, claimText: sameClaim, message: sameMessage, severity: "major" }),
    finding("d2", { sectionId: "SEC02", page: 4, claimText: sameClaim, message: sameMessage, severity: "minor" }),
    finding("d3", { sectionId: "SEC02", page: 5, claimText: sameClaim, message: sameMessage, severity: "info" }),
    // 同样文字但落在不相邻的章节 / 页（p9 vs p4）→ 不是同一处问题
    finding("d4", { sectionId: "SEC03", page: 9, claimText: sameClaim, message: sameMessage }),
    // 相邻页（自报 p5，与 d1 定位页 p4 相邻）且不同章节 → 同根因
    finding("d5", { sectionId: "SEC05", page: 5, claimText: sameClaim, message: sameMessage }),
    // 不同问题（替换了比较对象 / 公式编号）→ 不能合并
    finding("d6", { sectionId: "SEC02", page: 4, message: "缺少与 ByteTrack 的比较", severity: "major" }),
    finding("d7", { sectionId: "SEC02", page: 4, message: "公式 (3) 缺少条件说明" }),
    finding("d8", { sectionId: "SEC02", page: 4, message: "公式 (5) 缺少条件说明" }),
  ];

  it("同文字 + 同章节 / 相邻页 → 一个簇；root 是最早的一条；全部 8 条保留、severity 不变", () => {
    const grounded = groundFindings(inputs, document);
    expect(grounded).toHaveLength(8);
    const byId = new Map(grounded.map((entry) => [entry.findingId, entry]));
    const root = byId.get("d1")!;
    expect(root.clusterId).toBeDefined();
    expect(root.duplicateOf).toBeUndefined();
    expect(root.clusterSize).toBe(4);
    for (const member of ["d2", "d3", "d5"]) {
      expect(byId.get(member)!.duplicateOf).toBe("d1");
      expect(byId.get(member)!.clusterId).toBe(root.clusterId);
    }
    for (const independent of ["d4", "d6", "d7", "d8"]) {
      expect(byId.get(independent)!.duplicateOf).toBeUndefined();
      expect(byId.get(independent)!.clusterId).toBeUndefined();
    }
    expect(grounded.map((entry) => entry.severity)).toEqual(inputs.map((entry) => entry.severity));
    // 簇摘要
    const clusters = groundFindings(inputs, document, { withClusters: true }).clusters;
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.rootFindingId).toBe("d1");
    expect(clusters[0]!.memberFindingIds).toEqual(["d2", "d3", "d5"]);
  });

  it("纯函数：不修改输入对象；输出顺序与输入一致；root = 簇内最早（输入顺序最前）的一条", () => {
    const snapshot = inputs.map((entry) => ({ ...entry }));
    const grounded = groundFindings(inputs, document);
    expect(inputs).toEqual(snapshot);
    expect(grounded.map((entry) => entry.findingId)).toEqual(inputs.map((entry) => entry.findingId));
    // 独立问题（未入簇、未定位到页码之外的新信息）保持原对象
    expect(grounded.find((entry) => entry.findingId === "d4")!.message).toBe(sameMessage);
    // 把 d2 放到簇的最前面 → 它成为 root
    const reordered = [inputs[1]!, inputs[0]!, inputs[2]!];
    const regrounded = groundFindings(reordered, document);
    const byId = new Map(regrounded.map((entry) => [entry.findingId, entry]));
    expect(byId.get("d2")!.duplicateOf).toBeUndefined();
    expect(byId.get("d1")!.duplicateOf).toBe("d2");
    expect(byId.get("d3")!.duplicateOf).toBe("d2");
  });
});

describe("中文近重复聚类：字二元组分词；同一段长引文下的不同问题不并簇", () => {
  const document = documentFixture();
  const LONG_QUOTE =
    "该方法把输入序列切成若干个重叠的窗口，每个窗口独立编码后再按位置加权合并，合并结果送入一个两层的解码器得到最终输出，窗口长度与重叠比例是两个需要预先设定的超参数";

  it("同章节、同一段引文、意见文字只差一个字 → 同一簇；全部保留、severity 不变", () => {
    const inputs = [
      finding("c1", { sectionId: "SEC02", page: 3, claimText: PARA_B, message: "实验只在一个合成数据集上运行，缺少与朴素基线的耗时对比" }),
      finding("c2", {
        sectionId: "SEC02",
        page: 3,
        claimText: PARA_B,
        message: "实验只在一个合成数据集上运行，缺少与朴素基线的耗时比较",
        severity: "major",
      }),
    ];
    const result = groundFindings(inputs, document, { withClusters: true });
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0]).toEqual({ clusterId: "cluster-c1", rootFindingId: "c1", memberFindingIds: ["c2"] });
    expect(result.findings.map((entry) => entry.findingId)).toEqual(["c1", "c2"]);
    expect(result.findings[1]!.duplicateOf).toBe("c1");
    expect(result.findings[1]!.severity).toBe("major");
    expect(result.findings[0]!.duplicateOf).toBeUndefined();
  });

  it("同一段长引文 + 不同问题 → 不并簇（意见文字本身必须相近）", () => {
    const inputs = [
      finding("e1", { sectionId: "SEC02", page: 3, claimText: LONG_QUOTE, message: "术语没有定义" }),
      finding("e2", { sectionId: "SEC02", page: 3, claimText: LONG_QUOTE, message: "缺少适用条件的说明" }),
    ];
    const result = groundFindings(inputs, document, { withClusters: true });
    expect(result.clusters).toHaveLength(0);
    expect(result.findings.every((entry) => entry.duplicateOf === undefined)).toBe(true);
  });

  it("同一段引文 + 措辞相近但对象引用不同（编号 / 名称）→ 不并簇", () => {
    const inputs = [
      finding("e3", { sectionId: "SEC02", page: 3, claimText: LONG_QUOTE, message: "算法 2 的终止条件没有说明，循环可能在空输入上不结束" }),
      finding("e4", { sectionId: "SEC02", page: 3, claimText: LONG_QUOTE, message: "算法 5 的终止条件没有说明，循环可能在空输入上不结束" }),
      finding("e5", { sectionId: "SEC02", page: 3, claimText: PARA_B, message: "缺少与 SORT 基线的耗时对比，无法判断加速比" }),
      finding("e6", { sectionId: "SEC02", page: 3, claimText: PARA_B, message: "缺少与 NAIVE 基线的耗时对比，无法判断加速比" }),
    ];
    const result = groundFindings(inputs, document, { withClusters: true });
    expect(result.clusters).toHaveLength(0);
    expect(result.findings.every((entry) => entry.duplicateOf === undefined)).toBe(true);
  });
});

describe("readFinding：grounding additive 字段的防御性读取", () => {
  const base = {
    findingId: "f-ground",
    category: "fact",
    severity: "major",
    sectionId: "SEC02",
    page: 3,
    claimText: "claim",
    message: "message",
    status: "open",
    source: "section-review",
    createdAt: NOW,
    updatedAt: NOW,
  };

  it("合法的新字段原样读出；旧 JSON（无新字段）照常可读", () => {
    const grounding = { quoteLocated: true, pages: [4], reportedPage: 3, location: "exact", pageSource: "unit", pageCorrected: true };
    const read = readFinding({ ...base, grounding, clusterId: "cluster-x", duplicateOf: "f-other", clusterSize: 2, artifactSuspect: true, artifactSuspectReason: "removed-header" });
    expect(read).toBeDefined();
    expect(read!.grounding).toEqual(grounding);
    expect(read!.duplicateOf).toBe("f-other");
    expect(read!.artifactSuspect).toBe(true);
    expect(readFinding(base)).toBeDefined();
  });

  it("新字段存在但非法 → 只丢弃非法标签，finding 本身保留（不因标签损坏丢问题）", () => {
    const read = readFinding({
      ...base,
      grounding: { location: "bogus", pages: "not-an-array" },
      artifactSuspect: "yes",
      duplicateOf: 5,
      clusterId: {},
    });
    expect(read).toBeDefined();
    expect(read!.grounding).toBeUndefined();
    expect(read!.artifactSuspect).toBeUndefined();
    expect(read!.duplicateOf).toBeUndefined();
    expect(read!.clusterId).toBeUndefined();
  });
});
