/**
 * M17.1B：planner 按「同一 stage 在本 run 的实测调用成本」判断剩余预算是否够派发（plan() 级，确定性）。
 *
 * M17.2.3 真实运行实录：上一次 revision.revise 用了 3 次调用，剩余 2 次时仍派发修订 → 第 3 次请求在 stage 中途被
 * 硬上限拒绝 → run failed（无 Draft）。修复后：剩余低于实测成本 → overflow HITL / Draft（与预算耗尽同一合法终态）。
 * 风格审查对 review.run 成本的贡献不计入复审必需成本；单元模式 review（增量复用）不按上一轮成本判定。
 */
import { describe, expect, it } from "vitest";

import { createIdeaToPaperDefinition, type WorkflowServices } from "../../src/workflow/definitions.js";
import type { WorkflowState } from "../../src/workflow/types.js";

function stateWith(completed: string[], results: Record<string, Record<string, unknown>>): WorkflowState {
  return {
    schemaVersion: 1,
    runId: "w-test",
    projectId: "p-test",
    workflowKind: "idea_to_paper",
    status: "running",
    createdAt: "2026-11-16T00:00:00Z",
    updatedAt: "2026-11-16T00:00:00Z",
    completedStages: [...new Set(completed)],
    stageResults: { ...Object.fromEntries(completed.map((id) => [id, { done: true }])), ...results },
    stageHistory: completed.map((stageId, index) => ({
      stageId, attempt: 1, status: "completed" as const, startedAt: "2026-11-16T00:00:00Z", finishedAt: "2026-11-16T00:00:01Z", seq: index,
    })),
    inputs: {},
    eventsSeq: 0,
  } as unknown as WorkflowState;
}

const FRONT = ["target.benchmark", "target.profile", "target.readiness", "research.idea", "evidence.ground", "research.feasibility", "hitl.feasibility_confirm", "outline.plan", "hitl.outline_confirm", "writing.sections"];
const ROUND = ["citation.verify", "review.run", "quality.gate"];

function servicesWith(remainingCalls: number | undefined): WorkflowServices {
  return {
    review: { maxRevisionRounds: 2 },
    ...(remainingCalls !== undefined
      ? {
          modelBudget: {
            snapshotSync: () => ({
              runId: "w-test", calls: 30 - remainingCalls, tokens: 0,
              limits: { maxModelCallsPerRun: 30, maxRunTokensPerRun: 0 }, exceeded: false, remainingCalls,
            }),
          },
        }
      : {}),
  } as unknown as WorkflowServices;
}

/** 第二轮 gate 失败、计划新鲜（2 条可派发）→ 下一步本应是 revision.revise */
const SECOND_ROUND_PLANNED = [...FRONT, ...ROUND, "revision.plan", "revision.revise", "revision.validate", ...ROUND, "revision.plan"];
function secondRoundPlanned(reviewMode: "digest" | "units" = "digest"): WorkflowState {
  return stateWith(SECOND_ROUND_PLANNED, {
    "hitl.feasibility_confirm": { decision: "approve" },
    "hitl.outline_confirm": { decision: "approve" },
    "review.run": { round: 2, critical: 0, major: 2, blocking: 0, modelCallsUsed: 5, styleAuditCalls: 2, reviewMode },
    "quality.gate": { passed: false, round: 2, reasons: ["major"] },
    "revision.plan": { planned: 2, round: 2 },
    "revision.revise": { revisedSections: 2, appliedItems: 2, modelCallsUsed: 3 },
    "revision.validate": { blocked: false, validationId: "v1" },
  });
}

/** 第一轮修订已完成、引用已核验 → 下一步本应是 review.run（第二轮） */
function awaitingSecondReview(reviewMode: "digest" | "units"): WorkflowState {
  return stateWith([...FRONT, ...ROUND, "revision.plan", "revision.revise", "revision.validate", "citation.verify"], {
    "hitl.feasibility_confirm": { decision: "approve" },
    "hitl.outline_confirm": { decision: "approve" },
    "review.run": { round: 1, critical: 1, major: 3, blocking: 1, modelCallsUsed: 10, styleAuditCalls: 7, reviewMode },
    "quality.gate": { passed: false, round: 1, reasons: ["critical"] },
    "revision.plan": { planned: 2, round: 1 },
    "revision.revise": { revisedSections: 2, appliedItems: 2, modelCallsUsed: 3 },
    "revision.validate": { blocked: false, validationId: "v1" },
  });
}

describe("M17.1B planner：剩余调用低于实测成本 → 预算终态（不在 stage 中途失败）", () => {
  it("基线：无预算账本 → 照常派发修订", () => {
    expect(createIdeaToPaperDefinition(servicesWith(undefined)).plan(secondRoundPlanned())).toEqual({ kind: "stage", stageId: "revision.revise" });
  });

  it("M17.2.3 形态：上次修订实测 3、剩余 2 → 不派发修订，进入 overflow HITL（作者可 accept_draft）", () => {
    expect(createIdeaToPaperDefinition(servicesWith(2)).plan(secondRoundPlanned())).toEqual({ kind: "stage", stageId: "hitl.revision_overflow" });
  });

  it("剩余 = 实测成本 → 照常派发修订（只在确实不够时才停）", () => {
    expect(createIdeaToPaperDefinition(servicesWith(3)).plan(secondRoundPlanned())).toEqual({ kind: "stage", stageId: "revision.revise" });
  });

  it("overflow 已回答 accept_draft → Draft 链（build.draft），终态 summary 标注 modelBudgetInsufficient", () => {
    const state = secondRoundPlanned();
    (state.stageResults as Record<string, unknown>)["hitl.revision_overflow"] = { decision: "accept_draft" };
    const definition = createIdeaToPaperDefinition(servicesWith(2));
    expect(definition.plan(state)).toEqual({ kind: "stage", stageId: "build.draft" });
    const built = stateWith([...SECOND_ROUND_PLANNED, "build.draft"], { ...(state.stageResults as Record<string, Record<string, unknown>>), "build.draft": { buildOk: true, revision: 5 } });
    const decision = definition.plan(built);
    expect(decision, JSON.stringify(decision)).toMatchObject({ kind: "complete" });
    const summary = (decision as { completion?: { summary?: Record<string, unknown> } }).completion?.summary ?? (decision as { summary?: Record<string, unknown> }).summary;
    expect(summary?.["modelBudgetInsufficient"]).toBe(true);
    expect(summary?.["modelBudgetExhausted"]).toBeUndefined();
  });

  it("digest 复审：必需成本 = review.run 实测 − 风格审查调用（10 − 7 = 3）；剩余 2 → overflow，剩余 3 → review.run", () => {
    expect(createIdeaToPaperDefinition(servicesWith(2)).plan(awaitingSecondReview("digest"))).toEqual({ kind: "stage", stageId: "hitl.revision_overflow" });
    // 风格调用不计入必需成本：剩余 3 足够复审（若按 10 计会错误地提前停止）
    expect(createIdeaToPaperDefinition(servicesWith(3)).plan(awaitingSecondReview("digest"))).toEqual({ kind: "stage", stageId: "review.run" });
  });

  it("单元模式复审（增量复用，上一轮成本不是下限）→ 不按实测成本拦截，只在耗尽时停", () => {
    expect(createIdeaToPaperDefinition(servicesWith(1)).plan(awaitingSecondReview("units"))).toEqual({ kind: "stage", stageId: "review.run" });
  });
});
