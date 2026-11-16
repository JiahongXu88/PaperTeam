/**
 * M17.1B：30 次 run 预算的确定性重放（零模型）。工作负载 = M17.2.3 真实运行实测的阶段调用成本与风格单元尺寸
 * （单元字符数来自真实 style-audit-r1/r2 账本；正文用人工构造的中文填充，不含真实论文内容）：
 *   前段 10 次（research / evidence / feasibility / outline / 6 节写作）→ 每轮三路审稿 3 次 → 风格审查 →
 *   修订（实测 3 次 / 轮，最多 2 轮）→ 第 3 轮复审 → gate 失败 → 修订轮次用完 → overflow HITL（作者 accept_draft → Draft，0 次）。
 * 风格审查用真实调度器 runAcademicStyleAudit + 真实预留估计 estimateStyleAuditReserve；planner 的「剩余 < 实测成本 → 预算终态」
 * 判定在 styleBudgetPlan.test.ts 中按 plan() 直接测试，此处用同一算术。
 */
import { describe, expect, it } from "vitest";

import { runAcademicStyleAudit, BUDGET_RESERVED_PREFIX, type StyleAuditUnitInput } from "../../src/review/academicStyleAuditRunner.js";
import { parseBatchStyleAuditOutput, type StyleAuditReport } from "../../src/review/academicStyleAudit.js";
import { estimateStyleAuditReserve } from "../../src/review/reviewCallBudget.js";

const LIMIT = 30;
const UNIT_CHARS_R1 = [547, 424, 1079, 409, 1475, 409, 227];
/** 第 1 轮修订改动的单元（真实 r2 账本：方法、实验两节指纹变化） */
const CHANGED_AFTER_REV1 = new Set([3, 4]);
const CHANGED_AFTER_REV2 = new Set([0, 5]);

const filler = (n: number, seed: string): string => {
  const sentence = `第${seed}节正文：在公开数据集上评估所提出的方法并报告结果。`;
  return sentence.repeat(Math.ceil(n / sentence.length)).slice(0, n);
};

function unitsFor(round: number): StyleAuditUnitInput[] {
  return UNIT_CHARS_R1.map((chars, index) => {
    const version = (round >= 2 && CHANGED_AFTER_REV1.has(index) ? 1 : 0) + (round >= 3 && CHANGED_AFTER_REV2.has(index) ? 1 : 0);
    const text = filler(chars, `${index + 1}v${version}`);
    return { unitId: `u${index}`, file: `sections/s${index}.tex`, spanId: `s${index}`, heading: `第${index + 1}节`, unitIndex: 1, unitCount: 1, chars, contentHash: `h${index}v${version}`, text };
  });
}

interface Policy { batch: boolean; reserve: boolean; plannerGuard: boolean }

export async function simulate(policy: Policy) {
  let used = 0;
  const trace: string[] = [];
  const remaining = () => LIMIT - used;
  /** 硬依赖 stage：一次性消耗 cost 次；剩余不足时——旧 planner 只在耗尽时停（中途被拒 → run failed），新 planner 按实测成本判定 */
  const hardStage = (name: string, cost: number, observed: number | undefined): "ok" | "budget_terminal" | "failed_mid_stage" => {
    if (remaining() <= 0) { trace.push(`${name}: budget_terminal (exhausted)`); return "budget_terminal"; }
    if (policy.plannerGuard && observed !== undefined && remaining() < observed) { trace.push(`${name}: budget_terminal (remaining ${remaining()} < observed ${observed})`); return "budget_terminal"; }
    if (remaining() < cost) { used = LIMIT; trace.push(`${name}: FAILED mid-stage (needed ${cost}, had ${LIMIT - (used - cost) })`); return "failed_mid_stage"; }
    used += cost;
    trace.push(`${name}: ${cost} -> used ${used}`);
    return "ok";
  };
  const reports: StyleAuditReport[] = [];
  const styleRound = async (round: number, previous: StyleAuditReport | null, hardIssueTargets: number, lastRevisionCalls: number | undefined, roundsLeft: boolean) => {
    const plan = estimateStyleAuditReserve({ roundsLeft, hardIssueTargets, ...(lastRevisionCalls !== undefined ? { lastRevisionCalls } : {}), requiredReviewCallsThisRound: 3 });
    const report = await runAcademicStyleAudit({
      projectId: "sim", round, previous, previousRevision: null, units: unitsFor(round), concurrency: 1, maxCalls: 80,
      isHeadingOnly: () => false,
      admitCall: () => {
        if (remaining() <= 0) return false;
        if (policy.reserve && remaining() - plan.reserve < 1) return `${BUDGET_RESERVED_PREFIX}：reserve ${plan.reserve}`;
        return true;
      },
      callAudit: async () => { used += 1; return { parsed: { findings: [], unanchored: [], truncated: 0, unitNote: "" }, taskId: "t", promptSha256: "p" }; },
      ...(policy.batch
        ? {
            batch: { maxChars: 4000, maxUnits: 6 },
            callBatchAudit: async ({ units }) => {
              used += 1;
              return { outcomes: parseBatchStyleAuditOutput({ units: units.map((entry) => ({ unit: entry.label, styleFindings: [] })) }, units.map((entry) => ({ label: entry.label, text: entry.unit.text })), "sim"), taskId: "b", promptSha256: "bp" };
            },
          }
        : {}),
    });
    reports.push(report);
    trace.push(`style r${round}: ${report.coverage.state} calls ${report.calls.audit} (reserve ${plan.reserve}) -> used ${used}`);
    return report;
  };

  let outcome = hardStage("front (research..sections)", 10, undefined);
  if (outcome !== "ok") return { outcome, used, trace, reports };
  // 第 1 轮
  if ((outcome = hardStage("review r1 trio", 3, undefined)) !== "ok") return { outcome, used, trace, reports };
  let style = await styleRound(1, null, 2, undefined, true);
  if ((outcome = hardStage("revision r1", 3, undefined)) !== "ok") return { outcome, used, trace, reports };
  // 第 2 轮
  if ((outcome = hardStage("review r2 trio", 3, 3)) !== "ok") return { outcome, used, trace, reports };
  style = await styleRound(2, style, 2, 3, true);
  if ((outcome = hardStage("revision r2", 3, 3)) !== "ok") return { outcome, used, trace, reports };
  // 第 3 轮（修订轮次已用完：之后 gate 失败 → overflow HITL → accept_draft → Draft，0 次）
  if ((outcome = hardStage("review r3 trio", 3, 3)) !== "ok") return { outcome, used, trace, reports };
  await styleRound(3, style, 2, 3, false);
  trace.push("gate r3 FAIL -> rounds exhausted -> hitl.revision_overflow -> Draft");
  return { outcome: "draft_reachable" as const, used, trace, reports };
}

describe("M17.1B 30 次预算重放（M17.2.3 实测成本）", () => {
  it("M17.1 行为（逐单元、无预留、planner 只在耗尽时停）→ 第 2 轮修订中途被拒，run 失败（与真实运行一致）", async () => {
    const result = await simulate({ batch: false, reserve: false, plannerGuard: false });
    expect(result.outcome).toBe("failed_mid_stage");
    expect(result.trace.find((line) => line.startsWith("revision r2"))).toMatch(/FAILED mid-stage/);
    // 风格单元调用 7 + 2 = 9（真实账本同数）
    expect(result.reports.map((report) => report.calls.audit)).toEqual([7, 2]);
  });

  it("只加 planner 守卫：不再中途失败，转为合法预算终态（但仍到不了第 3 轮复审）", async () => {
    const result = await simulate({ batch: false, reserve: false, plannerGuard: true });
    expect(result.outcome).toBe("budget_terminal");
  });

  it("M17.1B 缺省（逐单元 + 预留 + planner 守卫）→ 不再中途失败：第 2 轮风格审查为修订让位（PARTIAL，原因可见），之后以合法预算终态收口", async () => {
    const result = await simulate({ batch: false, reserve: true, plannerGuard: true });
    expect(result.outcome).toBe("budget_terminal");
    expect(result.trace.some((line) => /FAILED mid-stage/.test(line))).toBe(false);
    expect(result.reports[1]!.coverage.state).toBe("PARTIAL");
    expect(result.reports[1]!.units.filter((unit) => unit.status === "SKIPPED_BUDGET").every((unit) => unit.reason?.startsWith("BUDGET_RESERVED_FOR_REQUIRED_STAGES"))).toBe(true);
  });

  it("显式开启批量（PAPERTEAM_ACADEMIC_STYLE_AUDIT_BATCH_CHARS）+ 预留 + 守卫 → 三轮审稿与两轮修订在 30 次内完成，第 3 轮后进入 overflow / Draft", async () => {
    const result = await simulate({ batch: true, reserve: true, plannerGuard: true });
    expect(result.outcome).toBe("draft_reachable");
    expect(result.used).toBeLessThanOrEqual(LIMIT);
    // 第 1 轮 7 个单元（4570 字）→ 2 次批量调用；第 2 / 3 轮只审改动单元
    expect(result.reports[0]!.calls.audit).toBe(2);
    expect(result.reports[0]!.coverage.state).toBe("COMPLETE");
    expect(result.reports.slice(1).every((report) => report.coverage.state === "COMPLETE")).toBe(true);
    const styleCalls = result.reports.reduce((sum, report) => sum + report.calls.audit, 0);
    expect(styleCalls).toBeLessThan(9);
  });

  it("只批量、不预留：风格调用减少但在更紧的预算下仍可能挤占修订——预留与 planner 守卫是正确性约束，批量只是节省", async () => {
    const result = await simulate({ batch: true, reserve: false, plannerGuard: false });
    // 在 30 次下批量本身已足够；预留的作用在 thesisConvergence 场景 F（更紧预算）中验证
    expect(result.outcome).toBe("draft_reachable");
  });
});
