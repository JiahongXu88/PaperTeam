/**
 * M15.12 B3 — priorityView（top-K 优先视图）单元测试：
 * 确定性排序、精确/语义去重折叠、serious/meta 标记、k 截断、不改输入 findings。
 */

import { describe, expect, it } from "vitest";
import { buildPriorityView } from "../../src/review/priorityView.js";
import { createFinding, type ReviewFinding } from "../../src/review/finding.js";

let seq = 0;
function finding(input: Partial<Parameters<typeof createFinding>[0]>): ReviewFinding {
  seq += 1;
  return createFinding({
    findingId: `f-test-${String(seq).padStart(3, "0")}`,
    category: "academic",
    severity: "minor",
    message: "m",
    source: "section-review",
    now: "2026-10-29T00:00:00.000Z",
    sectionId: "SEC01",
    ...input,
  });
}

describe("buildPriorityView", () => {
  it("severity 降序 → 类目权重降序 → findingId 升序（全确定性）", () => {
    const styleMajor = finding({ category: "style", severity: "major", message: "风格问题" });
    const academicMajor = finding({ category: "academic", severity: "major", message: "学术问题" });
    const academicCritical = finding({ category: "academic", severity: "critical", message: "严重学术问题" });
    const view = buildPriorityView([styleMajor, academicMajor, academicCritical], 10);
    expect(view.items.map((i) => i.findingId)).toEqual([
      academicCritical.findingId,
      academicMajor.findingId,
      styleMajor.findingId,
    ]);
  });

  it("同类目同义 message（Jaccard ≥0.8）折叠；折叠数登记", () => {
    const a = finding({ category: "academic", severity: "major", message: "消融实验不足，缺少关键组件的对照" });
    const b = finding({ category: "academic", severity: "major", message: "消融实验不足，缺少关键组件的对照！" });
    const c = finding({ category: "academic", severity: "minor", message: "完全不同的另一个问题：数据集划分未说明" });
    const view = buildPriorityView([a, b, c], 10);
    expect(view.items).toHaveLength(2);
    expect(view.dedupCollapsed).toBe(1);
  });

  it("精确重复折叠保留 severity 更高者", () => {
    const minor = finding({ category: "style", severity: "minor", message: "术语大小写不一致" });
    const critical = finding({ category: "style", severity: "critical", message: "术语大小写不一致" });
    const view = buildPriorityView([minor, critical], 10);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]!.severity).toBe("critical");
    expect(view.dedupCollapsed).toBe(1);
  });

  it("serious = critical/major；meta = fullpaper-review 来源", () => {
    const meta = finding({
      category: "academic",
      severity: "critical",
      message: "目标与实验错位",
      source: "fullpaper-review",
    });
    const small = finding({ category: "style", severity: "info", message: "排版小问题" });
    const view = buildPriorityView([meta, small], 10);
    expect(view.items[0]!.serious).toBe(true);
    expect(view.items[0]!.meta).toBe(true);
    expect(view.items[1]!.serious).toBe(false);
    expect(view.items[1]!.meta).toBe(false);
    expect(view.seriousCount).toBe(1);
    expect(view.metaCount).toBe(1);
  });

  it("k 截断；风格小项不挤占前排（severity 优先）", () => {
    const findings = [
      ...Array.from({ length: 12 }, (_, i) => finding({ category: "style", severity: "info", message: `风格问题 ${i}` })),
      finding({ category: "academic", severity: "critical", message: "严重问题" }),
    ];
    const view = buildPriorityView(findings, 10);
    expect(view.items).toHaveLength(10);
    expect(view.items[0]!.severity).toBe("critical");
    expect(view.items.filter((i) => i.severity === "info")).toHaveLength(9);
  });

  it("确定性：输入顺序打乱结果不变；不改输入数组", () => {
    const findings = [
      finding({ category: "academic", severity: "major", message: "A 问题" }),
      finding({ category: "fact", severity: "critical", message: "B 问题" }),
      finding({ category: "consistency", severity: "major", message: "C 问题" }),
    ];
    const view1 = buildPriorityView(findings, 10);
    const view2 = buildPriorityView([...findings].reverse(), 10);
    expect(view1.items.map((i) => i.findingId)).toEqual(view2.items.map((i) => i.findingId));
    expect(findings).toHaveLength(3);
  });
});

describe("M15.13 A3：retention 诚实分母字段（poolSize/seriousPool/metaPool）", () => {
  it("top-K 截断时池计数 = 去重池全量；seriousPool/metaPool 与池口径一致", () => {
    const findings = [
      ...Array.from({ length: 8 }, (_, i) => finding({ category: "style", severity: "info", message: `风格问题 ${i}` })),
      finding({ category: "academic", severity: "critical", message: "严重学术问题" }),
      finding({ category: "academic", severity: "major", message: "目标与实验错位", source: "fullpaper-review" }),
    ];
    const view = buildPriorityView(findings, 5);
    expect(view.items).toHaveLength(5);
    expect(view.poolSize).toBe(10); // 无重复 → 池 = 全量 findings
    expect(view.seriousPoolCount).toBe(2);
    expect(view.metaPoolCount).toBe(1);
    // top-K 内 serious 计数 ≤ 池内 serious 计数（分母/分子口径分离可审计）
    expect(view.seriousCount).toBeLessThanOrEqual(view.seriousPoolCount);
    expect(view.metaCount).toBeLessThanOrEqual(view.metaPoolCount);
  });
});

describe("待视觉核查的条目（文本层审稿对版式 / 渲染的判断，未经确认）", () => {
  it("同严重度内排到未标记的条目之后，并带标记；池内计数如实登记；不改输入对象", () => {
    const visual = finding({
      findingId: "f-visual-001",
      category: "consistency",
      severity: "major",
      message: "式(2)排版错乱：分子与分母被拆到两行。",
      claimText: "r_{ij} = max(1, b_{ij})",
    });
    const plain = finding({ findingId: "f-visual-002", category: "style", severity: "major", message: "术语在首次出现时没有定义。" });
    const view = buildPriorityView([visual, plain], 10);
    expect(view.items.map((i) => i.findingId)).toEqual([plain.findingId, visual.findingId]);
    expect(view.items[1]!.visualCheckPending).toBe(true);
    expect(view.items[0]!.visualCheckPending).toBeUndefined();
    expect(view.visualPendingPoolCount).toBe(1);
    expect(visual.visualCheckPending).toBeUndefined();
  });

  it("只在同严重度内让位：高严重度的待视觉核查条目仍排在低严重度条目前，不丢条目", () => {
    const visualMajor = finding({ findingId: "f-visual-001", category: "style", severity: "major", message: "算法 1 的行号与正文粘连。" });
    const plainMinor = finding({ findingId: "f-visual-002", category: "academic", severity: "minor", message: "缺少消融实验。" });
    const view = buildPriorityView([visualMajor, plainMinor], 10);
    expect(view.items.map((i) => i.findingId)).toEqual([visualMajor.findingId, plainMinor.findingId]);
    expect(view.items[0]!.visualCheckPending).toBe(true);
    expect(view.poolSize).toBe(2);
  });

  it("证据缺口说明随优先视图条目透出（原有字段；未填写的条目不加）", () => {
    const gap = finding({
      findingId: "f-gap-001",
      category: "academic",
      severity: "major",
      message: "摘要声称的适用范围超出实验覆盖。",
      evidenceGap: "缺少低召回场景下的对照实验",
    });
    const plain = finding({ findingId: "f-gap-002", category: "style", severity: "minor", message: "术语没有定义。" });
    const view = buildPriorityView([gap, plain], 10);
    expect(view.items[0]!.evidenceGap).toBe("缺少低召回场景下的对照实验");
    expect("evidenceGap" in view.items[1]!).toBe(false);
  });
});

describe("审稿方自己声明未能核验的条目（「局部无法验证」/「无法核验」）", () => {
  it("条目带标记；排序不变（不降级、不让位）；未声明的条目不加字段", () => {
    const declared = finding({
      findingId: "f-declared-001",
      category: "academic",
      severity: "major",
      message: "附录里是否给出了失败案例的完整结果？【局部无法验证】",
    });
    const plain = finding({ findingId: "f-declared-002", category: "academic", severity: "major", message: "摘要声称的适用范围超出实验覆盖。" });
    const view = buildPriorityView([plain, declared], 10);
    expect(view.items.map((i) => i.findingId)).toEqual(["f-declared-001", "f-declared-002"]);
    expect(view.items[0]!.selfDeclaredUnverifiable).toBe(true);
    expect(view.items[0]!.severity).toBe("major");
    expect("selfDeclaredUnverifiable" in view.items[1]!).toBe(false);
    expect(view.poolSize).toBe(2);
  });
});

describe("中文近重复：按字二元组分词（只按空白切时整句只有一个 token，一字之差判不出近重复）", () => {
  const frame = "实验只在一个合成数据集上运行，缺少与朴素基线的耗时";

  it("措辞只差一两个字的两条意见折叠；保留 severity 更高者；折叠数如实登记", () => {
    const first = finding({ findingId: "f-cjk-001", category: "academic", severity: "minor", message: `${frame}对比` });
    const second = finding({ findingId: "f-cjk-002", category: "academic", severity: "major", message: `${frame}比较` });
    const view = buildPriorityView([first, second], 10);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]!.findingId).toBe("f-cjk-002");
    expect(view.dedupCollapsed).toBe(1);
    expect(view.poolSize).toBe(1);
  });

  it("只差对象引用（编号 / 数值 / 方法名）的不是同一条意见：不折叠", () => {
    const pairs: Array<[string, string]> = [
      ["算法 2 的终止条件没有说明，循环可能在空输入上不结束", "算法 5 的终止条件没有说明，循环可能在空输入上不结束"],
      ["表 3 的均值与正文相差 0.4，需要对齐", "表 3 的均值与正文相差 0.7，需要对齐"],
      ["缺少与 SORT 基线的耗时对比，无法判断加速比", "缺少与 NAIVE 基线的耗时对比，无法判断加速比"],
    ];
    for (const [first, second] of pairs) {
      const view = buildPriorityView(
        [
          finding({ category: "academic", severity: "minor", message: first }),
          finding({ category: "academic", severity: "minor", message: second }),
        ],
        10,
      );
      expect(view.items, first).toHaveLength(2);
      expect(view.dedupCollapsed, first).toBe(0);
    }
  });

  it("意思相近但措辞不同（改写）不折叠；纯西文文本沿用原口径（token Jaccard）", () => {
    const paraphrase = buildPriorityView(
      [
        finding({ category: "academic", message: "实验只在一个合成数据集上运行，缺少与朴素基线的耗时对比" }),
        finding({ category: "academic", message: "验证仅基于单一人造数据，也没有报告运行开销" }),
      ],
      10,
    );
    expect(paraphrase.items).toHaveLength(2);
    // 纯西文：与按空白分词时完全一致——差一个普通词、Jaccard ≥ 0.8 仍然折叠
    const english = buildPriorityView(
      [
        finding({ category: "academic", message: "The ablation study does not include a comparison with the naive baseline method." }),
        finding({ category: "academic", message: "The ablation study does not provide a comparison with the naive baseline method." }),
      ],
      10,
    );
    expect(english.dedupCollapsed).toBe(1);
  });
});
