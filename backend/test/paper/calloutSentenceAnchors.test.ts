/**
 * 正文引用标记的确定性锚点（ReferenceExtractor；合成文本，无真实论文内容）。
 *
 * 失败形态：句子边界只认 ASCII 的 . ! ?，中文段落（。；）整段被当成「一句」，再被
 * 截到 600 字——截断处之后的标记在句子里找不到位置，引用与论断的对应关系随之丢失。
 * 这里锁定：每个 callout 带标记与句子的字符跨度；句子是真正的句子；跨页 / 跨行不断句；
 * 自成一体的小单元（题名 / 题注 / 公式 / 参考文献条目）不向外吞正文。
 */

import { describe, expect, it } from "vitest";
import { ReferenceExtractor } from "../../src/paper/ReferenceExtractor.js";
import type { PaperChunk, PaperDocument } from "../../src/paper/types.js";

function chunk(
  chunkId: string,
  sequence: number,
  text: string,
  options: { sectionId?: string; pageStart?: number; pageEnd?: number; units?: PaperChunk["units"] } = {},
): PaperChunk {
  return {
    chunkId,
    sequence,
    pageStart: options.pageStart ?? 1,
    pageEnd: options.pageEnd ?? options.pageStart ?? 1,
    sectionId: options.sectionId ?? "SEC02",
    text,
    charCount: text.length,
    ...(options.units !== undefined ? { units: options.units } : {}),
  };
}

function unit(page: number, start: number, end: number, role?: string): NonNullable<PaperChunk["units"]>[number] {
  return { page, start, end, ...(role !== undefined ? { role: role as NonNullable<NonNullable<PaperChunk["units"]>[number]>["role"] } : {}) };
}

/** 正文 chunk + 参考文献 chunk（[1]…[12]） */
function documentWith(body: PaperChunk[], count = 12): Pick<PaperDocument, "referencesSectionId" | "chunks"> {
  const refs = Array.from({ length: count }, (_, index) => `[${index + 1}] Author A, Author B. Synthetic reference title number ${index + 1}. Journal of Fixtures, 2020.`);
  return {
    referencesSectionId: "REF",
    chunks: [...body, chunk("CREF", 99, refs.join("\n\n"), { sectionId: "REF" })],
  };
}

const ZH_BODY =
  "知识图谱问答需要把自然语言问题映射到图上的实体与关系。早期工作把问题解析成逻辑表达式后再查询图数据库[1]，后来改为先检索候选子图再排序[2]。最近的方法用图神经网络编码邻域[3, 4]，并把关系路径当作序列来生成[5-7]。这些方法都依赖候选实体的链接质量；实体链接出错时，后续推理无法恢复[8]。";
const EN_BODY =
  "Question answering over knowledge graphs maps a natural language question to entities and relations. Early systems parsed the question into a logical form before issuing a database query [9]; later work retrieved candidate subgraphs first and ranked them afterwards [10]. Recent encoders reach 0.83 accuracy at 3.5 ms per question as reported by Smith et al. Does ranking help? Graph encoders improved accuracy by 2.1 points [11, 12].";

function extract(chunks: PaperChunk[]) {
  return new ReferenceExtractor().extract(documentWith(chunks));
}

describe("callout 句子锚点：中文句子按 。； 断句（不再是整段）", () => {
  it("每个标记的 sentence 是它所在的句子，并带 chunk 内的字符跨度", () => {
    const text = `0 引言\n\n${ZH_BODY}`;
    const headingEnd = "0 引言".length;
    const result = extract([
      chunk("C0001", 1, text, {
        units: [unit(1, 0, headingEnd, "heading"), unit(1, headingEnd, text.length, "body")],
      }),
    ]);
    // [1] [2] [3, 4] [5-7] [8]：五个标记
    expect(result.callouts).toHaveLength(5);
    const byLabel = new Map(result.callouts.map((callout) => [callout.references[0]!.label, callout]!));
    // [1] 与 [2] 在同一句（逗号不是句子边界）：句末共享支撑
    expect(byLabel.get("1")!.sentence).toBe(
      "早期工作把问题解析成逻辑表达式后再查询图数据库[1]，后来改为先检索候选子图再排序[2]。",
    );
    expect(byLabel.get("2")!.sentence).toBe(byLabel.get("1")!.sentence);
    expect(byLabel.get("2")!.markerStart).toBeGreaterThan(byLabel.get("1")!.markerEnd!);
    // 联合引用组与范围引用各是一个 callout
    expect(byLabel.get("3")!.references.map((relation) => relation.label)).toEqual(["3", "4"]);
    expect(byLabel.get("5")!.references.map((relation) => relation.label)).toEqual(["5", "6", "7"]);
    // [8]：分号之后的分句（分号前的断言没有引用，不属于这一句）
    expect(byLabel.get("8")!.sentence).toBe("实体链接出错时，后续推理无法恢复[8]。");
    // 句子里不再带标题前缀
    expect(result.callouts.every((callout) => !callout.sentence.startsWith("0 引言"))).toBe(true);
    // 跨度：标记跨度精确指向 chunk.text 里的标记；句子跨度夹住标记
    for (const callout of result.callouts) {
      expect(callout.markerStart).toBeDefined();
      expect(callout.sentenceStart).toBeDefined();
      expect(callout.sentenceEnd).toBeDefined();
      expect(text.slice(callout.markerStart!, callout.markerEnd!)).toBe(callout.rawText);
      expect(callout.sentenceStart!).toBeLessThan(callout.markerStart!);
      expect(callout.sentenceEnd!).toBeGreaterThan(callout.markerEnd!);
      // 句子文本就是原文字符跨度折叠空白后的结果
      expect(text.slice(callout.sentenceStart!, callout.sentenceEnd!).replace(/\s+/g, " ").trim()).toBe(callout.sentence);
    }
  });

  it("分号是分句边界：同段相邻分句里的引用不再归入同一句", () => {
    const text = "编码器用邻域聚合生成实体表示[1]；解码器把关系路径当作序列逐步生成[2]。";
    const result = extract([chunk("C0001", 1, text)]);
    expect(result.callouts).toHaveLength(2);
    expect(result.callouts[0]!.sentence).toBe("编码器用邻域聚合生成实体表示[1]；");
    expect(result.callouts[1]!.sentence).toBe("解码器把关系路径当作序列逐步生成[2]。");
  });
});

describe("callout 句子锚点：英文边界不被小数点与缩写打断", () => {
  it("小数（0.83 / 3.5）与 et al. 不是句子的起点", () => {
    const text = `1 Introduction\n\n${EN_BODY}`;
    const headingEnd = "1 Introduction".length;
    const result = extract([
      chunk("C0001", 1, text, {
        units: [unit(1, 0, headingEnd, "heading"), unit(1, headingEnd, text.length, "body")],
      }),
    ]);
    const byLabel = new Map(result.callouts.map((callout) => [callout.references[0]!.label, callout]));
    // 问号之后才是新句；「Does ranking help?」不并入
    expect(byLabel.get("11")!.sentence).toBe("Graph encoders improved accuracy by 2.1 points [11, 12].");
    // 分号分句；小数（0.83 / 3.5）与 et al. 都不是句子起点
    expect(byLabel.get("10")!.sentence).toBe("later work retrieved candidate subgraphs first and ranked them afterwards [10].");
    expect(byLabel.get("10")!.sentence).not.toContain("0.83");
    expect(byLabel.get("10")!.sentence).not.toContain("et al.");
    expect(byLabel.get("9")!.sentence).toBe("Early systems parsed the question into a logical form before issuing a database query [9];");
    expect(byLabel.get("9")!.sentence).not.toContain("Introduction");
  });
});

describe("callout 句子锚点：重复引用、顺序与不存在的编号", () => {
  it("同一句里同一编号出现两次 → 两个 callout，跨度不同；归组后两个标记各占其位", () => {
    const text = "门控单元按上下文调节信息流[8]，而全注意力会带来平方级开销[8]。";
    const result = extract([chunk("C0001", 1, text)]);
    expect(result.callouts).toHaveLength(2);
    expect(result.callouts[0]!.markerStart).not.toBe(result.callouts[1]!.markerStart);
    expect(text.slice(result.callouts[0]!.markerStart!, result.callouts[0]!.markerEnd!)).toBe("[8]");
    expect(text.slice(result.callouts[1]!.markerStart!, result.callouts[1]!.markerEnd!)).toBe("[8]");
  });

  it("引用顺序颠倒（先出现 [6] 后出现 [5]）按出现顺序落盘；不存在的编号仍是 invalid", () => {
    const text = "关系路径生成见文献[6]，实体表示见文献[5]。超出条目范围的编号[99]不参与语义核验。";
    const result = extract([chunk("C0001", 1, text)]);
    expect(result.callouts.map((callout) => callout.references[0]!.label)).toEqual(["6", "5", "99"]);
    expect(result.callouts[2]!.references[0]!.status).toBe("invalid");
    expect(result.callouts[2]!.sentence).toBe("超出条目范围的编号[99]不参与语义核验。");
  });
});

describe("callout 句子锚点：跨行 / 跨页 / 长句 / 自成一体的小单元", () => {
  it("跨页的段落不断句：标记在第 2 页，句子从第 1 页开始；callout 页码取标记所在页", () => {
    const first = "图神经网络编码实体的多跳邻域，";
    const second = "并在每一跳之后做残差连接[3]。";
    const text = first + second;
    const result = extract([
      chunk("C0002", 2, text, {
        pageStart: 1,
        pageEnd: 2,
        units: [unit(1, 0, first.length, "body"), unit(2, first.length, text.length, "body")],
      }),
    ]);
    expect(result.callouts).toHaveLength(1);
    expect(result.callouts[0]!.page).toBe(2);
    expect(result.callouts[0]!.sentence).toBe(text);
  });

  it("超过 600 字的句子：以标记为中心截取窗口，并如实标记截断", () => {
    const text = `${"前".repeat(400)}[2]${"后".repeat(400)}。`;
    const result = extract([chunk("C0001", 1, text)]);
    expect(result.callouts).toHaveLength(1);
    expect(result.callouts[0]!.sentenceTruncated).toBe(true);
    expect(result.callouts[0]!.sentence.length).toBeLessThanOrEqual(600);
    expect(result.callouts[0]!.sentence).toContain("[2]");
  });

  it("题注里的标记：句子限定在题注单元内，不吞前后正文", () => {
    const caption = "图2 邻域聚合示意，聚合方式沿用文献[4]。";
    const before = "正文在题注之前就结束了。";
    const after = "正文在题注之后继续，这里还有一个标记[5]。";
    const text = `${before}\n\n${caption}\n\n${after}`;
    const captionStart = before.length + 2;
    const afterStart = captionStart + caption.length + 2;
    const result = extract([
      chunk("C0001", 1, text, {
        units: [
          unit(1, 0, before.length, "body"),
          unit(1, captionStart, captionStart + caption.length, "caption"),
          unit(1, afterStart, text.length, "body"),
        ],
      }),
    ]);
    const byLabel = new Map(result.callouts.map((callout) => [callout.references[0]!.label, callout]));
    expect(byLabel.get("4")!.sentence).toBe(caption);
    expect(byLabel.get("5")!.sentence).toBe("正文在题注之后继续，这里还有一个标记[5]。");
  });

  it("旧产物（chunk 没有 units）：仍然给出句子与跨度", () => {
    const text = "早期方法先做实体链接再查询[1]。后续方法改成端到端生成[2]。";
    const result = extract([chunk("C0001", 1, text)]);
    expect(result.callouts[0]!.sentence).toBe("早期方法先做实体链接再查询[1]。");
    expect(text.slice(result.callouts[1]!.markerStart!, result.callouts[1]!.markerEnd!)).toBe("[2]");
  });
});
