/**
 * M17.1B：默认风格审查的预算收口——短单元批量审查（每单元独立结论、只按自身原文锚定、失败隔离回退）、
 * 为硬依赖预留的准入（软建议让位于修订 / 复审）、跨轮复用不受批量影响。中文句子均为人工构造（与真实论文无关）。
 */

import { describe, expect, it } from "vitest";

import { StructuredOutputError } from "../../src/agents/outputParsing.js";
import { buildBatchStyleAuditPrompt, buildUnitStyleAuditPrompt, parseBatchStyleAuditOutput, scanStyleCandidates } from "../../src/review/academicStyleAudit.js";
import {
  BUDGET_RESERVED_PREFIX,
  runAcademicStyleAudit,
  type StyleAuditBatchCallResult,
  type StyleAuditUnitInput,
} from "../../src/review/academicStyleAuditRunner.js";
import { estimateStyleAuditReserve } from "../../src/review/reviewCallBudget.js";

const APOLOGY = "本研究只是一次很不成熟的探索，疏漏之处在所难免，恳请读者海涵。";
const TEMPLATE = "该方法具有十分重要的理论意义和广阔的应用前景。";
const LIMIT = "由于只在一个城市的冬季路段采集数据，结论能否推广到雨雪天气尚待检验。";

const unit = (index: number, text: string, hash = `h${index}`): StyleAuditUnitInput => ({
  unitId: `sections/s${index}.tex::sec${index}`, file: `sections/s${index}.tex`, spanId: `sec${index}`, heading: `第${index}节`,
  unitIndex: 1, unitCount: 1, chars: text.length, contentHash: hash, text,
});

const finding = (quote: string, category = "repeated_modesty_apology") => ({
  quote, styleCategory: category, reason: "构造", necessity: "UNNECESSARY", constraints: [], action: "MINIMAL_REWRITE", rewrite: "",
});

const singleCall = (calls: string[]) => async ({ unit: u }: { unit: StyleAuditUnitInput }) => {
  calls.push(u.unitId);
  return {
    parsed: { findings: u.text.includes("不成熟") ? [finding(APOLOGY)] as never : [], unanchored: [], truncated: 0, unitNote: "" },
    taskId: `t-${u.unitId}`, promptSha256: "p", model: "m",
  };
};

/** 构造批量回答：answer(label, text) 返回该单元的 JSON 条目（undefined = 输出中缺少该单元） */
const batchCall = (batches: string[][], answer: (label: string, text: string) => Record<string, unknown> | undefined) =>
  async ({ units }: { units: ReadonlyArray<{ unit: StyleAuditUnitInput; label: string }> }): Promise<StyleAuditBatchCallResult> => {
    batches.push(units.map((entry) => entry.unit.unitId));
    const entries = units.map((entry) => answer(entry.label, entry.unit.text)).filter((entry): entry is Record<string, unknown> => entry !== undefined);
    return {
      outcomes: parseBatchStyleAuditOutput({ units: entries }, units.map((entry) => ({ label: entry.label, text: entry.unit.text })), "批量"),
      taskId: `batch-${batches.length}`, promptSha256: "bp", model: "m", usage: { inputTokens: 100 },
    };
  };

const base = {
  projectId: "p1", round: 1, reviewedRevision: 2, isHeadingOnly: (text: string) => /^\s*\\section\{[^}]*\}\s*$/.test(text),
  previous: null, previousRevision: null, admitCall: () => true as const, concurrency: 1, maxCalls: 50,
};

describe("M17.1B 批量审查：一次调用、每单元独立结论", () => {
  it("5 个短单元 → 1 次批量调用；每个单元 COMPLETE 且 finding 只记在自己的单元上", async () => {
    const singles: string[] = [];
    const batches: string[][] = [];
    const units = [unit(1, `${APOLOGY}其余正文。`), unit(2, "第二节正文：给出实验设置。"), unit(3, `${TEMPLATE}另有正文。`), unit(4, `${LIMIT}`), unit(5, "第五节正文：总结。")];
    const report = await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 4000, maxUnits: 6 },
      callAudit: singleCall(singles),
      callBatchAudit: batchCall(batches, (label, text) => ({
        unit: label,
        styleFindings: text.includes("不成熟") ? [finding(APOLOGY)] : text.includes("广阔") ? [finding(TEMPLATE, "mechanical_template")] : text.includes("雨雪") ? [{ ...finding(LIMIT, "required_limitation"), necessity: "REQUIRED", action: "KEEP" }] : [],
      })),
    });
    expect(batches).toEqual([units.map((u) => u.unitId)]);
    expect(singles).toEqual([]);
    expect(report.calls).toMatchObject({ audit: 1, retries: 0, batchCalls: 1, batchedUnits: 5, batchFallbackUnits: 0 });
    expect(report.units.every((u) => u.status === "COMPLETE" && u.batchSize === 5 && u.batchId === report.units[0]!.batchId)).toBe(true);
    expect(report.coverage).toMatchObject({ state: "COMPLETE", completedUnits: 5 });
    expect(report.findings.map((f) => [f.unitId, f.styleCategory])).toEqual([
      [units[0]!.unitId, "repeated_modesty_apology"],
      [units[2]!.unitId, "mechanical_template"],
      [units[3]!.unitId, "required_limitation"],
    ]);
    // 机器分级照旧作用于批量结果：必要限定恒 KEEP
    expect(report.findings[2]!.disposition).toBe("KEEP");
    // usage 只记在批次上，不重复记到单元
    expect(report.batches).toHaveLength(1);
    expect(report.units.some((u) => u.usage !== undefined)).toBe(false);
  });

  it("跨单元串引：U1 的回答引用了 U2 的句子 → 该条丢弃（QUOTE_NOT_IN_UNIT），不会记到 U1", async () => {
    const units = [unit(1, "第一节正文：方法描述。"), unit(2, `${APOLOGY}第二节其余正文。`)];
    const report = await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 4000, maxUnits: 6 }, callAudit: singleCall([]),
      callBatchAudit: batchCall([], (label) => ({ unit: label, styleFindings: label === "U1" ? [finding(APOLOGY)] : [] })),
    });
    expect(report.findings).toHaveLength(0);
    expect(report.unanchored).toEqual([expect.objectContaining({ unitId: units[0]!.unitId, reason: "QUOTE_NOT_IN_UNIT" })]);
  });

  it("批量输出缺少某个单元 / 该单元结构违约 → 只有该单元回退单单元调用，其余单元照常（失败隔离）", async () => {
    const singles: string[] = [];
    const units = [unit(1, `${APOLOGY}其余正文。`), unit(2, "第二节正文：实验设置。"), unit(3, "第三节正文：结果分析。")];
    const report = await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 4000, maxUnits: 6 }, callAudit: singleCall(singles),
      callBatchAudit: batchCall([], (label) => (label === "U2" ? undefined : label === "U3" ? { unit: label, styleFindings: "无" } : { unit: label, styleFindings: [] })),
    });
    expect(singles).toEqual([units[1]!.unitId, units[2]!.unitId]);
    expect(report.calls).toMatchObject({ audit: 3, batchCalls: 1, batchedUnits: 1, batchFallbackUnits: 2 });
    expect(report.units[1]).toMatchObject({ status: "COMPLETE", batchFallbackReason: expect.stringMatching(/BATCH_UNIT_MISSING/) });
    expect(report.units[2]).toMatchObject({ status: "COMPLETE", batchFallbackReason: expect.stringMatching(/styleFindings/) });
    // U1 的批量结论是「无问题」——那是合法的空数组，不会因为其它单元失败被作废
    expect(report.units[0]).toMatchObject({ status: "COMPLETE", batchSize: 3 });
    expect(report.coverage.state).toBe("COMPLETE");
  });

  it("整批调用失败（非法 JSON / 超时）→ 全部单元回退单单元调用；单单元也失败 → FAILED，覆盖 PARTIAL（不冒充已审）", async () => {
    const units = [unit(1, "第一节正文：方法描述。"), unit(2, "第二节正文：实验设置。")];
    const report = await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 4000, maxUnits: 6 },
      callAudit: async (input) => {
        if (input.unit.unitId.includes("s2")) throw new Error("风格审查（u）：缺少 styleFindings 数组");
        return singleCall([])(input);
      },
      callBatchAudit: async () => { throw new StructuredOutputError("批量风格审查：缺少 units 数组", "missing_field", "units"); },
    });
    expect(report.calls).toMatchObject({ batchCalls: 1, batchFallbackUnits: 2, audit: 3, retries: 1, failures: 1 });
    expect(report.units.map((u) => u.status)).toEqual(["COMPLETE", "FAILED"]);
    expect(report.units[1]!.batchFallbackReason).toMatch(/BATCH_CALL_FAILED/);
    expect(report.coverage.state).toBe("PARTIAL");
  });

  it("超过字符上限的单元单独调用；批大小 1 走单单元路径（与 M17.1 相同）", async () => {
    const singles: string[] = [];
    const batches: string[][] = [];
    const long = `第一节正文：${"实验设置与评测协议的详细描述。".repeat(40)}`;
    const units = [unit(1, long), unit(2, "第二节正文：实验设置。"), unit(3, "第三节正文：结果。")];
    await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 300, maxUnits: 6 }, callAudit: singleCall(singles),
      callBatchAudit: batchCall(batches, (label) => ({ unit: label, styleFindings: [] })),
    });
    expect(singles).toEqual([units[0]!.unitId]);
    expect(batches).toEqual([[units[1]!.unitId, units[2]!.unitId]]);
  });

  it("跨轮：未改动单元零调用复用；只有改动单元进入（单个改动单元 = 单单元调用）", async () => {
    const units = [unit(1, `${APOLOGY}其余正文。`), unit(2, "第二节正文：实验设置。"), unit(3, "第三节正文：结果。")];
    const first = await runAcademicStyleAudit({
      ...base, units, batch: { maxChars: 4000, maxUnits: 6 }, callAudit: singleCall([]),
      callBatchAudit: batchCall([], (label, text) => ({ unit: label, styleFindings: text.includes("不成熟") ? [finding(APOLOGY)] : [] })),
    });
    const singles: string[] = [];
    const batches: string[][] = [];
    const second = await runAcademicStyleAudit({
      ...base, round: 2, previous: first, batch: { maxChars: 4000, maxUnits: 6 },
      units: [units[0]!, unit(2, "第二节正文：实验设置已补充。", "h2b"), units[2]!],
      callAudit: singleCall(singles), callBatchAudit: batchCall(batches, (label) => ({ unit: label, styleFindings: [] })),
    });
    expect(batches).toEqual([]);
    expect(singles).toEqual([units[1]!.unitId]);
    expect(second.units.map((u) => u.status)).toEqual(["REUSED", "COMPLETE", "REUSED"]);
    expect(second.findings[0]!.lineage).toMatchObject({ round: 2, reusedFromRound: 1 });
  });

  it("批量 prompt 与单单元 prompt 共用同一套规则正文；每个单元带标签与结束标记", () => {
    const text = `${APOLOGY}其余正文。`;
    const single = buildUnitStyleAuditPrompt({ unit: { file: "a.tex", heading: "引言", unitIndex: 1, unitCount: 1, text }, candidates: scanStyleCandidates(text) });
    const batch = buildBatchStyleAuditPrompt({ units: [
      { label: "U1", file: "a.tex", heading: "引言", unitIndex: 1, unitCount: 1, text, candidates: scanStyleCandidates(text) },
      { label: "U2", file: "b.tex", heading: "方法", unitIndex: 1, unitCount: 1, text: "第二节正文。", candidates: [] },
    ] });
    const rules = single.slice(single.indexOf("优先级（从高到低）"), single.indexOf("不要报告本来准确"));
    expect(rules.length).toBeGreaterThan(500);
    expect(batch).toContain(rules);
    expect(batch).toMatch(/===== 单元 U1（a\.tex · 引言 · 1\/1，完整无截断）=====\n/);
    expect(batch).toContain("===== 单元 U2 结束 =====");
  });

  it("parseBatchStyleAuditOutput：units 缺失 = 整批违约（抛出）；重复标签 = 该单元结论不唯一（失败）", () => {
    expect(() => parseBatchStyleAuditOutput({ styleFindings: [] }, [{ label: "U1", text: "第一节正文。" }], "批量")).toThrow(StructuredOutputError);
    const outcomes = parseBatchStyleAuditOutput(
      { units: [{ unit: "U1", styleFindings: [] }, { unit: "U1", styleFindings: [] }, { unit: "U2", styleFindings: [] }] },
      [{ label: "U1", text: "第一节正文。" }, { label: "U2", text: "第二节正文。" }],
      "批量",
    );
    expect(outcomes.get("U1")).toMatchObject({ ok: false, error: expect.stringMatching(/BATCH_UNIT_DUPLICATED/) });
    expect(outcomes.get("U2")).toMatchObject({ ok: true });
  });
});

describe("M17.1B 预算准入：软建议为硬依赖让位", () => {
  it("estimateStyleAuditReserve：修订按「硬问题目标数」与「上次修订实测」取大，再加本轮复审实测", () => {
    // M17.2.3 r2 实录：硬问题 2 个目标（abstract / discussion）、上次 revision.revise 实测 3、本轮三路审稿 3 → 预留 6
    expect(estimateStyleAuditReserve({ roundsLeft: true, hardIssueTargets: 2, lastRevisionCalls: 3, requiredReviewCallsThisRound: 3 }).reserve).toBe(6);
    // r1：尚无修订实测 → 用硬问题目标数 2
    expect(estimateStyleAuditReserve({ roundsLeft: true, hardIssueTargets: 2, requiredReviewCallsThisRound: 3 }).reserve).toBe(5);
    expect(estimateStyleAuditReserve({ roundsLeft: false, hardIssueTargets: 4, lastRevisionCalls: 3, requiredReviewCallsThisRound: 3 }).reserve).toBe(0);
    expect(estimateStyleAuditReserve({ roundsLeft: true, hardIssueTargets: 0, lastRevisionCalls: 3, requiredReviewCallsThisRound: 3 }).reserve).toBe(0);
  });

  it("预留拒绝 → SKIPPED_BUDGET（原因写明预留，计入 skippedForReserve），覆盖 PARTIAL；复用单元不受影响", async () => {
    const units = [unit(1, `${APOLOGY}其余正文。`), unit(2, "第二节正文：实验设置。")];
    const first = await runAcademicStyleAudit({ ...base, units, callAudit: singleCall([]) });
    const singles: string[] = [];
    const reason = `${BUDGET_RESERVED_PREFIX}：剩余 4 次调用，须为后续修订与复审预留 6 次`;
    const second = await runAcademicStyleAudit({
      ...base, round: 2, previous: first, units: [units[0]!, unit(2, "第二节正文：实验设置已补充。", "h2b")],
      admitCall: () => reason, callAudit: singleCall(singles),
      budgetTrace: { remainingAtStart: 4, reserve: 6, basis: ["修订 3", "复审 3"] },
    });
    expect(singles).toEqual([]);
    expect(second.units.map((u) => u.status)).toEqual(["REUSED", "SKIPPED_BUDGET"]);
    expect(second.units[1]!.reason).toBe(reason);
    expect(second.coverage.state).toBe("PARTIAL");
    expect(second.budget).toEqual({ remainingAtStart: 4, reserve: 6, basis: ["修订 3", "复审 3"], skippedForReserve: 1 });
    // 复用单元的发现照常保留（预算不足不会让已有结论从 UI 消失）
    expect(second.findings).toHaveLength(1);
  });

  it("批量调用同样受准入约束：被拒时整批单元 SKIPPED_BUDGET，零调用", async () => {
    const batches: string[][] = [];
    const report = await runAcademicStyleAudit({
      ...base, units: [unit(1, "第一节正文：方法。"), unit(2, "第二节正文：实验。")], batch: { maxChars: 4000, maxUnits: 6 },
      admitCall: () => `${BUDGET_RESERVED_PREFIX}：测试`, callAudit: singleCall([]), callBatchAudit: batchCall(batches, (label) => ({ unit: label, styleFindings: [] })),
      budgetTrace: { remainingAtStart: 2, reserve: 5, basis: [] },
    });
    expect(batches).toEqual([]);
    expect(report.calls.audit).toBe(0);
    expect(report.units.map((u) => u.status)).toEqual(["SKIPPED_BUDGET", "SKIPPED_BUDGET"]);
    expect(report.budget?.skippedForReserve).toBe(2);
  });
});
