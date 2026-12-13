/**
 * Run 等待循环：有界轮询 GET /api/runs/:runId（间隔 2s，stderr 单行进度）。
 *
 * 纪律（docs/cli/contract.md §4）：等待中断（Ctrl+C / 超时）只终止本地观察，
 * 不取消 run；输出已知 runId 与恢复方法（退出 5）。
 */

import type { BackendClient } from "./client.js";
import { CliError } from "./errors.js";

export const POLL_INTERVAL_MS = 2_000;
export const DEFAULT_WAIT_TIMEOUT_S = 3_600;

/** WorkflowState 的 CLI 侧投影（docs/API_CONTRACT.md §2 WorkflowRunView 对齐） */
export interface RunView {
  readonly runId: string;
  readonly projectId: string;
  readonly workflowKind: string;
  readonly status: "pending" | "running" | "awaiting_input" | "completed" | "failed" | "cancelled";
  readonly currentStage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly error?: { code: string; message: string; stageId?: string } | null;
  readonly awaiting?: { stageId: string; prompt: string; options: readonly string[] } | null;
  readonly completion?: { label: string } | null;
}

export type WaitOutcome =
  | { kind: "terminal"; run: RunView }
  | { kind: "timeout"; run: RunView }
  | { kind: "interrupted"; run: RunView };

export interface WaitOptions {
  readonly timeoutMs: number;
  readonly pollIntervalMs?: number;
  /** 进度行（stderr）；每 15s 或状态变化时一条 */
  readonly progress?: (text: string) => void;
  /** 测试注入时钟 */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** SIGINT 已由调度层安装的标记回调（默认自行安装一次性 handler） */
  readonly signal?: AbortSignal;
}

export async function waitForTerminalStatus(
  client: BackendClient,
  runId: string,
  options: WaitOptions,
): Promise<WaitOutcome> {
  const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const deadline = now() + options.timeoutMs;
  let interrupted = false;
  const onSignal = options.signal?.addEventListener("abort", () => {
    interrupted = true;
  });
  let lastStatus = "";
  let lastProgressAt = 0;
  try {
    for (;;) {
      const { run } = await client.getJson<{ run: RunView }>(`/api/runs/${runId}`);
      if (isTerminal(run.status)) {
        return { kind: "terminal", run };
      }
      if (interrupted || options.signal?.aborted === true) {
        return { kind: "interrupted", run };
      }
      const statusKey = `${run.status}:${run.currentStage ?? ""}`;
      const current = now();
      if (statusKey !== lastStatus || current - lastProgressAt >= 15_000) {
        options.progress?.(`等待 run ${runId}：${run.status}${run.currentStage !== undefined ? ` · ${run.currentStage}` : ""}`);
        lastStatus = statusKey;
        lastProgressAt = current;
      }
      if (current + interval >= deadline) {
        return { kind: "timeout", run };
      }
      // 睡眠可被中断信号打断：SIGINT 后毫秒级感知（不等下一个轮询周期），
      // 让调度层来得及输出退出码 5 的 JSON 与恢复提示
      await raceSleep(interval, options.signal);
    }
  } finally {
    if (onSignal !== undefined && options.signal !== undefined) {
      options.signal.removeEventListener("abort", onSignal);
    }
  }
}

/** sleep 的可中断版本：signal 中止时立即返回 */
function raceSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isTerminal(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "awaiting_input";
}

export function waitInterruptedError(run: RunView, cause: "timeout" | "interrupted"): CliError {
  return new CliError({
    code: cause === "timeout" ? "WAIT_TIMEOUT" : "WAIT_INTERRUPTED",
    message:
      cause === "timeout"
        ? `等待超时：run ${run.runId} 仍在 ${run.status}（本地等待已停止，run 未被取消）`
        : `等待被中断：run ${run.runId} 仍在 ${run.status}（run 未被取消）`,
    exitCode: 5,
    hint: `恢复观察：paperteam runs wait ${run.runId} --json`,
    detail: { runId: run.runId, runStatus: run.status },
  });
}
