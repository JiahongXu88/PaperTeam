/**
 * M17.1C：段落级「同一命题的重复限定」治理（零模型）。全部夹具为人工新写的 SYNTHETIC 段落（虚构的「模拟路口数据 / 策略甲乙 /
 * cfg_main」等），与任何真实研究、真实论文或真实效应量无关。
 *
 * 覆盖任务书 B3 的 14 类：合法正例（三次重复 → 保留一处）+ 硬负例（不同 claim / 数据集 / 时间范围、统计限定与负结果、
 * 来源归属与 \cite、数值与 pp/%、方法参数与组件状态、行内数学与标识符、比较方向与因果、衔接悬空与标点、跨段 / 模糊锚点 /
 * stale / 重复提交、预算、与单句通道的优先级与 lineage）。另含「旧通道红 / 新通道绿」对照：单句通道对同一命题的重复限定
 * 结构上无法安全处理（限定减少 / 不允许删除），段落通道在区间约束下可以。
 */

import { describe, expect, it } from "vitest";

import { checkStyleRewrite, type StyleFinding } from "../../src/review/academicStyleAudit.js";
import { finalizeStyleRevisions, prepareStyleRevisions, styleRewriteCheckItems } from "../../src/review/academicStyleRevision.js";
import {
  buildParagraphCaveatProposalPrompt,
  checkParagraphCaveatMerge,
  finalizeParagraphCaveat,
  findParagraphCaveatCandidates,
  paragraphCaveatAdmission,
  paragraphCaveatCheckItems,
  parseParagraphCaveatCheckOutput,
  parseParagraphCaveatProposalOutput,
  scanParagraphCaveatSignal,
  screenParagraphCaveatProposals,
  type ParagraphCaveatMergeProposal,
  type ParagraphCaveatSemanticResult,
  type ParagraphCaveatTarget,
  type ParsedParagraphCaveatProposal,
} from "../../src/review/paragraphCaveat.js";
import { auditMethodFacts, buildMethodFactSheet, evaluateMethodFactState, type MethodFactInput } from "../../src/experiments/methodFacts.js";

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const HEAD = "我们在模拟路口数据上比较了两种关联策略，策略甲的身份切换次数少于策略乙\\cite{syn1}。";
const KEEP = "该比较不能外推到模拟路口数据之外";
const DISTINCT = "仿真轨迹的遮挡模式较为单一，这一差异能否在真实路口复现尚待验证。";
const DUP1 = "需要强调的是，这一比较只适用于模拟路口数据";
const DUP2 = "换言之，其结论仍仅限于模拟路口数据";
/** 同一命题（比较只在模拟路口数据上成立）的限定说了三次；中间夹着一条独立限定（真实路口复现待验证） */
const TRIPLE = `${HEAD}${KEEP}。${DISTINCT}${DUP1}。${DUP2}。`;
const TRIPLE_AFTER = `${HEAD}${KEEP}。${DISTINCT}`;
const MERGE: ParagraphCaveatMergeProposal = { claim: "策略比较的适用范围", retainQuote: KEEP, removeQuotes: [DUP1, DUP2], reason: "同一适用范围说了三次", after: TRIPLE_AFTER };

const rules = (before: string, merge: ParagraphCaveatMergeProposal): string[] => checkParagraphCaveatMerge(before, merge).map((violation) => violation.rule);
const target = (content: string, file = "sections/discussion.tex"): ParagraphCaveatTarget => ({ target: file, heading: "讨论", content });
const proposalOf = (merge: ParagraphCaveatMergeProposal | null, caveats: ParsedParagraphCaveatProposal["caveats"] = []): ParsedParagraphCaveatProposal => ({ caveats, merge });
const OK: ParagraphCaveatSemanticResult = { verdict: "EQUIVALENT", fluency: "FLUENT", lostInformation: [], reason: "重复限定" };

function runChannel(content: string, merge: ParagraphCaveatMergeProposal | null, verdict: ParagraphCaveatSemanticResult = OK) {
  const found = findParagraphCaveatCandidates({ targets: [target(content)], occupied: new Map(), maxParagraphs: 6 });
  const candidate = found.candidates[0]!;
  const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals: new Map([[candidate.id, proposalOf(merge)]]) });
  const finalized = finalizeParagraphCaveat({ projectId: "p", runId: "r", ready: screened.ready, verdicts: new Map(screened.ready.map((entry) => [entry.candidate.id, verdict])) });
  return { found, screened, finalized, items: [...found.settled, ...screened.settled, ...finalized.items] };
}

// ---------------------------------------------------------------------------

describe("M17.1C 旧通道红 / 新通道绿：同一命题的重复限定", () => {
  it("旧（单句）通道：删除重复限定句被锚内守卫拒绝（限定减少 / 类别不允许删除）——结构上无法安全处理", () => {
    // 模型若把重复限定当成对冲堆叠 / 机械模板交给单句通道，守卫只看单句：删除即「实质限定减少」
    const asHedge = checkStyleRewrite(`${DUP2}。`, "", "uninformative_hedge").violations.map((violation) => violation.rule);
    expect(asHedge).toEqual(expect.arrayContaining(["deletion_not_allowed", "limitation_removed"]));
    const asTemplate = checkStyleRewrite(`${DUP2}。`, "", "mechanical_template").violations.map((violation) => violation.rule);
    expect(asTemplate).toContain("limitation_removed");
  });

  it("新（段落）通道：保留一处完整限定、删去两处重复，独立限定逐字保留，整段守卫全部通过 → AUTO_FIXED", () => {
    expect(rules(TRIPLE, MERGE)).toEqual([]);
    const { items, finalized } = runChannel(TRIPLE, MERGE);
    expect(items.map((item) => item.status)).toEqual(["AUTO_FIXED"]);
    expect(items[0]!.history).toEqual(["PROPOSED", "AUTO_FIXED"]);
    const after = finalized.writes[0]!.after;
    expect(after).toBe(TRIPLE_AFTER);
    expect(after).toContain(KEEP);
    expect(after).toContain(DISTINCT);
    expect(after).toContain("\\cite{syn1}");
    expect(finalized.writes[0]!.verdict.ok).toBe(true);
  });

  it("零模型预筛：三次重复的段落进入候选；只有一处限定或无限定的段落不进入（零调用）", () => {
    expect(scanParagraphCaveatSignal(TRIPLE)).not.toBeNull();
    expect(scanParagraphCaveatSignal(`${HEAD}两种策略的实现都基于同一检测器输出，调参过程相同，运行环境也保持一致，因而对比主要反映关联逻辑本身的差别。`)).toBeNull();
    expect(scanParagraphCaveatSignal(`${HEAD}${KEEP}。两种策略的实现都基于同一检测器输出，调参过程相同，运行环境也保持一致。`)).toBeNull();
  });
});

describe("M17.1C 硬负例：独立限定与科研事实不得被合并", () => {
  it("相似措辞但限定不同命题（比较的适用范围 vs 延迟测量的环境）→ 新内容 / 范围短语拒绝", () => {
    const before = `${HEAD}该比较只适用于模拟路口数据。延迟测量只适用于单卡环境下的离线回放。`;
    expect(rules(before, { claim: "适用范围", retainQuote: "该比较只适用于模拟路口数据", removeQuotes: ["延迟测量只适用于单卡环境下的离线回放"], reason: "", after: `${HEAD}该比较只适用于模拟路口数据。` }))
      .toEqual(expect.arrayContaining(["novel_content"]));
  });

  it("不同数据集（标识符）/ 不同时间范围（数值）/ 不同采集条件（中文范围词）→ 拒绝", () => {
    const ids = `我们在 SYN-A 上比较了两种策略\\cite{syn1}。该结论只适用于 SYN-A。在 SYN-B 上该结论同样只适用于白天片段。`;
    expect(rules(ids, { claim: "", retainQuote: "该结论只适用于 SYN-A", removeQuotes: ["在 SYN-B 上该结论同样只适用于白天片段"], reason: "", after: "我们在 SYN-A 上比较了两种策略\\cite{syn1}。该结论只适用于 SYN-A。" }))
      .toEqual(expect.arrayContaining(["identifiers"]));
    const years = `${HEAD}该比较仅覆盖 2021 年采集的轨迹。该比较同样仅覆盖 2023 年采集的轨迹。`;
    expect(rules(years, { claim: "", retainQuote: "该比较仅覆盖 2021 年采集的轨迹", removeQuotes: ["该比较同样仅覆盖 2023 年采集的轨迹"], reason: "", after: `${HEAD}该比较仅覆盖 2021 年采集的轨迹。` }))
      .toEqual(expect.arrayContaining(["numbers"]));
    const weather = `${HEAD}上述结果仅基于晴天采集的片段。雨天片段上的结果同样仅基于单一路口。`;
    expect(rules(weather, { claim: "", retainQuote: "上述结果仅基于晴天采集的片段", removeQuotes: ["雨天片段上的结果同样仅基于单一路口"], reason: "", after: `${HEAD}上述结果仅基于晴天采集的片段。` }))
      .toEqual(expect.arrayContaining(["novel_content"]));
  });

  it("统计检验未做 / 负结果：删去它们 → 拒绝（负结果不是限定，统计限定是独立信息）", () => {
    const before = `${HEAD}策略甲在三次重复中有一次劣于基线。由于未做显著性检验，这一差异只具描述意义。该差异仅具描述意义。`;
    const dropNegative = rules(before, { claim: "", retainQuote: "该差异仅具描述意义", removeQuotes: ["策略甲在三次重复中有一次劣于基线"], reason: "", after: `${HEAD}由于未做显著性检验，这一差异只具描述意义。该差异仅具描述意义。` });
    expect(dropNegative).toEqual(expect.arrayContaining(["remove_not_caveat", "direction_changed"]));
    const dropStats = rules(before, { claim: "", retainQuote: "该差异仅具描述意义", removeQuotes: ["由于未做显著性检验，这一差异只具描述意义"], reason: "", after: `${HEAD}策略甲在三次重复中有一次劣于基线。该差异仅具描述意义。` });
    expect(dropStats).toEqual(expect.arrayContaining(["novel_content"]));
  });

  it("删去来源归属或 \\cite → 拒绝", () => {
    const before = `按文献所述，该方法仅在城市道路数据上评估\\cite{syn2}。该方法的评估仅限于城市道路数据。其余场景未见报告。`;
    const v = rules(before, { claim: "", retainQuote: "该方法的评估仅限于城市道路数据", removeQuotes: ["按文献所述，该方法仅在城市道路数据上评估\\cite{syn2}"], reason: "", after: "该方法的评估仅限于城市道路数据。其余场景未见报告。" });
    expect(v).toEqual(expect.arrayContaining(["citations", "source_attribution_removed"]));
  });

  it("改动实验数字 / 单位 / pp 与 %（即使在删除片段之外）→ 拒绝", () => {
    const before = `策略甲的 IDF1 高出策略乙 3.1 个百分点\\cite{syn1}。该差距只适用于模拟路口数据。该差距仍只适用于模拟路口数据。`;
    const asPercent = rules(before, { claim: "", retainQuote: "该差距只适用于模拟路口数据", removeQuotes: ["该差距仍只适用于模拟路口数据"], reason: "", after: `策略甲的 IDF1 高出策略乙 3.1\\%\\cite{syn1}。该差距只适用于模拟路口数据。` });
    expect(asPercent).toEqual(expect.arrayContaining(["outside_edit"]));
    // 删除片段携带数值（重复限定里带了样本数）→ 数值多重集变化
    const withNumber = `策略甲的 IDF1 高出策略乙 3.1 个百分点\\cite{syn1}。该差距只适用于 40 段模拟路口数据。该差距仍只适用于这 40 段数据。`;
    expect(rules(withNumber, { claim: "", retainQuote: "该差距只适用于 40 段模拟路口数据", removeQuotes: ["该差距仍只适用于这 40 段数据"], reason: "", after: "策略甲的 IDF1 高出策略乙 3.1 个百分点\\cite{syn1}。该差距只适用于 40 段模拟路口数据。" }))
      .toEqual(expect.arrayContaining(["numbers"]));
  });

  it("方法参数值 / 作用域、组件 REMOVED 事实：删除携带参数或配置名的片段 → 拒绝；合法合并后方法事实审计结果不变", () => {
    const IDEA = "SYNTHETIC：主配置 cfg_main 取 w=20；消融 cfg_short 取 w=8；缓冲门组件已移除。";
    const FACTS: MethodFactInput[] = [
      { factKind: "parameter", subject: "w", valueText: "20", scope: ["cfg_main"], sourceLocator: "author:form" },
      { factKind: "parameter", subject: "w", valueText: "8", scope: ["cfg_short"], sourceLocator: "author:form" },
      { factKind: "component", subject: "缓冲门", status: "REMOVED", sourceLocator: "author:form" },
    ];
    const sheet = buildMethodFactSheet({ sheetId: "mfs-0001", version: 1, createdAt: "2026-01-01T00:00:00Z", facts: FACTS, researchIdea: IDEA });
    const state = evaluateMethodFactState({ sheet, pointerHash: sheet.contentHash, researchIdea: IDEA });
    const codes = (content: string) => auditMethodFacts([{ file: "sections/method.tex", content }], state, { stage: "review", researchIdea: IDEA }).findings.map((finding) => finding.code);

    const param = "主配置 cfg\\_main 取 $w=20$，消融配置 cfg\\_short 取 $w=8$。窗口长度的取值只适用于离线回放设置。$w=20$ 的取值仍只适用于 cfg\\_main 的离线回放设置。";
    expect(rules(param, { claim: "", retainQuote: "窗口长度的取值只适用于离线回放设置", removeQuotes: ["$w=20$ 的取值仍只适用于 cfg\\_main 的离线回放设置"], reason: "", after: "主配置 cfg\\_main 取 $w=20$，消融配置 cfg\\_short 取 $w=8$。窗口长度的取值只适用于离线回放设置。" }))
      .toEqual(expect.arrayContaining(["inline_math", "identifiers"]));

    // 合法合并（只删重复的范围限定）：作用域外扩展的参数冲突与「已移除」历史说明在改后稿中照常被审计
    const conflict = "消融配置 cfg\\_short 取 $w=20$。早期版本曾包含缓冲门，该缓冲门组件已从当前方法中移除。";
    const before = `${conflict}上述设置只适用于离线回放评测，不能外推到在线部署之外。这些设置仍只适用于离线回放评测。`;
    const merge = { claim: "设置的适用范围", retainQuote: "上述设置只适用于离线回放评测，不能外推到在线部署之外", removeQuotes: ["这些设置仍只适用于离线回放评测"], reason: "", after: `${conflict}上述设置只适用于离线回放评测，不能外推到在线部署之外。` };
    expect(rules(before, merge)).toEqual([]);
    expect(codes(merge.after)).toEqual(codes(before));
    expect(codes(merge.after)).toContain("METHOD_PARAM_CONFLICT");
  });

  it("行内数学 / ASCII 配置标识符在删除片段之外被改动 → 拒绝", () => {
    const before = `在 cfg\\_main 下取 $\\rho=0.55$ 时，该结论只适用于模拟路口数据。该结论仍只适用于模拟路口数据。`;
    const changed = rules(before, { claim: "", retainQuote: "该结论只适用于模拟路口数据", removeQuotes: ["该结论仍只适用于模拟路口数据"], reason: "", after: `在 cfg\\_short 下取 $\\rho=0.5$ 时，该结论只适用于模拟路口数据。` });
    expect(changed).toEqual(expect.arrayContaining(["outside_edit", "inline_math", "identifiers"]));
  });

  it("比较方向、关联 → 因果、初步 → 证明、删除处补入新内容 → 拒绝", () => {
    const direction = rules(TRIPLE, { ...MERGE, after: TRIPLE_AFTER.replace("少于", "多于") });
    expect(direction).toEqual(expect.arrayContaining(["outside_edit"]));
    const causal = `${HEAD}这一差异与遮挡频率相关。该相关只适用于模拟路口数据。该相关仍只适用于模拟路口数据。`;
    const toCausal = rules(causal, { claim: "", retainQuote: "该相关只适用于模拟路口数据", removeQuotes: ["该相关仍只适用于模拟路口数据"], reason: "", after: `${HEAD}这一差异由遮挡频率导致。该相关只适用于模拟路口数据。` });
    expect(toCausal).toEqual(expect.arrayContaining(["outside_edit", "causal_added"]));
    const prelim = `${HEAD}初步结果提示策略甲更稳定。该结果只适用于模拟路口数据。该结果仍只适用于模拟路口数据。`;
    expect(rules(prelim, { claim: "", retainQuote: "该结果只适用于模拟路口数据", removeQuotes: ["该结果仍只适用于模拟路口数据"], reason: "", after: `${HEAD}结果证明策略甲更稳定。该结果只适用于模拟路口数据。` }))
      .toEqual(expect.arrayContaining(["outside_edit", "strong_claim_added"]));
    const slot = rules(TRIPLE, { ...MERGE, after: `${HEAD}${KEEP}。${DISTINCT}这一点在真实部署中尤为重要。` });
    expect(slot.some((rule) => rule === "slot_content" || rule === "outside_edit")).toBe(true);
  });

  it("限定极性：删去否定式限定而保留句无否定 → 拒绝", () => {
    const before = `${HEAD}该比较只适用于模拟路口数据。该比较不能推广到模拟路口数据之外。`;
    expect(rules(before, { claim: "", retainQuote: "该比较只适用于模拟路口数据", removeQuotes: ["该比较不能推广到模拟路口数据之外"], reason: "", after: `${HEAD}该比较只适用于模拟路口数据。` }))
      .toContain("polarity_lost");
  });
});

describe("M17.1C 衔接与结构：悬空指代 / 标点 / 跨段 / 锚点 / stale / 重复提交", () => {
  it("删除片段之后紧跟「因此 / 这一 / 但」开头的句子 → dangling_reference", () => {
    const before = `${HEAD}该比较只适用于模拟路口数据。该比较仍只适用于模拟路口数据。因此，在部署前还需补做真实路口测试。`;
    expect(rules(before, { claim: "", retainQuote: "该比较只适用于模拟路口数据", removeQuotes: ["该比较仍只适用于模拟路口数据"], reason: "", after: `${HEAD}该比较只适用于模拟路口数据。因此，在部署前还需补做真实路口测试。` }))
      .toContain("dangling_reference");
  });

  it("删除后留下相邻重复标点 / 以标点开头 / 未以句末标点收束 → punctuation", () => {
    const before = `${HEAD}该比较只适用于模拟路口数据，该比较仍只适用于模拟路口数据。`;
    const v = rules(before, { claim: "", retainQuote: "该比较只适用于模拟路口数据", removeQuotes: ["该比较仍只适用于模拟路口数据"], reason: "", after: `${HEAD}该比较只适用于模拟路口数据，` });
    expect(v).toContain("punctuation");
  });

  it("跨段 patch、模糊锚点（保留句出现两次）、改写未逐字保留保留句 → 拒绝", () => {
    expect(rules(TRIPLE, { ...MERGE, after: `${HEAD}\n\n${KEEP}。${DISTINCT}` })).toContain("multi_paragraph");
    const twice = `${HEAD}该比较只适用于模拟路口数据。该比较只适用于模拟路口数据。该比较仍只适用于模拟路口数据。`;
    expect(rules(twice, { claim: "", retainQuote: "该比较只适用于模拟路口数据", removeQuotes: ["该比较仍只适用于模拟路口数据"], reason: "", after: twice })).toContain("quote_not_unique");
    expect(rules(TRIPLE, { ...MERGE, retainQuote: "该比较不能外推到其他数据" })).toContain("quote_not_unique");
  });

  it("stale：段落在提案后被改动（与提案基线不再一致）→ REJECTED，不落盘", () => {
    const found = findParagraphCaveatCandidates({ targets: [target(TRIPLE)], occupied: new Map(), maxParagraphs: 6 });
    const candidate = found.candidates[0]!;
    const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals: new Map([[candidate.id, proposalOf(MERGE)]]) });
    // 单句通道在同一目标上已改动了这一段（例如另一处修订）：段落原文不再逐字存在
    const finalized = finalizeParagraphCaveat({
      projectId: "p", runId: "r", ready: screened.ready, verdicts: new Map([[candidate.id, OK]]),
      singleWrites: new Map([[candidate.target.target, { after: TRIPLE.replace("策略乙", "策略丙"), anchors: ["策略乙"] }]]),
    });
    expect(finalized.writes).toHaveLength(0);
    expect(finalized.items[0]).toMatchObject({ status: "REJECTED" });
    expect(finalized.items[0]!.detail).toContain("不再逐字唯一存在");
  });

  it("重复提交同一段落的两个提案 → 第二个在基线中找不到原段落，整个目标保持原文", () => {
    const found = findParagraphCaveatCandidates({ targets: [target(TRIPLE)], occupied: new Map(), maxParagraphs: 6 });
    const candidate = found.candidates[0]!;
    const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals: new Map([[candidate.id, proposalOf(MERGE)]]) });
    const doubled = [...screened.ready, ...screened.ready];
    const finalized = finalizeParagraphCaveat({ projectId: "p", runId: "r", ready: doubled, verdicts: new Map([[candidate.id, OK]]) });
    expect(finalized.writes).toHaveLength(0);
    expect(finalized.items.every((item) => item.status === "REJECTED")).toBe(true);
  });
});

describe("M17.1C 语义复核只可否决 + 解析严格", () => {
  it("CHANGED / UNSURE / AWKWARD / EQUIVALENT 但列出丢失信息 / 复核缺失 → 保持原文", () => {
    expect(runChannel(TRIPLE, MERGE, { verdict: "CHANGED", fluency: "FLUENT", lostInformation: ["范围"], reason: "" }).items[0]!.status).toBe("REJECTED");
    expect(runChannel(TRIPLE, MERGE, { verdict: "UNSURE", fluency: "FLUENT", lostInformation: [], reason: "" }).items[0]!.status).toBe("NEEDS_AUTHOR");
    expect(runChannel(TRIPLE, MERGE, { verdict: "EQUIVALENT", fluency: "AWKWARD", lostInformation: [], reason: "" }).items[0]!.status).toBe("NEEDS_AUTHOR");
    expect(runChannel(TRIPLE, MERGE, { verdict: "EQUIVALENT", fluency: "FLUENT", lostInformation: ["对象"], reason: "" }).items[0]!.status).toBe("REJECTED");
    const found = findParagraphCaveatCandidates({ targets: [target(TRIPLE)], occupied: new Map(), maxParagraphs: 6 });
    const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals: new Map([[found.candidates[0]!.id, proposalOf(MERGE)]]) });
    const missing = finalizeParagraphCaveat({ projectId: "p", runId: "r", ready: screened.ready, verdicts: null, semanticUnavailableReason: "模型预算不足" });
    expect(missing.writes).toHaveLength(0);
    expect(missing.items[0]).toMatchObject({ status: "NEEDS_AUTHOR", semantic: { verdict: "UNAVAILABLE" } });
  });

  it("模型标为必要的独立限定（merge=null）→ KEPT；结构违约 merge → KEPT 并写明原因；paragraphs 缺失 → 抛出", () => {
    const keptOnly = runChannel(TRIPLE, null);
    expect(keptOnly.items[0]).toMatchObject({ status: "KEPT" });
    const parsed = parseParagraphCaveatProposalOutput({ paragraphs: [
      { label: "P1", caveats: [{ quote: KEEP, claim: "范围", kind: "NECESSARY_DISTINCT_LIMITATION" }, { quote: "x", claim: "", kind: "BOGUS" }], merge: { retainQuote: KEEP, removeQuotes: [] } },
      { label: "P9", caveats: [], merge: null },
    ] }, ["P1", "P2"]);
    expect(parsed.get("P1")).toMatchObject({ merge: null, mergeRejected: expect.stringContaining("removeQuotes"), caveats: [{ kind: "NECESSARY_DISTINCT_LIMITATION" }] });
    expect(parsed.has("P9")).toBe(false);
    expect(() => parseParagraphCaveatProposalOutput({}, ["P1"])).toThrow();
    expect(() => parseParagraphCaveatCheckOutput({}, new Set(["a"]))).toThrow();
    const checks = parseParagraphCaveatCheckOutput({ checks: [{ id: "a", verdict: "EQUIVALENT", fluency: "FLUENT", lostInformation: ["x", 3] }, { id: "zzz", verdict: "EQUIVALENT" }] }, new Set(["a"]));
    expect(checks.get("a")).toMatchObject({ lostInformation: ["x"] });
    expect(checks.has("zzz")).toBe(false);
  });

  it("提案 prompt 明确两类标注、保护规则，且每段只给一个合并方案", () => {
    const prompt = buildParagraphCaveatProposalPrompt({ paragraphs: [{ label: "P1", heading: "讨论", text: TRIPLE, signal: scanParagraphCaveatSignal(TRIPLE)! }] });
    expect(prompt).toContain("DUPLICATED_CAVEAT_SAME_CLAIM");
    expect(prompt).toContain("NECESSARY_DISTINCT_LIMITATION");
    expect(prompt).toContain("每段至多一个");
    expect(prompt).toContain(TRIPLE);
  });
});

describe("M17.1C 预算、单句通道优先与 lineage", () => {
  it("预算准入：提案批次 + 1 次复核 + Final 复审；不足 → 不调用", () => {
    expect(paragraphCaveatAdmission({ candidates: 4, remainingCalls: 3, exhausted: false, entry: "draft", reReview: 0 })).toEqual({ ok: true, required: 3, batches: 2 });
    expect(paragraphCaveatAdmission({ candidates: 4, remainingCalls: 5, exhausted: false, entry: "final", reReview: 3 })).toMatchObject({ ok: false, required: 6 });
    expect(paragraphCaveatAdmission({ candidates: 1, exhausted: true, entry: "draft", reReview: 0 }).ok).toBe(false);
    expect(paragraphCaveatAdmission({ candidates: 1, exhausted: false, entry: "draft", reReview: 0 }).ok).toBe(true);
  });

  it("候选上限：超出部分 NOT_DISPATCHED（不调用模型）；无候选 → 零候选", () => {
    const content = [TRIPLE, TRIPLE.replace("策略乙", "策略丙"), TRIPLE.replace("策略乙", "策略丁")].join("\n\n");
    const found = findParagraphCaveatCandidates({ targets: [target(content)], occupied: new Map(), maxParagraphs: 2 });
    expect(found.candidates).toHaveLength(2);
    expect(found.settled.map((item) => item.status)).toEqual(["NOT_DISPATCHED"]);
    expect(findParagraphCaveatCandidates({ targets: [target(HEAD)], occupied: new Map(), maxParagraphs: 2 }).candidates).toHaveLength(0);
  });

  it("单句通道已在本段有候选 → 段落通道不对同一段提议；两条通道写入组合后整体再校验，lineage 分别可追", () => {
    const APOLOGY = "本文仅是一次粗浅的尝试，敬请读者批评指正。";
    const other = `${HEAD.replace("策略乙", "策略丙")}${KEEP}。${DISTINCT}${DUP1}。${DUP2}。`;
    const content = `\\section{讨论}\n${TRIPLE}\n\n${other}${APOLOGY}\n`;
    const singleTarget = { target: "sections/discussion.tex", carrier: "file" as const, content };
    const finding: StyleFinding = {
      id: "sty-apology", unitId: "u", file: "sections/discussion.tex", logicalSection: "s", heading: "讨论", originalQuote: APOLOGY,
      styleCategory: "repeated_modesty_apology", candidateReason: "", necessityJudgment: "UNNECESSARY", evidenceConstraints: [],
      suggestedAction: "MINIMAL_REWRITE", proposedRewrite: "", disposition: "AUTO_REWRITE_ELIGIBLE", dispositionReason: "",
      candidateSignals: [], reviewStatus: "REVIEWED", revisionStatus: "NOT_DISPATCHED", lineage: { round: 1, unitFingerprint: "f" },
    };
    const prepared = prepareStyleRevisions({ findings: [finding], attempted: new Set(), maxAutoRewrites: 5, resolveTarget: () => singleTarget });
    const single = finalizeStyleRevisions({ projectId: "p", runId: "r", candidates: prepared.candidates, verdicts: new Map(styleRewriteCheckItems(prepared.candidates).map((item) => [item.id, { verdict: "EQUIVALENT", fluency: "FLUENT", reason: "" }])) });
    expect(single.items.map((item) => item.status)).toEqual(["AUTO_FIXED"]);

    const occupied = new Map([["sections/discussion.tex", prepared.candidates.map((candidate) => ({ start: candidate.start, end: candidate.end }))]]);
    const found = findParagraphCaveatCandidates({ targets: [target(content)], occupied, maxParagraphs: 6 });
    // 第二段含单句候选（自谦句）→ 段落通道不提议；第一段进入候选
    expect(found.settled.map((item) => item.status)).toEqual(["NOT_DISPATCHED"]);
    expect(found.candidates).toHaveLength(1);
    const candidate = found.candidates[0]!;
    const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals: new Map([[candidate.id, proposalOf(MERGE)]]), lineage: () => ({ proposalTaskId: "task-propose" }) });
    const finalized = finalizeParagraphCaveat({
      projectId: "p", runId: "r", ready: screened.ready, verdicts: new Map([[candidate.id, OK]]),
      singleWrites: new Map([["sections/discussion.tex", { after: single.writes[0]!.after, anchors: prepared.candidates.map((c) => c.matched) }]]),
    });
    expect(finalized.items[0]).toMatchObject({ status: "AUTO_FIXED", lineage: { proposalTaskId: "task-propose", policyVersion: "paragraph-caveat/v1" } });
    const after = finalized.writes[0]!.after;
    expect(after).not.toContain("粗浅的尝试");
    expect(after).toContain(TRIPLE_AFTER);
    // 第二段（未进入段落通道）原样保留其重复限定
    expect(after).toContain(other);
    expect(finalized.writes[0]!.verdict.ok).toBe(true);
    expect(paragraphCaveatCheckItems(screened.ready)[0]).toMatchObject({ id: candidate.id, retainQuote: KEEP });
  });

  it("同一目标两个段落各自合并：互不覆盖，按段逐字替换", () => {
    const second = TRIPLE.replace("策略乙", "策略丙");
    const content = `${TRIPLE}\n\n${second}`;
    const found = findParagraphCaveatCandidates({ targets: [target(content)], occupied: new Map(), maxParagraphs: 6 });
    expect(found.candidates).toHaveLength(2);
    const proposals = new Map(found.candidates.map((candidate, index) => [candidate.id, proposalOf(index === 0 ? MERGE : { ...MERGE, after: TRIPLE_AFTER.replace("策略乙", "策略丙") })]));
    const screened = screenParagraphCaveatProposals({ candidates: found.candidates, proposals });
    const finalized = finalizeParagraphCaveat({ projectId: "p", runId: "r", ready: screened.ready, verdicts: new Map(found.candidates.map((candidate) => [candidate.id, OK])) });
    expect(finalized.items.map((item) => item.status)).toEqual(["AUTO_FIXED", "AUTO_FIXED"]);
    expect(finalized.writes[0]!.after).toBe(`${TRIPLE_AFTER}\n\n${TRIPLE_AFTER.replace("策略乙", "策略丙")}`);
  });
});
