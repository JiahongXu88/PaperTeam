/**
 * 分章节审阅指令措辞（prompt 文本，不涉及模型 / 参数）：
 * 需要上下文之外材料的判断必须写成显式标注「局部无法验证」的问题，
 * 不得写成已确认缺陷，不得编造替换值 / 替换引用；这类意见仍然要提出（不是压制）。
 */

import { describe, expect, it } from "vitest";

import { SECTION_BATCH_REVIEW_INSTRUCTION, SECTION_REVIEW_INSTRUCTION } from "../../src/paper/SectionReviewService.js";

const INSTRUCTIONS: Array<[string, string]> = [
  ["单节", SECTION_REVIEW_INSTRUCTION],
  ["批式", SECTION_BATCH_REVIEW_INSTRUCTION],
];

describe("section review 指令：局部无法验证的判断必须显式标注", () => {
  for (const [label, instruction] of INSTRUCTIONS) {
    it(`${label}：包含「局部无法验证」规则、禁止编造替换值 / 引用、且不压制这类意见`, () => {
      expect(instruction).toContain("局部无法验证");
      // 必须以问题 / 疑问形式提出，而不是确认缺陷
      expect(instruction).toMatch(/问题|疑问|以问句/);
      expect(instruction).toMatch(/不得(写成|表述为|当作)[^。]*确认(的)?缺陷|不能[^。]*确认为缺陷/);
      // 不得编造替换值 / 引用
      expect(instruction).toMatch(/不得编造|不要编造|禁止编造/);
      expect(instruction).toMatch(/替换值|替代值|改写的数值/);
      expect(instruction).toMatch(/引用|文献/);
      // 这类意见仍然要提出
      expect(instruction).toMatch(/仍然(要|应当|需要|必须)(提出|报告|输出)|仍应(提出|报告)/);
      // 覆盖的上下文外材料类别
      expect(instruction).toContain("其他章节");
      expect(instruction).toMatch(/未纳入(的)?(表格|表)/);
      expect(instruction).toContain("被引文献");
    });

    it(`${label}：结构化输出格式与「无法核验」要求保持不变（未改模型 / 参数契约）`, () => {
      expect(instruction).toContain('{"findings": [');
      expect(instruction).toContain('"claimText"');
      expect(instruction).toContain("无法核验");
      expect(instruction).toContain('{"findings": []}');
    });
  }

  it("单节与批式指令的 JSON 字段清单未被删改（sectionId 仅批式必填）", () => {
    const fields = (text: string) => [...text.matchAll(/"(\w+)":/g)].map((match) => match[1]);
    expect(fields(SECTION_REVIEW_INSTRUCTION)).toEqual([
      "findings",
      "category",
      "severity",
      "page",
      "chunkId",
      "claimText",
      "message",
      "suggestion",
      "findings",
    ]);
    expect(fields(SECTION_BATCH_REVIEW_INSTRUCTION)).toEqual([
      "findings",
      "sectionId",
      "category",
      "severity",
      "page",
      "chunkId",
      "claimText",
      "message",
      "suggestion",
      "findings",
    ]);
  });
});
