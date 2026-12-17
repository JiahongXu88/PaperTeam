/**
 * 文本层审稿 × 视觉能力边界（确定性守卫，零模型）：
 *   - 只依据 PDF 文本层对版式 / 公式 / 图表呈现效果作出的判断 → 标记「待视觉核查」，
 *     不作为已确认的问题（审稿没有看渲染后的页面）；
 *   - 证据在正文文字里的公式语义问题（两处定义不一致、记号上下标不统一）不降级；
 *   - 解析器自己的上下标标记（_{…} / ^{…}）被当成论文里的 LaTeX 残留 → 点明来源；
 *   - 读取端：标记字段非法只丢弃标签，旧 JSON 原样可读。
 *
 * 全部为合成的审稿意见文本，不调用模型。
 */

import { describe, expect, it } from "vitest";

import { createFinding, readFinding, type ReviewFinding } from "../../src/review/finding.js";
import { assessFinding, assessFindings, visualCheckNote } from "../../src/review/findingEpistemic.js";

const NOW = "2026-12-17T00:00:00.000Z";
let seq = 0;

function finding(message: string, overrides: Partial<Parameters<typeof createFinding>[0]> = {}): ReviewFinding {
  seq += 1;
  return createFinding({
    findingId: `f-epi-${String(seq).padStart(3, "0")}`,
    category: "style",
    severity: "major",
    message,
    source: "section-review",
    now: NOW,
    sectionId: "SEC03",
    ...overrides,
  });
}

describe("文本层审稿对版式 / 渲染的判断：待视觉核查", () => {
  it("公式的排版判断（依据是线性转写的文本层）→ 待视觉核查", () => {
    const flagged = finding("式(2)排版错乱：分式的分子与分母被拆到两行，读者只能推测它的定义。", {
      claimText: "r_{ij} = max(1, b_{ij}) 1 , s_{ij} = max r_{ijl}. (2)",
    });
    expect(assessFinding(flagged)?.signals).toEqual(expect.arrayContaining(["layout-claim", "math-linearized"]));
    expect(assessFinding(finding("算法 1 的行号与正文粘连，缺少换行，缩进竖线混乱。"))).toBeDefined();
    expect(assessFinding(finding("贡献列表的三条正文都在句中被断行和空行打断，疑似排版残留。"))).toBeDefined();
    expect(assessFinding(finding("括号注释和前一句之间断开成了单独一段，排版不连贯。"))).toBeDefined();
  });

  it("解析器的上下标标记被当成论文里的 LaTeX 残留 → 待视觉核查，并点明标记来自解析器", () => {
    const flagged = finding("数据集名称在本节写作 LaTeX 形式「K^{3}-Set」，其他章节写作「K3-Set」，排版不统一。", {
      claimText: "K^{3}-Set",
    });
    expect(assessFinding(flagged)?.signals).toContain("parser-script-notation");
    const trace = finding("几处公式带有 LaTeX 转换痕迹，例如「M^{2}」，空格也不统一。", { claimText: "O(M ^{2}) 核枚举" });
    expect(assessFinding(trace)?.signals).toContain("parser-script-notation");
  });

  it("公式的语义问题（证据在正文文字里）不降级", () => {
    const inconsistent = finding("式(5) 与式(2) 对同一归一化因子的定义不一致：式(2) 的分母为 1+α，式(5) 写成 1−α，两处至少有一处有误。", {
      category: "consistency",
      claimText: "D_{i} = d_{i} / (1 + α)",
    });
    expect(assessFinding(inconsistent)).toBeUndefined();
    const notation = finding("记号书写不统一：式(7) 写作 x^{k}（上标），其他位置写作 x_{k}（下标）。", { category: "consistency" });
    expect(assessFinding(notation)).toBeUndefined();
  });

  it("图表外观判断（刻度 / 图例 / 线型），且审稿方自己说只看到了抽取文字 → 待视觉核查", () => {
    const ticks = finding(
      "从抽取出的图 2 文字看，横轴刻度间隔不均匀，图例文字与方法名混在一起；这可能只是抽取造成的假象，图像本身看不到，无法核验。",
      { severity: "info" },
    );
    expect(assessFinding(ticks)?.signals).toEqual(expect.arrayContaining(["self-hedged", "figure-appearance"]));
    const lineType = finding("图注说虚线表示历史回传，但这里只有图中文字的抽取结果，无法确认图形本身是否含虚线。", {
      category: "consistency",
    });
    expect(assessFinding(lineType)).toBeDefined();
  });

  it("提到抽取、但结论能由正文文字确认的意见不受影响", () => {
    expect(assessFinding(finding("表 4 的均值与正文不一致：表中为 3.2，正文写成 3.5。", { category: "consistency" }))).toBeUndefined();
    expect(assessFinding(finding("图例中的「共享分支」在正文没有定义。", { category: "consistency" }))).toBeUndefined();
  });

  it("技术用语里的常见动词不触发（丢失心跳 / 拆成子集 / 截断）", () => {
    const messages = [
      "节点丢失心跳后，算法 1 直接重置计时窗口，这一处理没有依据。",
      "实验把数据拆成两个子集分别统计，口径不统一。",
      "对长序列做截断后，指标只在短序列上有定义。",
    ];
    for (const message of messages) {
      expect(assessFinding(finding(message, { category: "academic", claimText: "v_{i} 的初值未说明" })), message).toBeUndefined();
    }
  });

  it("英文：typeset / garbled 判断同样标记；语义问题不受影响", () => {
    expect(assessFinding(finding("Equation (3) is garbled in the text layer: the fraction bar and the summation limits are misaligned."))?.signals).toContain(
      "layout-claim",
    );
    expect(assessFinding(finding("Equation (3) and Equation (5) define the same normalization factor differently."))).toBeUndefined();
  });

  it("视觉类目与已确定性核验的 finding 不参与（它们本来就看过图 / 机器可复核）", () => {
    const message = "公式排版错乱：分子分母错位。";
    expect(assessFinding(finding(message, { category: "visual", verificationStatus: "model_observation" }))).toBeUndefined();
    expect(assessFinding(finding(message, { verificationStatus: "verified_deterministic" }))).toBeUndefined();
  });
});

describe("assessFindings：逐条标注（只加字段，不改 severity / category，不删条目）", () => {
  const plain = finding("术语在首次出现时没有定义。", { category: "style", severity: "minor" });
  const layout = finding("算法 1 的行号与正文粘连，缺少换行。");
  const semantic = finding("式(5) 与式(2) 的定义不一致：分母一处为 1+α，一处为 1−α。", { category: "consistency" });

  it("被标记的条目加 visualCheckPending + 依据；其余保持同一对象（旧输出不变）；不改输入", () => {
    const input = [plain, layout, semantic];
    const output = assessFindings(input);
    expect(output[0]).toBe(plain);
    expect(output[1]).not.toBe(layout);
    expect(output[1]!.visualCheckPending).toBe(true);
    expect(output[1]!.visualCheckBasis).toEqual(["layout-claim"]);
    expect(output[1]!.severity).toBe("major");
    expect(output[1]!.category).toBe("style");
    expect(output[2]).toBe(semantic);
    expect(layout.visualCheckPending).toBeUndefined();
    expect(input).toHaveLength(3);
  });

  it("统一说明文字：待视觉核查 + 未经确认；解析器标记 / 公式转写各自点明", () => {
    const notation = assessFindings([finding("写作 LaTeX 形式「K^{3}-Set」，排版不统一。", { claimText: "K^{3}-Set" })])[0]!;
    const notationNote = visualCheckNote(notation);
    expect(notationNote).toContain("待视觉核查");
    expect(notationNote).toContain("未经确认");
    expect(notationNote).toContain("解析器给上下标加的标记");
    const formula = assessFindings([finding("式(2)排版错乱：分子与分母被拆到两行。", { claimText: "r_{ij} = max(1, b_{ij})" })])[0]!;
    const formulaNote = visualCheckNote(formula);
    expect(formulaNote).toContain("公式在文本层是线性转写的");
    expect(formulaNote).not.toContain("解析器给上下标加的标记");
    expect(visualCheckNote(plain)).toBeUndefined();
  });

  it("读取端：标记字段存在但非法 → 只丢弃非法标签；旧 JSON 原样可读", () => {
    const base: ReviewFinding = { ...finding("式(2)排版错乱。"), visualCheckPending: true, visualCheckBasis: ["layout-claim"] };
    expect(readFinding(base)).toEqual(base);
    const badSignal = readFinding({ ...base, visualCheckBasis: ["nope"] });
    expect(badSignal).toMatchObject({ visualCheckPending: true });
    expect(badSignal!.visualCheckBasis).toBeUndefined();
    const badFlag = readFinding({ ...base, visualCheckPending: "yes" });
    // 标记本身非法：依据字段一并丢弃（没有标记的依据没有意义）
    expect(badFlag!.visualCheckPending).toBeUndefined();
    expect(badFlag!.visualCheckBasis).toBeUndefined();
    const legacy = finding("术语没有定义。");
    expect(readFinding(legacy)).toEqual(legacy);
  });
});
