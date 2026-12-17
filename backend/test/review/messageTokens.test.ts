/**
 * 意见文本的 token 化与近重复判定（priorityView 近重复折叠、findingGrounding 同根因聚类共用）：
 *   - 西文按空白分词，与原口径完全一致；
 *   - 汉字 / 假名 / 谚文没有词界，按字二元组切分——只按空白切时一句中文整句只有一个 token，
 *     近重复判定对中文实际退化成精确重复；
 *   - 含汉字时，夹在其中的西文 / 数字 token（方法名、指标名、编号、数值）两边必须一致：
 *     对象不同就是不同的问题，不因措辞高度相似合并。
 *
 * 全部为合成意见文本。
 */

import { describe, expect, it } from "vitest";

import { nearDuplicate, tokenizeMessage } from "../../src/review/messageTokens.js";

function tokens(text: string): Set<string> {
  return tokenizeMessage(text).tokens;
}

describe("tokenizeMessage", () => {
  it("西文：与按空白分词完全一致（大小写归一、标点视作分隔）", () => {
    expect(tokens("Equation (3) is garbled in the text layer.")).toEqual(
      new Set(["equation", "3", "is", "garbled", "in", "the", "text", "layer"]),
    );
    expect(tokenizeMessage("Equation (3) is garbled").hasCjkBigrams).toBe(false);
  });

  it("汉字：连续段切成字二元组；标点处不跨界；单个汉字自成一个 token", () => {
    expect(tokens("式(2)排版错乱，读者难以还原")).toEqual(
      new Set(["式", "2", "排版", "版错", "错乱", "读者", "者难", "难以", "以还", "还原"]),
    );
  });

  it("中西混排：夹在汉字里的西文 / 数字是独立的词 token（二元组不跨文字系统）", () => {
    const result = tokenizeMessage("缺少与 SORT 基线的耗时对比（含 v2 版本）");
    expect(result.words).toEqual(new Set(["sort", "含", "v2"]));
    expect(result.tokens).toEqual(
      new Set(["缺少", "少与", "sort", "基线", "线的", "的耗", "耗时", "时对", "对比", "含", "v2", "版本"]),
    );
    expect(result.hasCjkBigrams).toBe(true);
  });

  it("假名 / 谚文同样按字二元组；希腊字母等其它文字按西文词处理", () => {
    expect(tokens("計算する")).toEqual(new Set(["計算", "算す", "する"]));
    expect(tokens("계산한다")).toEqual(new Set(["계산", "산한", "한다"]));
    const greek = tokenizeMessage("αβ γδ 的取值");
    expect(greek.words).toEqual(new Set(["αβ", "γδ"]));
    expect(greek.tokens).toEqual(new Set(["αβ", "γδ", "的取", "取值"]));
  });
});

describe("nearDuplicate", () => {
  it("纯西文：沿用 token Jaccard ≥ 0.8（差一个普通词仍算近重复；改写不算）", () => {
    const base = tokenizeMessage("The ablation study does not include a comparison with the naive baseline method.");
    const oneWord = tokenizeMessage("The ablation study does not provide a comparison with the naive baseline method.");
    const rewritten = tokenizeMessage("The ablation study omits any comparison against the naive baseline method.");
    expect(nearDuplicate(base, oneWord)).toBe(true);
    expect(nearDuplicate(base, rewritten)).toBe(false);
  });

  it("汉字：措辞只差一两个字 → 近重复；改写（意思相近、用词不同）→ 不是", () => {
    const base = tokenizeMessage("实验只在一个合成数据集上运行，缺少与朴素基线的耗时对比");
    expect(nearDuplicate(base, tokenizeMessage("实验只在一个合成数据集上运行，缺少与朴素基线的耗时比较"))).toBe(true);
    expect(nearDuplicate(base, tokenizeMessage("验证仅基于单一人造数据，也没有报告运行开销"))).toBe(false);
  });

  it("含汉字时夹在其中的西文 / 数字 token 必须一致：编号 / 数值 / 方法名不同 = 不同意见", () => {
    const pairs: Array<[string, string]> = [
      ["算法 2 的终止条件没有说明，循环可能在空输入上不结束", "算法 5 的终止条件没有说明，循环可能在空输入上不结束"],
      ["表 3 的均值与正文相差 0.4，需要对齐", "表 3 的均值与正文相差 0.7，需要对齐"],
      ["缺少与 SORT 基线的耗时对比，无法判断加速比", "缺少与 NAIVE 基线的耗时对比，无法判断加速比"],
      ["式 3 没有给出适用条件的说明", "表 3 没有给出适用条件的说明"],
    ];
    for (const [first, second] of pairs) {
      expect(nearDuplicate(tokenizeMessage(first), tokenizeMessage(second)), first).toBe(false);
    }
    // 同一个对象、措辞相近 → 近重复
    expect(
      nearDuplicate(tokenizeMessage("缺少与 SORT 基线的耗时对比，无法判断加速比"), tokenizeMessage("缺少与 SORT 基线的耗时对比，无法判断加速率")),
    ).toBe(true);
  });

  it("空文本 / 无共同 token 不算近重复（对称）", () => {
    const empty = tokenizeMessage("");
    expect(nearDuplicate(empty, empty)).toBe(false);
    const a = tokenizeMessage("术语没有定义");
    const b = tokenizeMessage("表格缺少单位说明");
    expect(nearDuplicate(a, b)).toBe(false);
    expect(nearDuplicate(b, a)).toBe(false);
  });
});
