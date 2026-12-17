/**
 * M-QuickReview Module D：ReferenceExtractor v5 回归（确定性，无网络）。
 *
 * 真实 Quick Review run（公开书目数据）暴露的提取缺陷：
 *   - 中文句点式条目（`作者，作者. 题名. 刊名, 卷(期):页, 年.`）标题被取成刊名段、
 *     作者不按全角逗号切分、换行处的汉字间残留空格（「计 算机」）；
 *   - 行尾断词的软连字符（U+00AD）留在英文标题里（「Associ­ating」）；
 *   - 「…, 2027. Online 29 October 2026.」把在线年份 2026 当成出版年；
 *   - References 条目与正文 callout 一律报告所在 chunk 的首页。
 */

import { describe, expect, it } from "vitest";

import { REFERENCE_EXTRACTION_VERSION, ReferenceExtractor, parseReferenceFields } from "../../src/paper/ReferenceExtractor.js";
import type { PaperChunk, PaperDocument } from "../../src/paper/types.js";

const SOFT_HYPHEN = "­";

function document(options: { referencesChunks: PaperChunk[]; bodyChunks?: PaperChunk[] }): PaperDocument {
  return {
    schemaVersion: 1,
    projectId: "p-v5",
    documentId: "paper-1",
    originalFileName: "x.pdf",
    bytes: 1,
    sha256: "a".repeat(64),
    parse: { parserId: "test", parsedAt: "2026-12-16T00:00:00.000Z", durationMs: 1, pageCount: 18, extractionQuality: "good" },
    pages: Array.from({ length: 18 }, (_, index) => ({ pageId: `P${String(index + 1).padStart(3, "0")}`, pageNumber: index + 1, text: "", charCount: 0 })),
    sections: [
      { sectionId: "SEC01", title: "Introduction", level: 1, pageStart: 1, pageEnd: 2, charCount: 0, source: "toc" },
      { sectionId: "SEC26", title: "References", level: 1, pageStart: 17, pageEnd: 18, charCount: 0, source: "toc" },
    ],
    chunks: [...(options.bodyChunks ?? []), ...options.referencesChunks],
    referencesSectionId: "SEC26",
    ingestedAt: "2026-12-16T00:00:00.000Z",
  } as PaperDocument;
}

function chunk(
  chunkId: string,
  sequence: number,
  sectionId: string,
  pageStart: number,
  pageEnd: number,
  text: string,
  units?: PaperChunk["units"],
): PaperChunk {
  return { chunkId, sequence, pageStart, pageEnd, sectionId, text, charCount: text.length, ...(units !== undefined ? { units } : {}) } as PaperChunk;
}

/** 把一段文本按页切成两段并生成首尾相接的 units（模拟跨页 chunk） */
function pageSplit(chunkId: string, sequence: number, sectionId: string, firstPage: number, head: string, tail: string): PaperChunk {
  const text = head + tail;
  return chunk(chunkId, sequence, sectionId, firstPage, firstPage + 1, text, [
    { page: firstPage, start: 0, end: head.length },
    { page: firstPage + 1, start: head.length, end: text.length },
  ]);
}

/** 真实 run 的中文条目：换行落在「计」「算」之间（pymupdf 拆成两个 block） */
const LIU_ENTRY_BLOCKS = [
  "[7] 刘玉杰，窦长红，赵其鲁，李宗民. 基于状态预测和运动结构的在线多目标跟踪. 计",
  "算机辅助设计与图形学学报, 30(2):289–297, 2018.",
];

describe("ReferenceExtractor v5：中文句点式条目", () => {
  it("作者按全角逗号切分；标题是作者段之后的那一段（不是刊名）；刊名 / 年份各自成字段", () => {
    const { references } = new ReferenceExtractor().extract(
      document({ referencesChunks: [chunk("C0027", 1, "SEC26", 17, 17, LIU_ENTRY_BLOCKS.join("\n\n"))] }),
    );
    expect(references).toHaveLength(1);
    const reference = references[0]!;
    expect(reference.authors).toEqual(["刘玉杰", "窦长红", "赵其鲁", "李宗民"]);
    expect(reference.title).toBe("基于状态预测和运动结构的在线多目标跟踪");
    expect(reference.venue).toBe("计算机辅助设计与图形学学报");
    expect(reference.year).toBe(2018);
    expect(reference.rawText).toContain("计算机辅助设计与图形学学报, 30(2):289–297, 2018.");
    expect(reference.rawText).not.toContain("计 算机");
  });

  it("parseReferenceFields 直接解析：单行中文句点式；作者分隔符 ， , 、 ; ； 都认", () => {
    const fields = parseReferenceFields(
      "刘玉杰，窦长红，赵其鲁，李宗民. 基于状态预测和运动结构的在线多目标跟踪. 计算机辅助设计与图形学学报, 30(2):289–297, 2018.",
    );
    expect(fields.authors).toEqual(["刘玉杰", "窦长红", "赵其鲁", "李宗民"]);
    expect(fields.title).toBe("基于状态预测和运动结构的在线多目标跟踪");
    expect(fields.venue).toBe("计算机辅助设计与图形学学报");
    expect(fields.year).toBe(2018);
    expect(fields.onlineYear).toBeUndefined();

    const mixed = parseReferenceFields("张三、李四; 王五，赵六. 基于检测的多目标跟踪综述. 计算机学报, 2021, 44(3): 1-20.");
    expect(mixed.authors).toEqual(["张三", "李四", "王五", "赵六"]);
    expect(mixed.title).toBe("基于检测的多目标跟踪综述");
    expect(mixed.venue).toBe("计算机学报");
    expect(mixed.year).toBe(2021);
  });

  it("汉字之间的换行 / 两端对齐空格被拼回（References 节内）；拉丁词之间与「汉字 拉丁」之间的空格保留", () => {
    const text = [
      "[1] 张三, 李四. 基于 检测 的 多目标 跟踪\n\n综述. 计算 机学报, 2021.",
      "[2] Wang Lei, 张三. A study of MOT 综述. 计算机学报, 2020.",
    ].join("\n\n");
    const { references } = new ReferenceExtractor().extract(document({ referencesChunks: [chunk("C0001", 1, "SEC26", 17, 17, text)] }));
    expect(references[0]?.rawText).toContain("基于检测的多目标跟踪综述");
    expect(references[0]?.rawText).toContain("计算机学报, 2021");
    expect(references[0]?.title).toBe("基于检测的多目标跟踪综述");
    // 拉丁词间空格、拉丁-汉字边界空格不动
    expect(references[1]?.rawText).toContain("Wang Lei, 张三. A study of MOT 综述.");
    expect(references[1]?.title).toBe("A study of MOT 综述");
  });

  it("既有版式不回归：IEEE 引号标题 / GB/T [J] / CJIG author-year / 英文句点式启发式", () => {
    const ieee = parseReferenceFields(
      "C.-Y. Wang, A. Bochkovskiy, and H.-Y. M. Liao, “Yolov7: Trainable bag-of-freebies sets new state-of-the-art for real-time object detectors,” in Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition, 2023, pp. 7464–7475.",
    );
    expect(ieee.title).toBe("Yolov7: Trainable bag-of-freebies sets new state-of-the-art for real-time object detectors");
    expect(ieee.authors).toEqual(["C.-Y. Wang", "A. Bochkovskiy", "H.-Y. M. Liao"]);
    const gbt = parseReferenceFields("张三, 李四. 基于检测的多目标跟踪综述[J]. 计算机学报, 2021, 44(3): 1-20.");
    expect(gbt.title).toBe("基于检测的多目标跟踪综述");
    expect(gbt.authors).toEqual(["张三", "李四"]);
    expect(gbt.year).toBe(2021);
    const cjig = parseReferenceFields(
      "Baek Y， Lee B， Han D， Yun S and Lee H. 2019. Character region awareness for text detection//Proceedings of 2019 IEEE/CVF Conference on Computer Vision and Pattern Recognition. Long Beach， USA： IEEE： 9357-9366 ［DOI： 10.1109/CVPR.2019.00959］",
    );
    expect(cjig.title).toBe("Character region awareness for text detection");
    expect(cjig.authors?.[0]).toBe("Baek Y");
    expect(cjig.year).toBe(2019);
    // 英文条目不走中文句点式解析（既有启发式结果不变）
    const english = parseReferenceFields("Du R. Rate limited but real. Journal of Recovery, 2026.");
    expect(english.title).toBe("Journal of Recovery, 2026.");
  });
});

describe("ReferenceExtractor v5：软连字符与断词", () => {
  const blocks = [
    "[1] Yifu Zhang, Peize Sun, Yi Jiang, Dongdong Yu, Fucheng Weng, Zehuan Yuan, Ping\nLuo, Wenyu Liu, and Xinggang Wang. ByteTrack: Multi-Object Tracking by Associ-\n\nating Every Detection Box. In Computer Vision – ECCV 2022, pages 1–21, 2022.",
    "[2] Y. Zhang, P. Sun, Y. Jiang, D. Yu, F. Weng, Z. Yuan,\nP. Luo, W. Liu, and X. Wang, “Byte-\n\ntrack: Multi-object tracking by associating every detection box,” in Proceedings of the European Conference on Computer Vision (ECCV), 2022, pp. 1–21.",
    "[3] N. Wojke, A. Bewley, and D. Paulus, “Simple online and\nrealtime tracking with a deep as-\n\nsociation metric,” in Proceedings of the IEEE International Conference on Image Processing (ICIP), 2017, pp. 3645–3649.",
  ].join("\n\n");

  it("标题 / 原文不再含 U+00AD（直接拼合），断词位置保留连字符的形态作为检索备选 titleAlternatives", () => {
    const { references } = new ReferenceExtractor().extract(document({ referencesChunks: [chunk("C0002", 1, "SEC26", 17, 17, blocks)] }));
    expect(references.map((r) => r.title)).toEqual([
      "ByteTrack: Multi-Object Tracking by Associating Every Detection Box",
      "Bytetrack: Multi-object tracking by associating every detection box",
      "Simple online and realtime tracking with a deep association metric",
    ]);
    for (const reference of references) {
      expect(reference.rawText.includes(SOFT_HYPHEN)).toBe(false);
      expect(reference.title?.includes(SOFT_HYPHEN)).toBe(false);
    }
    expect(references.map((r) => r.titleAlternatives)).toEqual([
      ["ByteTrack: Multi-Object Tracking by Associ-ating Every Detection Box"],
      ["Byte-track: Multi-object tracking by associating every detection box"],
      ["Simple online and realtime tracking with a deep as-sociation metric"],
    ]);
    // 已拍平的 ASCII 连字符形态（"Multi- Object"）不猜：保持原样
    const flat = parseReferenceFields(
      "Che Z, Li G. HOTA: A Higher Order Metric for Evaluating Multi- Object Tracking. International Journal of Computer Vision, 129:548–578, 2021.",
    );
    expect(flat.title).toBe("HOTA: A Higher Order Metric for Evaluating Multi- Object Tracking");
  });
});

describe("ReferenceExtractor v5：刊期年份 vs 在线发表年份", () => {
  it("「…, 2027. Online 29 October 2026.」→ year 2027、onlineYear 2026、onlineDate 2026-10-29", () => {
    const fields = parseReferenceFields(
      "Wenjing Gao and Nan Zou. A progressive uncertainty suppression framework for online multi-object tracking under camera ego-motion. Image and Vision Computing, 177:106254, 2027. Online 29 October 2026.",
    );
    expect(fields.year).toBe(2027);
    expect(fields.onlineYear).toBe(2026);
    expect(fields.onlineDate).toBe("2026-10-29");
    expect(fields.title).toBe("A progressive uncertainty suppression framework for online multi-object tracking under camera ego-motion");
  });

  it("在线发表标注在刊期年份之前 / 其它写法（Published online / Epub / 网络出版日期）同样识别；无在线标注时行为不变", () => {
    const before = parseReferenceFields(
      "J. Doe. A paper published online first. Journal of Tests, 10(2):1-9, 2026. Published online: 2025-01-15.",
    );
    expect(before.year).toBe(2026);
    expect(before.onlineYear).toBe(2025);
    expect(before.onlineDate).toBe("2025-01-15");
    const epub = parseReferenceFields("J. Doe. Another paper title here. New England Journal of Tests, 2026 Oct 29. Epub 2026 Oct 29.");
    expect(epub.year).toBe(2026);
    expect(epub.onlineYear).toBe(2026);
    const chinese = parseReferenceFields("张三, 李四. 基于检测的综述. 计算机学报, 2021, 44(3): 1-20. 网络出版日期: 2020-06-15.");
    expect(chinese.year).toBe(2021);
    expect(chinese.onlineDate).toBe("2020-06-15");
    const plain = parseReferenceFields(
      "Vaswani, A., Shazeer, N., Parmar, N. Attention is all you need. In Advances in Neural Information Processing Systems, 2017.",
    );
    expect(plain.year).toBe(2017);
    expect(plain.onlineYear).toBeUndefined();
    expect(plain.onlineDate).toBeUndefined();
  });

  it("只有在线年份、没有刊期年份时仍给出 year（不丢年份）", () => {
    const both = parseReferenceFields("J. Doe. A paper with only an online date. Journal of Tests, 2026. Available online 12 March 2025.");
    expect(both.year).toBe(2026);
    expect(both.onlineYear).toBe(2025);
    const only = parseReferenceFields("J. Doe. A paper with only an online date and no issue year. Available online 12 March 2025.");
    expect(only.year).toBe(2025);
    expect(only.onlineDate).toBe("2025-03-12");
  });
});

describe("ReferenceExtractor v5：逐条页码（chunk.units）", () => {
  it("References 条目报告自己起始所在的页（跨页 chunk），而不是章节首页", () => {
    const head =
      "[1] Alpha Author. First paper title here. Journal of Tests, 2019.\n\n[2] Beta Author. Second paper title here. Journal of Tests, 2020.\n\n[3] Gamma Author. Third paper title";
    const tail = " spans the page break. Journal of Tests, 2021.\n\n[4] Delta Author. Fourth paper title here. Journal of Tests, 2022.";
    const { references } = new ReferenceExtractor().extract(
      document({ referencesChunks: [pageSplit("C0002", 1, "SEC26", 4, head, tail)] }),
    );
    expect(references.map((r) => r.number)).toEqual([1, 2, 3, 4]);
    // [3] 起始于第 4 页、跨到第 5 页 → 报告起始页 4；[4] 在第 5 页
    expect(references.map((r) => r.page)).toEqual([4, 4, 4, 5]);
    expect(references[2]?.rawText).toContain("spans the page break");
  });

  it("换行归一化（断词修复 / 空白折叠）不改变页码定位", () => {
    // 第 5 页开头的条目含行尾断词与不换行空格：归一化后长度变化，页码仍按原文位置
    const head = "[1] Alpha Author. First paper title here. Journal of Tests, 2019.";
    const tail = "\n\n[2] Beta A uthor. Second paper title with associ-\n\nation metric. Journal of Tests, 2020.";
    const { references } = new ReferenceExtractor().extract(
      document({ referencesChunks: [pageSplit("C0002", 1, "SEC26", 4, head, tail)] }),
    );
    expect(references.map((r) => r.page)).toEqual([4, 5]);
  });

  it("无 chunk.units 的旧产物退回 chunk.pageStart；units 覆盖不到偏移时也退回", () => {
    const text = "[1] Alpha Author. First paper title here. 2019.\n\n[2] Beta Author. Second paper title here. 2020.";
    const legacy = new ReferenceExtractor().extract(document({ referencesChunks: [chunk("C0002", 1, "SEC26", 17, 18, text)] }));
    expect(legacy.references.map((r) => r.page)).toEqual([17, 17]);
    const broken = chunk("C0002", 1, "SEC26", 4, 5, text, [{ page: 4, start: 0, end: 1 }]);
    const fallback = new ReferenceExtractor().extract(document({ referencesChunks: [broken] }));
    expect(fallback.references.map((r) => r.page)).toEqual([4, 4]);
  });

  it("正文 callout 报告引用标记所在页（跨页 chunk）", () => {
    const head = "Layer normalization stabilizes training [1]. Prior attention was content-based [2, 3].\nSeveral improvements were proposed [4-6]. A bogus marker [99] appears here.\n";
    const tail = "On the next page the authors compare [1] again. Vaswani introduced it (Vaswani et al., 2017).";
    const bodyChunk = pageSplit("C0001", 0, "SEC01", 1, head, tail);
    const referencesChunk = chunk(
      "C0002",
      1,
      "SEC26",
      17,
      17,
      [
        "[1] Jimmy Lei Ba, Jamie Ryan Kiros, and Geoffrey E Hinton. Layer normalization. arXiv preprint arXiv:1607.06450, 2016.",
        "[2] Dzmitry Bahdanau, Kyunghyun Cho, and Yoshua Bengio. Neural machine translation by jointly learning to align and translate. CoRR, abs/1409.0473, 2014.",
        "[3] Vitaly Kurin and Peter Bender. No DOI in this entry at all, just a plain citation. 2020.",
        "[4] Zhang Wei and Müller Hans-Jöachim. Über die Aufmerksamkeitsmechanismen in neuronalen Netzen. In Proceedings of Beispielkonferenz, 2019.",
        "[5] Vaswani Ashish, Shazeer Noam, and Parmar Niki. Attention is all you need. In Advances in Neural Information Processing Systems, 2017. doi:10.5555/3294771.3295065",
        "[6] Luong Minh-Thang and Manning Christopher. Stanford neural machine translation. 2015.",
      ].join("\n\n"),
    );
    const { callouts } = new ReferenceExtractor().extract(document({ bodyChunks: [bodyChunk], referencesChunks: [referencesChunk] }));
    const numeric = callouts.filter((c) => c.style === "numeric");
    expect(numeric.map((c) => [c.rawText, c.page])).toEqual([
      ["[1]", 1],
      ["[2, 3]", 1],
      ["[4-6]", 1],
      ["[99]", 1],
      ["[1]", 2],
    ]);
    expect(callouts.find((c) => c.style === "author-year")?.page).toBe(2);
    // 旧产物（无 units）：退回 pageStart
    const legacy = new ReferenceExtractor().extract(
      document({ bodyChunks: [chunk("C0001", 0, "SEC01", 1, 2, head + tail)], referencesChunks: [referencesChunk] }),
    );
    expect(legacy.callouts.every((c) => c.page === 1)).toBe(true);
  });
});

describe("提取算法版本", () => {
  // v6：callout 句子按全角句末标点定位并带字符跨度（见 calloutSentenceAnchors.test.ts）；
  // 旧提取结果没有跨度，下次 extract 自动重提
  it("REFERENCE_EXTRACTION_VERSION 升到 v6（旧提取结果自动重提）", () => {
    expect(REFERENCE_EXTRACTION_VERSION).toMatch(/^v6\.n\d+$/);
  });
});
