/**
 * expectedFileForAuditSection：审计节 → 重建稿章节文件的序号提示，必须与 PaperReconstructor
 * 的正文节口径逐条一致（排除 References / 摘要 / 全部 front-matter 合成节 / 过短节）。
 * 口径不一致时，双语论文的英文摘要节会占掉一个序号，后面每一节都指到下一个文件。
 */
import { describe, expect, it } from "vitest";

import type { PaperDocument, PaperSection } from "../../src/paper/types.js";
import { expectedFileForAuditSection, type ProjectionFile } from "../../src/target/TargetAuditRevisionService.js";

function section(sectionId: string, title: string, source: PaperSection["source"]): PaperSection {
  return { sectionId, title, level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source };
}

describe("expectedFileForAuditSection", () => {
  const texts: Array<[sectionId: string, char: string]> = [
    ["SEC01", "x"],
    ["SEC02", "y"],
    ["SEC03", "z"],
    ["SEC04", "w"],
    ["SEC05", "v"],
    ["SEC06", "r"],
  ];
  const document = {
    sections: [
      section("SEC01", "摘要", "front-matter"),
      section("SEC02", "Abstract", "front-matter"),
      section("SEC03", "引言", "toc"),
      section("SEC04", "方法", "toc"),
      section("SEC05", "结论", "toc"),
      section("SEC06", "References", "heading-pattern"),
    ],
    chunks: texts.map(([sectionId, char], index) => {
      const text = char.repeat(300);
      return { chunkId: `C${String(index + 1).padStart(4, "0")}`, sequence: index + 1, pageStart: 1, pageEnd: 1, sectionId, text, charCount: text.length };
    }),
    abstractSectionId: "SEC01",
    referencesSectionId: "SEC06",
  } as unknown as PaperDocument;
  const files: ProjectionFile[] = ["sections/sec01.tex", "sections/sec02.tex", "sections/sec03.tex"].map((relativePath) => ({
    relativePath,
    content: "",
  }));

  it("front-matter 合成节不占章节文件序号：正文三节依次对应 sec01 / sec02 / sec03", () => {
    expect(expectedFileForAuditSection(document, "SEC03", files)).toBe("sections/sec01.tex");
    expect(expectedFileForAuditSection(document, "SEC04", files)).toBe("sections/sec02.tex");
    expect(expectedFileForAuditSection(document, "SEC05", files)).toBe("sections/sec03.tex");
  });

  it("摘要节、英文摘要节、References 节、不存在的节都不对应任何章节文件", () => {
    expect(expectedFileForAuditSection(document, "SEC01", files)).toBeUndefined();
    expect(expectedFileForAuditSection(document, "SEC02", files)).toBeUndefined();
    expect(expectedFileForAuditSection(document, "SEC06", files)).toBeUndefined();
    expect(expectedFileForAuditSection(document, "SEC99", files)).toBeUndefined();
  });
});
