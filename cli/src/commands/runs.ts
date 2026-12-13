/**
 * paperteam runs status / wait / list —— run 观察命令。
 *
 * 语义（docs/cli/contract.md §3.2）：查询成功本身退出 0；run 的失败 / HITL
 * 状态用独立字段表达，不当作 CLI 故障。
 */

import { ApiError, type BackendClient } from "../client.js";
import { CliError, EXIT_FAILURE } from "../errors.js";
import { buildOk, type JsonEnvelope, type Reporter } from "../output.js";
import { DEFAULT_WAIT_TIMEOUT_S, waitInterruptedError, waitForTerminalStatus, type RunView } from "../wait.js";

function runNotFound(runId: string): CliError {
  return new CliError({
    code: "RUN_NOT_FOUND",
    message: `run 不存在：${runId}`,
    exitCode: EXIT_FAILURE,
  });
}

export async function runStatusCommand(
  client: BackendClient,
  runId: string,
  reporter: Reporter,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let run: RunView;
  try {
    ({ run } = await client.getJson<{ run: RunView }>(`/api/runs/${runId}`));
  } catch (error) {
    if (error instanceof ApiError && (error.httpStatus === 404 || error.code === "WORKFLOW_NOT_FOUND")) {
      throw runNotFound(runId);
    }
    throw error;
  }
  reporter.info(`run ${run.runId}：${run.status}${run.currentStage !== undefined ? ` · ${run.currentStage}` : ""}`);
  return { exitCode: 0, envelope: buildOk("runs status", { run: projectRun(run) }) };
}

export async function runWaitCommand(
  client: BackendClient,
  runId: string,
  options: { timeoutS?: number; reporter: Reporter; signal?: AbortSignal },
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const outcome = await waitForTerminalStatus(client, runId, {
    timeoutMs: (options.timeoutS ?? DEFAULT_WAIT_TIMEOUT_S) * 1_000,
    progress: (text) => options.reporter.diag(text),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (outcome.kind !== "terminal") {
    throw waitInterruptedError(outcome.run, outcome.kind === "timeout" ? "timeout" : "interrupted");
  }
  const run = outcome.run;
  options.reporter.info(`run ${run.runId} 终态：${run.status}`);
  // 查询成功 = 退出 0；failed / awaiting_input 用字段表达（脚本按 runStatus 分支）
  return {
    exitCode: 0,
    envelope: buildOk("runs wait", {
      run: projectRun(run),
      ...(run.status === "failed" ? { runError: run.error ?? null } : {}),
      ...(run.status === "awaiting_input" ? { awaiting: run.awaiting ?? null } : {}),
    }),
  };
}

export async function runListCommand(
  client: BackendClient,
  projectId: string,
  reporter: Reporter,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let runs: RunView[];
  try {
    ({ runs } = await client.getJson<{ runs: RunView[] }>(`/api/runs?projectId=${encodeURIComponent(projectId)}`));
  } catch (error) {
    if (error instanceof ApiError && (error.httpStatus === 404 || error.httpStatus === 400 || error.code === "PROJECT_NOT_FOUND")) {
      throw new CliError({
        code: "PROJECT_NOT_FOUND",
        message: `项目不存在：${projectId}`,
        exitCode: EXIT_FAILURE,
      });
    }
    throw error;
  }
  reporter.info(`项目 ${projectId} 共 ${runs.length} 个 run`);
  for (const run of runs) {
    reporter.info(`  ${run.runId}  ${run.workflowKind}  ${run.status}${run.currentStage !== undefined ? ` · ${run.currentStage}` : ""}`);
  }
  return { exitCode: 0, envelope: buildOk("runs list", { projectId, runs: runs.map(projectRun) }) };
}

/** WorkflowState → CLI 投影（只留稳定字段；错误 / 待办原样保留） */
export function projectRun(run: RunView): Record<string, unknown> {
  return {
    runId: run.runId,
    projectId: run.projectId,
    workflowKind: run.workflowKind,
    status: run.status,
    ...(run.currentStage !== undefined ? { currentStage: run.currentStage } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.error !== undefined && run.error !== null ? { error: run.error } : {}),
    ...(run.awaiting !== undefined && run.awaiting !== null ? { awaiting: run.awaiting } : {}),
    ...(run.completion !== undefined && run.completion !== null ? { completion: run.completion } : {}),
  };
}
