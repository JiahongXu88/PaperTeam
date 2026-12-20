import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { HitlPanel } from "../src/components/project/HitlPanel.js";
import { WorkflowPanel } from "../src/components/project/WorkflowPanel.js";
import { ApiError } from "../src/api/client.js";
import type { WorkflowRunView } from "../src/types/api.js";
import { renderWithProviders } from "./helpers.js";

/**
 * HITL 决策面板（M4.5）：
 * - payload 按 stageId 渲染（可行性结论 / 大纲 / 改进计划 / 修订耗尽）
 * - 动作严格来自 awaiting.options（未提供的动作不出现）
 * - approve / adjust / revise 的 payload contract 与后端 definitions.ts 一致
 * - 表单校验（空值不可提交）+ pending 禁用全部动作（防双击重复提交）
 * - 过期请求（409 WORKFLOW_INVALID_STATE）：展示错误并失效 run 列表
 * - cancel 走 decision 通道（POST resume decision=cancel，留档 inputs）
 */

vi.mock("../src/api/runs.js", () => ({
  listProjectRuns: vi.fn(),
  cancelWorkflowRun: vi.fn(),
  createWorkflowRun: vi.fn(),
  resumeWorkflowRun: vi.fn(),
}));

vi.mock("../src/api/paper.js", () => ({
  exportReviewReport: vi.fn(),
}));

// M4.6：WorkflowPanel 内嵌质量门禁面板；HITL 用例默认空态
vi.mock("../src/api/evidence.js", () => ({
  listEvidence: vi.fn(async () => []),
  getEvidence: vi.fn(),
  confirmEvidenceVerified: vi.fn(),
  getQualityGate: vi.fn(async () => ({
    rounds: [],
    round: null,
    gate: null,
    reviewSummary: null,
    latestReviewRound: null,
    stale: false,
  })),
  reevaluateQualityGate: vi.fn(),
}));

const runsApi = await import("../src/api/runs.js");
const noop = () => {};

function hitlRunFixture(overrides: Partial<WorkflowRunView> = {}): WorkflowRunView {
  return {
    runId: "w-hitl00001",
    projectId: "p-hitl0001",
    workflowKind: "idea_to_paper",
    status: "awaiting_input",
    currentStage: "hitl.feasibility_confirm",
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:10:00.000Z",
    startedAt: "2026-09-09T00:00:05.000Z",
    awaiting: {
      stageId: "hitl.feasibility_confirm",
      prompt: "调研与可行性评估已完成，请确认研究目标后继续",
      options: ["approve", "adjust", "cancel"],
      payload: {
        level: "MEDIUM",
        reasons: ["研究空白明确", "评估协议贡献清晰"],
        missingRequirements: ["缺少 Baseline 对比实验"],
        requiredExperiments: ["在公开 QA 基准上与 3 个基线对比"],
        recommendations: ["先固定评估协议，再做消融"],
        suggestedTargetAdjustment: ["下调为核心期刊"],
      },
    },
    error: null,
    completion: null,
    progress: null,
    completedStages: ["research.idea", "research.feasibility"],
    ...overrides,
  };
}

function renderHitl(run: WorkflowRunView) {
  return renderWithProviders(<HitlPanel run={run} />);
}

describe("HitlPanel：payload 渲染（统一 shell，按 stageId 差异化）", () => {
  it("可行性节点：等级徽章 + 理由 / 缺口 / 实验 / 建议列表 + 调整建议", async () => {
    renderHitl(hitlRunFixture());
    const panel = await screen.findByTestId("hitl-panel");
    expect(panel).toHaveTextContent("等待你的确认");
    expect(panel).toHaveTextContent("调研与可行性评估已完成");
    expect(screen.getByTestId("hitl-payload-feasibility")).toHaveTextContent("中");
    expect(panel).toHaveTextContent("研究空白明确");
    expect(panel).toHaveTextContent("缺少 Baseline 对比实验");
    expect(panel).toHaveTextContent("在公开 QA 基准上与 3 个基线对比");
    expect(panel).toHaveTextContent("先固定评估协议，再做消融");
  });

  it("可行性节点：suggestedTargetAdjustment 为 Backend 拼接的字符串时也要显示（按「；」拆条）", async () => {
    renderHitl(
      hitlRunFixture({
        awaiting: {
          stageId: "hitl.feasibility_confirm",
          prompt: "调研与可行性评估已完成，请确认研究目标后继续",
          options: ["approve", "adjust", "cancel"],
          payload: {
            level: "MEDIUM",
            reasons: ["方法贡献点明确"],
            missingRequirements: [],
            requiredExperiments: [],
            recommendations: [],
            suggestedTargetAdjustment: "若能补齐消融，当前核心期刊目标可维持。；若仅有单指标对比，建议下调为一般期刊。",
          },
        },
      }),
    );
    const block = await screen.findByTestId("hitl-target-adjustment");
    expect(block).toHaveTextContent("当前核心期刊目标可维持");
    expect(block).toHaveTextContent("建议下调为一般期刊");
    expect(block.querySelectorAll("li")).toHaveLength(2);
    // 调整目标表单沿用同一拆分结果
    await userEvent.click(screen.getByTestId("hitl-adjust"));
    expect(await screen.findByTestId("hitl-adjust-form")).toHaveTextContent("建议下调为一般期刊");
  });

  it("修订复核节点：approve / reject / needs_review 三个后端选项都有 UI 动作；reject 需二次确认", async () => {
    const user = userEvent.setup();
    const fixture = hitlRunFixture({
      currentStage: "hitl.revision_validation",
      awaiting: {
        stageId: "hitl.revision_validation",
        prompt: "本轮修订的自动复核发现风险项",
        options: ["approve", "reject", "needs_review"],
        payload: {
          validationId: "val-r1-rev3",
          revision: 3,
          sourceRevision: 2,
          items: [{ id: "f-1", kind: "review_finding", section: "sections/experiments.tex", status: "rejected", category: "fact_preservation", reasons: ["placeholder_regression"] }],
          rejectedItems: [{ id: "f-1", category: "fact_preservation", reason: "placeholder_regression", evidence: [] }],
        },
      },
    });
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(hitlRunFixture({ status: "running", awaiting: null, currentStage: "citation.verify" }));
    renderHitl(fixture);
    await screen.findByTestId("hitl-panel");
    expect(screen.getByTestId("hitl-approve")).toBeInTheDocument();
    expect(screen.getByTestId("hitl-needs-review")).toBeInTheDocument();
    expect(screen.getByTestId("hitl-reject")).toBeInTheDocument();
    // needs_review 直接提交
    await user.click(screen.getByTestId("hitl-needs-review"));
    await waitFor(() => expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", { action: "needs_review" }));
    // reject：先二次确认，确认后才提交 decision=reject
    vi.mocked(runsApi.resumeWorkflowRun).mockClear();
    renderHitl(fixture);
    const rejectButtons = await screen.findAllByTestId("hitl-reject");
    await user.click(rejectButtons[rejectButtons.length - 1]!);
    expect(vi.mocked(runsApi.resumeWorkflowRun)).not.toHaveBeenCalled();
    const confirm = await screen.findByTestId("hitl-reject-confirm");
    await user.click(within(confirm).getByRole("button", { name: "拒绝并恢复" }));
    await waitFor(() => expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", { action: "reject" }));
  });

  it("M15.20 改进计划节点：展示编辑契约（范围 / 受保护数值 / 审计禁改 / 文本改数告警）；知悉前不可批准；批准携带 planHash + 逐项勾选的值变更", async () => {
    const user = userEvent.setup();
    const fixture = hitlRunFixture({
      workflowKind: "existing_paper_improvement",
      currentStage: "hitl.plan_confirm",
      awaiting: {
        stageId: "hitl.plan_confirm",
        prompt: "改进计划已生成，请确认后开始逐节改造",
        options: ["approve", "revise", "cancel"],
        payload: {
          items: [
            { id: "improvement:1", section: "sections/sec01.tex", logicalSection: "abstract", actionType: "modify", action: "把旧值 5.402 改为 3.312（作者已批准）", priority: "high" },
            { id: "improvement:2", section: "sections/sec05.tex", actionType: "modify", action: "统一表格精度", priority: "medium", expectedFactChanges: [{ before: "45.042", after: "45.04" }] },
          ],
          totalItems: 2,
          planHash: "h".repeat(64),
          approvalToken: "tok123",
          editContracts: [
            {
              itemId: "improvement:1", target: "abstract", scope: "anchors", anchor: "improving the previous best HOTA by 5.402",
              protectedValueCount: 4, protectedValuesSample: ["5.402", "6.075", "11.549", "12.789"], proposedValueChanges: [],
              linkedAuditContract: { contractId: "ec-1", hardNumericFreeze: true, anchors: ["improving ..."], conflicts: ["建议换数与禁改冲突——禁改优先"] },
              unstructuredValueChangeWarning: "计划文本点名了受保护数值（5.402）并出现目标中没有的数值（3.312）——计划文字不构成改数授权",
            },
            {
              itemId: "improvement:2", target: "sections/sec05.tex", scope: "whole_target", protectedValueCount: 2, protectedValuesSample: ["45.042", "57.108"],
              proposedValueChanges: [{ before: "45.042", after: "45.04", basis: "表格精度", blockedByHardFreeze: false }],
            },
          ],
        },
      },
    });
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(hitlRunFixture({ status: "running", awaiting: null, currentStage: "revision.apply" }));
    renderHitl(fixture);
    const section = await screen.findByTestId("hitl-plan-contracts");
    expect(section).toHaveTextContent("计划文字中的「改为 / 已批准」不构成授权");
    expect(screen.getByTestId("hitl-contract-hard-freeze-improvement:1")).toHaveTextContent("计划批准不能解除");
    expect(screen.getByTestId("hitl-contract-warning-improvement:1")).toHaveTextContent("不构成改数授权");
    expect(screen.getByTestId("hitl-contract-protected-improvement:1")).toHaveTextContent("5.402");
    // 有契约提示未知悉 → 不可批准
    expect(screen.getByTestId("hitl-approve")).toBeDisabled();
    await user.click(screen.getByTestId("hitl-contract-notice-ack"));
    await user.click(screen.getByTestId("hitl-contract-change-improvement:2-45.042"));
    await user.click(screen.getByTestId("hitl-approve"));
    await waitFor(() => expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", {
      action: "approve",
      payload: { planHash: "h".repeat(64), approvalToken: "tok123", approvedFactChanges: [{ itemId: "improvement:2", before: "45.042", after: "45.04" }] },
    }));
  });

  it("学位论文确认展示主线与范围风险", () => {
    renderHitl(hitlRunFixture({
      currentStage:"hitl.outline_confirm",
      awaiting:{stageId:"hitl.outline_confirm", prompt:"核对结构", options:["cancel"],
        payload:{storyline:{narrative:"合成研究主线",scopeConcerns:["缺少对照章节"]}}},
    }));
    expect(screen.getByTestId("thesis-outline-payload")).toHaveTextContent("缺少对照章节");
  });

  it("大纲节点：标题 + 摘要 + 章节列表；动作只有 继续 / 提出修改意见 / 取消任务", async () => {
    renderHitl(
      hitlRunFixture({
        currentStage: "hitl.outline_confirm",
        awaiting: {
          stageId: "hitl.outline_confirm",
          prompt: "大纲已生成，请确认后开始分节写作",
          options: ["approve", "revise", "cancel"],
          payload: {
            title: "小语料场景下检索增强生成的系统评估",
            abstract: "本文提出一套小语料 RAG 评估协议。",
            sections: [
              { id: "introduction", title: "引言", file: "introduction.tex" },
              { id: "method", title: "评估方法", file: "method.tex" },
            ],
          },
        },
        completedStages: ["research.idea", "research.feasibility", "hitl.feasibility_confirm", "outline.plan"],
      }),
    );
    expect(await screen.findByTestId("hitl-payload-outline")).toHaveTextContent("小语料场景下检索增强生成的系统评估");
    expect(screen.getByTestId("hitl-outline-sections")).toHaveTextContent("引言");
    expect(screen.getByTestId("hitl-outline-sections")).toHaveTextContent("评估方法");
    // 严格按 options 渲染：大纲节点没有 adjust
    expect(screen.getByTestId("hitl-approve")).toBeInTheDocument();
    expect(screen.getByTestId("hitl-revise")).toBeInTheDocument();
    expect(screen.queryByTestId("hitl-adjust")).toBeNull();
    expect(screen.getByTestId("hitl-cancel")).toBeInTheDocument();
  });

  it("改进计划节点：条目 + 优先级；修订耗尽节点：Gate 结论 + 审稿规模", async () => {
    const { unmount } = renderWithProviders(
      <HitlPanel
        run={hitlRunFixture({
          workflowKind: "existing_paper_improvement",
          currentStage: "hitl.plan_confirm",
          awaiting: {
            stageId: "hitl.plan_confirm",
            prompt: "改进计划已生成，请确认后开始逐节改造",
            options: ["approve", "revise", "cancel"],
            payload: {
              feasibilityLevel: "LOW",
              items: [
                { section: "sections/experiments.tex", action: "补充统计显著性检验", priority: "high" },
                { section: "sections/introduction.tex", action: "增加最新基线讨论", priority: "medium" },
              ],
            },
          },
        })}
      />,
    );
    expect(await screen.findByTestId("hitl-payload-plan")).toHaveTextContent("补充统计显著性检验");
    expect(screen.getByTestId("hitl-plan-items")).toHaveTextContent("优先处理");
    // M14.8.1-MOT：条目总数如实呈现（旧 payload 无 totalItems 时按展示数计）
    expect(screen.getByTestId("hitl-plan-count")).toHaveTextContent("共 2 条计划条目");
    unmount();
    const truncated = renderWithProviders(
      <HitlPanel
        run={hitlRunFixture({
          workflowKind: "existing_paper_improvement",
          currentStage: "hitl.plan_confirm",
          awaiting: {
            stageId: "hitl.plan_confirm",
            prompt: "改进计划已生成，请确认后开始逐节改造",
            options: ["approve", "revise", "cancel"],
            payload: { items: [{ section: "main.tex", action: "改写摘要", priority: "high" }], totalItems: 90 },
          },
        })}
      />,
    );
    expect(await screen.findByTestId("hitl-plan-count")).toHaveTextContent("共 90 条计划条目（此处展示前 1 条");
    truncated.unmount();

    renderWithProviders(
      <HitlPanel
        run={hitlRunFixture({
          currentStage: "hitl.revision_overflow",
          awaiting: {
            stageId: "hitl.revision_overflow",
            prompt: "自动修订已达上限，请决策",
            options: ["accept_draft", "revise_more", "cancel"],
            payload: {
              gatePassed: false,
              gateReasons: ["academicScore 66 < 80", "critical 问题 1 项"],
              review: { critical: 1, major: 2, blocking: 1 },
              buildOk: false,
              buildError: null,
            },
          },
        })}
      />,
    );
    const overflow = await screen.findByTestId("hitl-payload-overflow");
    expect(overflow).toHaveTextContent("未通过");
    expect(overflow).toHaveTextContent("严重 1 / 主要 2 / 阻断性 1");
    // overflow 节点动作：接受为草稿 / 再修一轮 / 取消；没有 approve
    expect(screen.getByTestId("hitl-accept-draft")).toBeInTheDocument();
    expect(screen.getByTestId("hitl-revise-more")).toBeInTheDocument();
    expect(screen.queryByTestId("hitl-approve")).toBeNull();
  });

  it("修订不收敛节点（M4.7）：收敛结论 + 两轮记分卡对比 + 计划规模 + 决策动作", async () => {
    renderHitl(
      hitlRunFixture({
        currentStage: "hitl.revision_stalled",
        awaiting: {
          stageId: "hitl.revision_stalled",
          prompt: "连续两轮修订没有实质改善，请决策",
          options: ["accept_draft", "revise_more", "cancel"],
          payload: {
            outcome: "CONVERGED",
            gateReasons: ["academicScore 72 < 80", "major 问题 2 项"],
            scorecard: {
              previous: { round: 1, critical: 1, major: 3, blocking: 1, academicScore: 70 },
              current: { round: 2, critical: 1, major: 2, blocking: 1, academicScore: 72 },
            },
            plan: { planned: 4, skipped: 6 },
          },
        },
      }),
    );
    const stalled = await screen.findByTestId("hitl-payload-stalled");
    expect(stalled).toHaveTextContent("不再收敛");
    expect(stalled).toHaveTextContent("连续两轮修订没有实质改善");
    // 两轮对比表：上一轮 + 本轮（当前行加粗）
    const table = screen.getByTestId("hitl-scorecard");
    expect(table).toHaveTextContent("第 1 轮");
    expect(table).toHaveTextContent("第 2 轮");
    expect(table.querySelector(".hitl-scorecard-current")).not.toBeNull();
    expect(table).toHaveTextContent("72");
    // 计划规模：已派发 + 仅记录（次要问题不自动修改）
    expect(stalled).toHaveTextContent("4 项已派发");
    expect(stalled).toHaveTextContent("6 项仅记录");
    // 决策动作与 overflow 相同
    expect(screen.getByTestId("hitl-accept-draft")).toBeInTheDocument();
    expect(screen.getByTestId("hitl-revise-more")).toBeInTheDocument();
    expect(screen.queryByTestId("hitl-approve")).toBeNull();
  });

  it("修订不收敛节点（M11.3）：failureClass 终态语义渲染——NO_PROGRESS 不是系统崩溃", async () => {
    renderHitl(
      hitlRunFixture({
        currentStage: "hitl.revision_stalled",
        awaiting: {
          stageId: "hitl.revision_stalled",
          prompt: "修订迭代不再收敛，请决策",
          options: ["accept_draft", "revise_more", "cancel"],
          payload: {
            outcome: "CONVERGED",
            convergence: "STALLED",
            failureClass: "NO_PROGRESS",
            failureMessage: "自动修订已达到收敛上限，继续自动修改预计收益有限；当前稿可作为 Draft 使用。",
            gateReasons: ["academic_score_threshold: 74 < 80"],
          },
        },
      }),
    );
    const stalled = await screen.findByTestId("hitl-terminal-status");
    expect(stalled).toHaveTextContent("终态判定");
    expect(stalled).toHaveTextContent("自动修订已达收敛上限");
    expect(stalled).toHaveTextContent("继续自动修改预计收益有限");
  });

  it("修订不收敛节点（M11.3）：SYSTEM_FAILED 呈现守卫语义（danger 徽章）", async () => {
    renderHitl(
      hitlRunFixture({
        currentStage: "hitl.revision_stalled",
        awaiting: {
          stageId: "hitl.revision_stalled",
          prompt: "修订迭代不再收敛，请决策",
          options: ["accept_draft", "revise_more", "cancel"],
          payload: {
            outcome: "REGRESSION",
            failureClass: "SYSTEM_FAILED",
            gateReasons: ["fact_preservation: 存在未授权事实改写"],
          },
        },
      }),
    );
    const stalled = await screen.findByTestId("hitl-terminal-status");
    expect(stalled).toHaveTextContent("系统级失败");
    expect(stalled).toHaveTextContent("守卫未满足");
  });

  it("未知 stageId / 无 payload：只显示 prompt，不虚构内容", async () => {
    renderHitl(
      hitlRunFixture({
        awaiting: { stageId: "hitl.unknown_future", prompt: "新的待办节点", options: ["approve"] },
      }),
    );
    const panel = await screen.findByTestId("hitl-panel");
    expect(panel).toHaveTextContent("新的待办节点");
    expect(panel.querySelector(".hitl-payload")).toBeNull();
    expect(screen.getByTestId("hitl-approve")).toBeInTheDocument();
    expect(screen.queryByTestId("hitl-cancel")).toBeNull();
  });
});

describe("HitlPanel：决策提交", () => {
  beforeEach(() => {
    vi.mocked(runsApi.resumeWorkflowRun).mockReset();
  });

  it("approve：POST resume decision=approve；pending 期间全部动作禁用", async () => {
    const user = userEvent.setup();
    let resolveResume: ((run: WorkflowRunView) => void) | undefined;
    vi.mocked(runsApi.resumeWorkflowRun).mockImplementation(
      () =>
        new Promise<WorkflowRunView>((resolve) => {
          resolveResume = resolve;
        }),
    );
    renderHitl(hitlRunFixture());

    await user.click(await screen.findByTestId("hitl-approve"));
    expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", { action: "approve" });
    // pending：approve / adjust / cancel 全部禁用（双击无法发出第二个请求）
    expect(screen.getByTestId("hitl-approve")).toBeDisabled();
    expect(screen.getByTestId("hitl-adjust")).toBeDisabled();
    expect(screen.getByTestId("hitl-cancel")).toBeDisabled();

    await act(async () => {
      resolveResume?.(hitlRunFixture({ status: "running", awaiting: null, currentStage: "outline.plan" }));
    });
    await waitFor(() => expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledTimes(1));
  });

  it("adjust：表单校验（至少一项）+ payload 只携带填写字段", async () => {
    const user = userEvent.setup();
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(
      hitlRunFixture({ status: "running", awaiting: null, currentStage: "research.feasibility" }),
    );
    renderHitl(hitlRunFixture());

    await user.click(await screen.findByTestId("hitl-adjust"));
    // 空表单：提交禁用 + 提示
    expect(screen.getByTestId("hitl-adjust-submit")).toBeDisabled();
    expect(screen.getByText("至少填写一项才会提交。")).toBeInTheDocument();
    // 表单里的评估建议来自后端 payload（payload 区块也会展示同一建议，故限定在表单内查询）
    expect(within(screen.getByTestId("hitl-adjust-form")).getByText(/下调为核心期刊/)).toBeInTheDocument();

    await user.selectOptions(await screen.findByTestId("hitl-target-profile"), "core_journal");
    await user.type(screen.getByTestId("hitl-target-venue"), "  ");
    await user.click(screen.getByTestId("hitl-adjust-submit"));

    // 只带 targetProfile（targetVenue 空白被裁剪）
    expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", {
      action: "adjust",
      payload: { targetProfile: "core_journal" },
    });
  });

  it("revise：非空 feedback 才可提交；空值后端 409 场景由校验前置拦截", async () => {
    const user = userEvent.setup();
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(
      hitlRunFixture({ status: "running", awaiting: null, currentStage: "outline.plan" }),
    );
    renderHitl(
      hitlRunFixture({
        currentStage: "hitl.outline_confirm",
        awaiting: {
          stageId: "hitl.outline_confirm",
          prompt: "大纲已生成，请确认后开始分节写作",
          options: ["approve", "revise", "cancel"],
        },
      }),
    );

    await user.click(await screen.findByTestId("hitl-revise"));
    expect(screen.getByTestId("hitl-revise-submit")).toBeDisabled();
    // 只有空白的反馈不能提交
    await user.type(screen.getByTestId("hitl-feedback"), "   ");
    expect(screen.getByTestId("hitl-revise-submit")).toBeDisabled();

    await user.clear(screen.getByTestId("hitl-feedback"));
    await user.type(screen.getByTestId("hitl-feedback"), "希望方法章节提前，实验章节增加消融实验。");
    await user.click(screen.getByTestId("hitl-revise-submit"));
    expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", {
      action: "revise",
      payload: { feedback: "希望方法章节提前，实验章节增加消融实验。" },
    });
  });

  it("cancel：确认后走 decision 通道（decision=cancel），不是前端本地改状态", async () => {
    const user = userEvent.setup();
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(
      hitlRunFixture({ status: "cancelled", awaiting: null, finishedAt: "2026-09-09T00:12:00.000Z" }),
    );
    renderHitl(hitlRunFixture());

    await user.click(await screen.findByTestId("hitl-cancel"));
    const confirm = screen.getByTestId("hitl-cancel-confirm");
    expect(confirm).toHaveTextContent("确定取消整个任务吗");
    await user.click(within(confirm).getByRole("button", { name: "取消任务" }));

    expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", { action: "cancel" });
    // cancel mutation 不走 cancelWorkflowRun API
    expect(vi.mocked(runsApi.cancelWorkflowRun)).not.toHaveBeenCalled();
  });

  it("过期请求（409 WORKFLOW_INVALID_STATE）：展示错误 + 失效 run 列表取权威状态", async () => {
    const user = userEvent.setup();
    vi.mocked(runsApi.resumeWorkflowRun).mockRejectedValue(
      new ApiError(
        409,
        "WORKFLOW_INVALID_STATE",
        "无法对状态为 running 的 WorkflowRun 执行 resume（runId: w-hitl00001）",
      ),
    );

    // 直接渲染 WorkflowPanel（覆盖失效 projectRuns 的真实路径）
    vi.mocked(runsApi.listProjectRuns).mockResolvedValue([hitlRunFixture()]);
    renderWithProviders(<WorkflowPanel projectId="p-hitl0001" onOpenTab={noop} connection="open" />);
    const callsBefore = vi.mocked(runsApi.listProjectRuns).mock.calls.length;
    await user.click(await screen.findByTestId("hitl-approve"));

    const error = await screen.findByTestId("hitl-error");
    expect(error).toHaveTextContent("无法对状态为 running");
    // 收到 409 → invalidateQueries → listProjectRuns 重新拉取权威状态
    await waitFor(() =>
      expect(vi.mocked(runsApi.listProjectRuns).mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });
});

describe("HitlPanel：恢复语义（数据来自 run.awaiting，不依赖内存事件）", () => {
  it("重新挂载（等价刷新）即渲染完整待办：面板不依赖 SSE 事件存活", async () => {
    const { unmount } = renderHitl(hitlRunFixture());
    expect(await screen.findByTestId("hitl-panel")).toBeInTheDocument();
    unmount();

    renderHitl(hitlRunFixture());
    expect(await screen.findByTestId("hitl-panel")).toHaveTextContent("调研与可行性评估已完成");
    expect(screen.getByTestId("hitl-approve")).toBeEnabled();
  });
});

// ---- M9.9：证据供给 payload（需求缺口 + 三动作）----

vi.mock("../src/api/researchPlan.js", () => ({
  getResearchPlan: vi.fn(async () => null),
  updateResearchPlan: vi.fn(),
  approveResearchPlan: vi.fn(),
  executeResearchPlan: vi.fn(),
  listResearchPlans: vi.fn(async () => ({ plans: [], activePlanId: null })),
  listExecutionHistory: vi.fn(async () => []),
  saveExecutionResultsAsCandidates: vi.fn(),
  deriveResearchPlan: vi.fn(),
  activateResearchPlan: vi.fn(),
  getResearchCoverage: vi.fn(async () => null),
  analyzeResearchCoverage: vi.fn(),
  listResearchGaps: vi.fn(async () => ({ planId: null, gaps: [] })),
  acceptResearchGap: vi.fn(),
  rejectResearchGap: vi.fn(),
  deriveResearchGap: vi.fn(),
  supplyRequirementQuery: vi.fn(),
}));

const planApi = vi.mocked(await import("../src/api/researchPlan.js"));

function evidenceSupplyRunFixture(): WorkflowRunView {
  return hitlRunFixture({
    currentStage: "hitl.evidence_supply",
    awaiting: {
      stageId: "hitl.evidence_supply",
      prompt: "研究发现了一批待审候选文献，而当前已核验证据只覆盖少数来源。",
      options: ["continue", "cancel"],
      payload: {
        pendingCandidates: 5,
        verifiedEvidenceRecords: 3,
        verifiedEvidenceSources: 2,
        pendingSample: [{ title: "Sample Paper", origin: "academic_search" }],
        requirements: [
          {
            requirementId: "er-1",
            topic: "MemGPT memory management",
            claimType: "mechanism",
            evidenceType: "original_paper",
            coverageStatus: "covered",
            evidenceCount: 2,
            promotedCount: 1,
            priority: "high",
          },
          {
            requirementId: "er-2",
            topic: "agent benchmark evaluation",
            claimType: "benchmark",
            evidenceType: "benchmark_paper",
            coverageStatus: "missing",
            evidenceCount: 0,
            priority: "medium",
            missingReason: "计划中没有任何与该需求主题相关的检索（需求未驱动检索词生成）",
          },
        ],
        requirementSummary: { analyzed: 2, covered: 1, partial: 0, missing: 1, waived: 0 },
        requirementCoverageAnalyzedAt: "2026-09-24T08:00:00.000Z",
        action: "在「文献发现」页 Promote 候选 → 文献库获取全文 → 重跑研究",
      },
    },
  });
}

describe("HitlPanel：证据供给 payload（M9.9 需求缺口 + Search/Upload/Skip）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    planApi.listResearchPlans.mockResolvedValue({ plans: [], activePlanId: null });
  });

  it("渲染：缺口清单 + 覆盖徽章 + 缺口原因 + 快照时点声明；covered 行无动作", async () => {
    renderHitl(evidenceSupplyRunFixture());
    const payload = await screen.findByTestId("hitl-payload-evidence-supply");
    expect(screen.getByTestId("evidence-supply-stats")).toHaveTextContent("待审候选 5 篇");
    expect(screen.getByTestId("evidence-supply-stats")).toHaveTextContent("已核验证据 3 条");
    const covered = screen.getByTestId("evidence-requirement-er-1");
    expect(covered).toHaveTextContent("MemGPT memory management");
    expect(covered).toHaveTextContent("已覆盖");
    expect(within(covered).queryByRole("button")).toBeNull();
    const missing = screen.getByTestId("evidence-requirement-er-2");
    expect(missing).toHaveTextContent("agent benchmark evaluation");
    expect(missing).toHaveTextContent("缺失");
    expect(missing).toHaveTextContent("需求未驱动检索词生成");
    expect(within(missing).getByTestId("supply-search-er-2")).toBeInTheDocument();
    expect(within(missing).getByTestId("supply-upload-er-2")).toBeInTheDocument();
    expect(within(missing).getByTestId("supply-skip-er-2")).toBeInTheDocument();
    // 快照时点如实标注（补给后需重跑才更新）
    expect(payload).toHaveTextContent("分析快照");
  });

  it("Case A 补充检索：POST supply-query → 成功后跳「文献发现」", async () => {
    planApi.supplyRequirementQuery.mockResolvedValue({
      plan: {} as never,
      query: { queryId: "q-3", query: "agent benchmark evaluation benchmark" } as never,
    });
    const onOpenTab = vi.fn();
    renderWithProviders(<HitlPanel run={evidenceSupplyRunFixture()} onOpenTab={onOpenTab} />);
    await screen.findByTestId("evidence-requirement-er-2");
    await userEvent.click(screen.getByTestId("supply-search-er-2"));
    await waitFor(() =>
      expect(planApi.supplyRequirementQuery).toHaveBeenCalledWith("p-hitl0001", "er-2"),
    );
    await waitFor(() => expect(onOpenTab).toHaveBeenCalledWith("discovery"));
  });

  it("Case B 上传论文：跳「文献库」（既有 FullText pipeline 入口，无新端点）", async () => {
    const onOpenTab = vi.fn();
    renderWithProviders(<HitlPanel run={evidenceSupplyRunFixture()} onOpenTab={onOpenTab} />);
    await screen.findByTestId("evidence-requirement-er-2");
    await userEvent.click(screen.getByTestId("supply-upload-er-2"));
    expect(onOpenTab).toHaveBeenCalledWith("sources");
    expect(planApi.supplyRequirementQuery).not.toHaveBeenCalled();
    expect(planApi.updateResearchPlan).not.toHaveBeenCalled();
  });

  it("Case C 跳过该需求：PUT 计划把 er-2 置 waived（用户显式动作，note 留痕）", async () => {
    planApi.listResearchPlans.mockResolvedValue({
      activePlanId: "rp-1",
      plans: [
        {
          planId: "rp-1",
          status: "draft",
          questions: [],
          queries: [],
          requirements: [
            {
              requirementId: "er-1",
              topic: "MemGPT memory management",
              claimType: "mechanism",
              expectedEvidenceType: "original_paper",
              priority: "high",
              status: "open",
            },
            {
              requirementId: "er-2",
              topic: "agent benchmark evaluation",
              claimType: "benchmark",
              expectedEvidenceType: "benchmark_paper",
              priority: "medium",
              status: "open",
            },
          ],
          createdAt: "2026-09-24T08:00:00.000Z",
          updatedAt: "2026-09-24T08:00:00.000Z",
        } as never,
      ],
    });
    planApi.updateResearchPlan.mockResolvedValue({} as never);
    renderHitl(evidenceSupplyRunFixture());
    await screen.findByTestId("evidence-requirement-er-2");
    await userEvent.click(screen.getByTestId("supply-skip-er-2"));
    await waitFor(() => expect(planApi.updateResearchPlan).toHaveBeenCalledTimes(1));
    const input = planApi.updateResearchPlan.mock.calls[0]![1];
    const waived = input.requirements!.find((entry) => entry.requirementId === "er-2")!;
    expect(waived.status).toBe("waived");
    expect(waived.note).toContain("跳过");
    // 其它需求不受影响（整体替换语义下原样收编）
    const kept = input.requirements!.find((entry) => entry.requirementId === "er-1")!;
    expect(kept.status).toBe("open");
  });
});

describe("HitlPanel：hitl.author_decision 研究材料缺口（materialGaps → resume payload.gapId）", () => {
  function authorDecisionRunFixture(materialGaps: unknown[]): WorkflowRunView {
    return hitlRunFixture({
      workflowKind: "thesis_from_papers",
      currentStage: "hitl.author_decision",
      awaiting: {
        stageId: "hitl.author_decision",
        prompt: "部分章节缺少可写的研究材料，请作者决定处理方式",
        options: [
          "write_as_limitation",
          "defer_chapter",
          "attach_experiment_package",
          "supply_research_record",
          "supply_manuscript",
          "confirm_missing",
          "reject_gap",
          "pause",
          "approve",
          "cancel",
        ],
        payload: { missingChapters: [], materialGaps },
      },
    });
  }

  const plannedGap = {
    gapId: "g-abc123def0",
    gapType: "planned_chapter_material",
    origin: "deterministic",
    status: "confirmed_missing",
    chapterId: "ch-4",
    chapterTitleZh: "第四章 实验与分析",
    title: "第四章缺少对比实验数据",
    whyInsufficient: "该章声明的贡献没有可写的已确认实验事实",
    requiredMaterials: [{ kind: "experiment_data", description: "在公开基准上的对比实验结果" }],
    canWriteWithoutMaterial: true,
    requiresExperiment: true,
  };

  const scopeGap = {
    gapId: "g-scope00001",
    gapType: "proposed_scope_gap",
    origin: "storyline_scope_concern",
    status: "proposed",
    title: "缺少消融实验以支撑模块有效性",
    whyInsufficient: "Planner 认为统一叙事需要消融证据",
    requiredMaterials: [{ kind: "author_confirmation", description: "作者确认是否纳入研究范围" }],
    canWriteWithoutMaterial: false,
    requiresExperiment: true,
    stale: { since: "2026-10-01T00:00:00.000Z", reason: "research inputs changed" },
  };

  beforeEach(() => {
    vi.mocked(runsApi.resumeWorkflowRun).mockReset();
  });

  it("planned_chapter_material：标题 / 章节 / 材料标签 / 5 个决定按钮；点击「作为研究限制说明」提交 payload.gapId", async () => {
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(
      hitlRunFixture({ status: "running", awaiting: null, currentStage: "write.sections" }),
    );
    renderHitl(authorDecisionRunFixture([plannedGap]));
    const block = await screen.findByTestId("thesis-material-gaps");
    expect(block).toHaveTextContent("研究材料缺口（1）");
    expect(block).toHaveTextContent("缺口只有作者决定后才会影响写作；系统不会为缺失材料生成任何实验数值。");
    const item = within(block).getByTestId("thesis-material-gap-g-abc123def0");
    expect(item).toHaveTextContent("第四章缺少对比实验数据");
    expect(item).toHaveTextContent("已规划章节缺材料");
    expect(item).toHaveTextContent("系统检测");
    expect(item).toHaveTextContent("已确认缺失");
    expect(item).toHaveTextContent("对应章节：第四章 实验与分析");
    expect(item).toHaveTextContent("可先以理论/限制口径撰写");
    expect(item).toHaveTextContent("原因：该章声明的贡献没有可写的已确认实验事实");
    expect(item).toHaveTextContent("实验数据");
    expect(item).not.toHaveTextContent("上游材料已变化");
    const buttons = within(item).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "作为研究限制说明",
      "暂缓该章",
      "补充实验数据",
      "补充研究记录",
      "补充研究手稿",
    ]);

    await userEvent.click(within(item).getByRole("button", { name: "作为研究限制说明" }));
    await waitFor(() =>
      expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", {
        action: "write_as_limitation",
        payload: { gapId: "g-abc123def0" },
      }),
    );
  });

  it("proposed_scope_gap：只给「确认为缺口 / 排除该建议」，stale 标记可见；点击排除提交 reject_gap", async () => {
    vi.mocked(runsApi.resumeWorkflowRun).mockResolvedValue(
      hitlRunFixture({ status: "running", awaiting: null, currentStage: "write.sections" }),
    );
    renderHitl(authorDecisionRunFixture([scopeGap]));
    const item = await screen.findByTestId("thesis-material-gap-g-scope00001");
    expect(item).toHaveTextContent("研究范围建议");
    expect(item).toHaveTextContent("Planner 建议");
    expect(item).toHaveTextContent("建议中");
    expect(item).toHaveTextContent("上游材料已变化，需重新评估");
    expect(item).toHaveTextContent("对应章节：—");
    expect(item).toHaveTextContent("须等待真实材料");
    expect(item).toHaveTextContent("作者确认");
    const buttons = within(item).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["确认为缺口", "排除该建议"]);

    await userEvent.click(within(item).getByRole("button", { name: "排除该建议" }));
    await waitFor(() =>
      expect(vi.mocked(runsApi.resumeWorkflowRun)).toHaveBeenCalledWith("w-hitl00001", {
        action: "reject_gap",
        payload: { gapId: "g-scope00001" },
      }),
    );
  });

  it("materialGaps 缺失或为空时不渲染缺口区块（旧 payload 兼容）", async () => {
    renderHitl(authorDecisionRunFixture([]));
    await screen.findByTestId("thesis-author-decision-payload");
    expect(screen.queryByTestId("thesis-material-gaps")).toBeNull();
  });
});
