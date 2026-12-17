/**
 * 原子论断与引用组的绑定正确性（claimDecomposition / semanticVerifier 纯函数；合成文本）。
 *
 * 失败形态（真实全文审稿暴露）：
 *   1. 句子里找不到位置的标记被追加到句尾，模型 / 兜底随后把它们挂到最后一条论断上；
 *   2. 「组覆盖兜底」把没有被任何论断绑定的引用组强行补绑到最后一条已绑定论断——
 *      一条与这些文献无关的论断被逐篇要求「支撑」，产出无锚点的 UNSUPPORTED；
 *   3. 拆解不可用时整句绑定到句内每一个引用组。
 * 这里锁定：绑定只认模型给出、且落在论断原文片段附近的标记（只剔除、不扩张）；
 * 归属不清的引用组保留为「未定」，不产生实质判断。
 */

import { describe, expect, it } from "vitest";
import {
  CLAIM_DECOMPOSITION_VERSION,
  fallbackBindingFor,
  fallbackPlan,
  groupCalloutsBySentence,
  needsDecomposition,
  planFromModelOutput,
  parseDecompositionSentence,
  tagMarkers,
  type SentenceCalloutGroup,
} from "../../src/citation/claimDecomposition.js";
import { buildClaimRecords } from "../../src/citation/semanticVerifier.js";
import { isResourceAttribution } from "../../src/citation/resourceAttribution.js";
import type { CitationCallout, CitationVerificationRecord, ReferenceEntry } from "../../src/citation/integrity.js";

function callout(
  id: string,
  rawText: string,
  sentence: string,
  options: { label?: string; referenceId?: string; markerOffset?: number; chunkId?: string } = {},
): CitationCallout {
  const label = options.label ?? rawText.replace(/[\[\]]/g, "").split(",")[0]!.trim();
  return {
    citationId: id,
    style: "numeric",
    references: [
      options.referenceId !== undefined
        ? { label, referenceId: options.referenceId, status: "resolved" }
        : { label, status: "resolved" },
    ],
    rawText,
    page: 1,
    sectionId: "SEC01",
    chunkId: options.chunkId ?? "C0001",
    sentence,
    ...(options.markerOffset !== undefined ? { markerOffset: options.markerOffset } : {}),
  };
}

function groupOf(callouts: CitationCallout[]): SentenceCalloutGroup {
  const groups = groupCalloutsBySentence(callouts);
  expect(groups).toHaveLength(1);
  return groups[0]!;
}

const COMPOUND =
  "图神经网络通过邻域聚合编码实体的多跳邻域，并在每一跳之后做残差连接[1]，解码器则把关系路径当作序列逐步生成，训练时使用教师强制[2]。";

function compoundGroup(): SentenceCalloutGroup {
  return groupOf([
    callout("CT001", "[1]", COMPOUND, { label: "1", referenceId: "R001" }),
    callout("CT002", "[2]", COMPOUND, { label: "2", referenceId: "R002" }),
  ]);
}

describe("模型绑定按原文位置校验：只剔除、不扩张", () => {
  it("论断只保留它所在片段附近的标记；远处的标记被剔除并记录在案", () => {
    const claims = parseDecompositionSentence(
      {
        claims: [
          {
            text: "图神经网络通过邻域聚合编码实体的多跳邻域，并在每一跳之后做残差连接。",
            markers: ["CT001", "CT002"],
          },
          {
            text: "解码器则把关系路径当作序列逐步生成，训练时使用教师强制。",
            markers: ["CT002"],
          },
        ],
      },
      compoundGroup(),
    );
    expect(claims).not.toBeNull();
    // 第一条论断的原文片段到「残差连接」为止：[2] 在另一个分句的末尾 → 剔除
    expect(claims![0]!.citationIds).toEqual(["CT001"]);
    expect(claims![0]!.rejectedCitationIds).toEqual(["CT002"]);
    // 第二条论断自己声明的绑定保留
    expect(claims![1]!.citationIds).toEqual(["CT002"]);
  });

  it("无法在原句中定位的论断（模型自行改写）不保留任何绑定", () => {
    const claims = parseDecompositionSentence(
      { claims: [{ text: "模型在三个公开数据集上都取得了最好的结果。", markers: ["CT002"] }] },
      compoundGroup(),
    );
    expect(claims![0]!.citationIds).toEqual([]);
  });

  it("合法的重组（补全共享主语、补全谓语）不被误伤", () => {
    const sentence =
      "Architecture A [1] and architecture B [2] have been firmly established as state of the art approaches in sequence modeling.";
    const group = groupOf([
      callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" }),
      callout("CT002", "[2]", sentence, { label: "2", referenceId: "R002" }),
    ]);
    const claims = parseDecompositionSentence(
      {
        claims: [
          {
            text: "Architecture A has been firmly established as a state of the art approach in sequence modeling.",
            markers: ["CT001"],
          },
          {
            text: "Architecture B has been firmly established as a state of the art approach in sequence modeling.",
            markers: ["CT002"],
          },
        ],
      },
      group,
    );
    expect(claims!.map((claim) => claim.citationIds)).toEqual([["CT001"], ["CT002"]]);
  });
});

describe("句子里找不到位置的标记不再被追加到句尾", () => {
  it("标记不在句子文本里 → 不产生 token（模型无从绑定，该组按未定处理）", () => {
    const group = compoundGroup();
    const stray = { ...group, groups: [...group.groups, callout("CT009", "[9]", COMPOUND, { label: "9" })] };
    const tagged = tagMarkers(stray);
    expect(tagged).toContain("⟦CT001⟧");
    expect(tagged).toContain("⟦CT002⟧");
    expect(tagged).not.toContain("⟦CT009⟧");
    // 句尾没有被追加任何 token
    expect(tagged.trimEnd().endsWith("⟧")).toBe(false);
  });

  it("同一句里重复出现的同一编号各就其位（新提取结果带 markerOffset；旧结果按出现顺序）", () => {
    const sentence = "门控单元按上下文调节信息流[8]，而全注意力会带来平方级开销[8]。";
    const first = sentence.indexOf("[8]");
    const second = sentence.lastIndexOf("[8]");
    const located = groupOf([
      callout("CT001", "[8]", sentence, { label: "8", referenceId: "R008", markerOffset: first }),
      callout("CT002", "[8]", sentence, { label: "8", referenceId: "R008", markerOffset: second }),
    ]);
    const legacy = groupOf([
      callout("CT001", "[8]", sentence, { label: "8", referenceId: "R008" }),
      callout("CT002", "[8]", sentence, { label: "8", referenceId: "R008" }),
    ]);
    for (const group of [located, legacy]) {
      expect(tagMarkers(group)).toBe("门控单元按上下文调节信息流⟦CT001⟧，而全注意力会带来平方级开销⟦CT002⟧。");
    }
  });
});

describe("没有被论断绑定的引用组：保留为「未定」，不补绑", () => {
  it("模型只绑定了部分引用组 → 其余各组生成未定论断（claimIndex=0、绑定整句出处）", () => {
    const plan = planFromModelOutput(compoundGroup(), [
      { claimIndex: 1, claimText: "图神经网络通过邻域聚合编码实体的多跳邻域，并在每一跳之后做残差连接。", citationIds: ["CT001"] },
    ]);
    expect(plan.method).toBe("model");
    expect(plan.claims).toHaveLength(2);
    expect(plan.claims[1]).toEqual({
      claimIndex: 0,
      claimText: "图神经网络通过邻域聚合编码实体的多跳邻域，并在每一跳之后做残差连接，解码器则把关系路径当作序列逐步生成，训练时使用教师强制。",
      citationIds: ["CT002"],
      binding: "unresolved",
    });
  });

  it("整句都是预告性表述（模型返回空数组）→ 仍然零记录", () => {
    expect(planFromModelOutput(compoundGroup(), []).claims).toEqual([]);
  });

  it("未定论断生成 `-AC0` 记录，并带结构化绑定状态；其他记录带 model / sentence", () => {
    const references: ReferenceEntry[] = [
      { referenceId: "R001", number: 1, rawText: "[1] reference 1", fingerprint: "fp-R001", page: 1, sectionId: "REF" },
      { referenceId: "R002", number: 2, rawText: "[2] reference 2", fingerprint: "fp-R002", page: 1, sectionId: "REF" },
    ];
    const metadata = new Map<string, CitationVerificationRecord>();
    const group = compoundGroup();
    const plan = planFromModelOutput(group, [
      { claimIndex: 1, claimText: "图神经网络通过邻域聚合编码实体的多跳邻域，并在每一跳之后做残差连接。", citationIds: ["CT001"] },
    ]);
    const records = buildClaimRecords([group], new Map([[group.sentenceKey, plan]]), references, metadata, new Map());
    expect(records.map((record) => record.claimCitationId)).toEqual(["CT001-AC1", "CT002-AC0"]);
    expect(records[0]!.binding).toEqual({ method: "model" });
    expect(records[1]!.binding).toEqual({ method: "unresolved" });
    expect(records[1]!.verdict).toBe("INSUFFICIENT_EVIDENCE");
    expect(records[1]!.claimText).not.toContain("[2]");

    const sentencePlan = fallbackPlan(groupOf([callout("CT010", "[3]", "本文采用残差连接[3]。", { label: "3", referenceId: "R001" })]));
    expect(sentencePlan.fallbackBinding).toBe("sentence");
    const simple = buildClaimRecords(
      [groupOf([callout("CT010", "[3]", "本文采用残差连接[3]。", { label: "3", referenceId: "R001" })])],
      new Map([[sentencePlan.sentenceKey, sentencePlan]]),
      references,
      metadata,
      new Map(),
    );
    expect(simple[0]!.binding).toEqual({ method: "sentence" });
  });
});

describe("拆解不可用时的确定性兜底", () => {
  it("简单句：整句绑定（零模型调用，行为不变）", () => {
    const sentence = "本文采用残差连接[1]。";
    expect(needsDecomposition(sentence, 1)).toBe(false);
    expect(fallbackBindingFor(groupOf([callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" })]))).toBe("sentence");
  });

  it("复合句 + 句末标记：标记支撑整句 → 整句绑定", () => {
    const sentence = "实验设置如下：编码器采用残差连接，解码器逐步生成关系路径，训练时使用教师强制[1]。";
    expect(needsDecomposition(sentence, 1)).toBe(true);
    expect(fallbackBindingFor(groupOf([callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" })]))).toBe("sentence");
  });

  it("复合句 + 句中标记（标记之后还有实质内容）→ 归属不清：未定", () => {
    const sentence = "实验设置如下：编码器采用残差连接[1]，解码器把关系路径当作序列逐步生成，训练时使用教师强制。";
    expect(fallbackBindingFor(groupOf([callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" })]))).toBe("unresolved");
  });

  it("以分号 / 句号收尾的单分句是简单句：句末标点不算复合句信号", () => {
    // 句子按句末标点切分，收尾的「；」属于句子本身——整句只有一个分句
    const sentence = "图神经网络[1]通过邻域聚合编码实体的多跳邻域；";
    expect(needsDecomposition(sentence, 1)).toBe(false);
    expect(fallbackBindingFor(groupOf([callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" })]))).toBe("sentence");
    const english = "Recurrent networks [2] remain a strong baseline for sequence modeling;";
    expect(needsDecomposition(english, 1)).toBe(false);
    expect(fallbackBindingFor(groupOf([callout("CT002", "[2]", english, { label: "2", referenceId: "R002" })]))).toBe("sentence");
    // 句中的分号仍是复合句信号
    expect(needsDecomposition("编码器聚合邻域；解码器生成路径[1]。", 1)).toBe(true);
  });

  it("句内多个引用组 → 每组一条未定论断（不再整句绑定全部组）", () => {
    const group = compoundGroup();
    expect(fallbackBindingFor(group)).toBe("unresolved");
    const plan = fallbackPlan(group, fallbackBindingFor(group));
    expect(plan.method).toBe("fallback");
    expect(plan.fallbackBinding).toBe("unresolved");
    expect(plan.decompositionVersion).toBe(CLAIM_DECOMPOSITION_VERSION);
    expect(plan.claims).toHaveLength(2);
    expect(plan.claims.map((claim) => claim.citationIds)).toEqual([["CT001"], ["CT002"]]);
    expect(plan.claims.every((claim) => claim.claimIndex === 0 && claim.binding === "unresolved")).toBe(true);
    expect(plan.claims[0]!.claimText).not.toContain("[1]");
    expect(plan.claims[0]!.claimText).not.toContain("[2]");
  });
});

describe("按原文位置归组", () => {
  it("同一 chunk 里重复出现的同一句话（带位置）不合并；旧结果（无位置）仍按句子文本", () => {
    const sentence = "该结论在基准甲上成立[1]，在基准乙上也成立[2]。";
    const offset1 = sentence.indexOf("[1]");
    const offset2 = sentence.indexOf("[2]");
    const at = (id: string, raw: string, label: string, offset: number, start: number) => ({
      ...callout(id, raw, sentence, { label, referenceId: `R00${label}`, markerOffset: offset, chunkId: "C0001" }),
      sentenceStart: start,
      sentenceEnd: start + sentence.length,
    });
    const located = groupCalloutsBySentence([
      at("CT001", "[1]", "1", offset1, 0),
      at("CT002", "[2]", "2", offset2, 0),
      at("CT003", "[1]", "1", offset1, 500),
      at("CT004", "[2]", "2", offset2, 500),
    ]);
    expect(located).toHaveLength(2);
    expect(located[0]!.groups.map((callout) => callout.citationId)).toEqual(["CT001", "CT002"]);
    expect(located[1]!.groups.map((callout) => callout.citationId)).toEqual(["CT003", "CT004"]);
    expect(located[0]!.sentenceKey).not.toBe(located[1]!.sentenceKey);

    const legacy = groupCalloutsBySentence([
      callout("CT001", "[1]", sentence, { label: "1", referenceId: "R001" }),
      callout("CT002", "[2]", sentence, { label: "2", referenceId: "R002" }),
    ]);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]!.groups).toHaveLength(2);
  });
});

describe("资源出处引用 vs 文献支撑的外部论断", () => {
  const dataset = { kind: "dataset" as const, title: "Synthetic Scenes for Entity Linking" };
  const paper = { kind: "scholarly_paper" as const, title: "Neighborhood Aggregation for Entity Linking" };

  it("本文实验所用数据 / 工具的来源标识 → 不需要被引文献证明", () => {
    expect(isResourceAttribution({ claimText: "本文在合成场景数据上训练模型，并按官方划分评估。", references: [dataset] })).toBe(true);
    expect(isResourceAttribution({ claimText: "所有实验在该数据集上进行，训练与测试的划分遵循官方设置。", references: [dataset] })).toBe(true);
    expect(isResourceAttribution({ claimText: "We train our models on the synthetic scenes and report runtime on the same hardware.", references: [dataset] })).toBe(true);
    expect(isResourceAttribution({ claimText: "本文采用其官方实现，batch size 设为 16。", references: [{ kind: "software" as const, title: "Official Implementation" }] })).toBe(true);
  });

  it("对比 / 基线框架的句子是在陈述与被引对象的关系，不按资源出处跳过", () => {
    const software = { kind: "software" as const, title: "Official Implementation" };
    expect(isResourceAttribution({ claimText: "We compare against the official detector as the baseline.", references: [software] })).toBe(false);
    expect(isResourceAttribution({ claimText: "本文以该工具为基线进行对比实验。", references: [dataset] })).toBe(false);
    // 本文自己的实验结果 + 数据集出处：外部文献既不能证明也不能反驳本文结果
    expect(isResourceAttribution({ claimText: "本文方法在该数据集上优于现有方法。", references: [dataset] })).toBe(true);
  });

  it("关于资源本身的外部论断 → 仍须核对来源", () => {
    expect(isResourceAttribution({ claimText: "该数据集包含 20 段人工标注的视频。", references: [dataset] })).toBe(false);
    expect(isResourceAttribution({ claimText: "The dataset consists of 12 annotated clips collected at intersections.", references: [dataset] })).toBe(false);
    // 别人的方法在数据集上的结果：外部事实
    expect(isResourceAttribution({ claimText: "现有方法在该数据集上取得了最好的结果。", references: [dataset] })).toBe(false);
  });

  it("被引对象是论文（方法 / 结论）→ 即使写法像自述也照常核验", () => {
    expect(isResourceAttribution({ claimText: "本文采用邻域聚合生成实体表示。", references: [paper] })).toBe(false);
    expect(isResourceAttribution({ claimText: "本文采用邻域聚合生成实体表示。", references: [paper, dataset] })).toBe(false);
  });

  it("类型与题名任一指向资源（benchmark / 数据集 / 工具箱）即按资源处理；普通论文题名不命中", () => {
    expect(isResourceAttribution({ claimText: "本文在该基准上评估。", references: [{ title: "A Synthetic Benchmark for Entity Linking" }] })).toBe(true);
    // 类型字段是论文（数据集论文本身是一条期刊记录），题名说明它是基准的出处
    expect(isResourceAttribution({ claimText: "本文在该基准上评估。", references: [{ kind: "scholarly_paper", title: "A Synthetic Benchmark for Entity Linking" }] })).toBe(true);
    expect(isResourceAttribution({ claimText: "本文采用其输出层。", references: [{ title: "Neighborhood Aggregation for Entity Linking" }] })).toBe(false);
  });
});
