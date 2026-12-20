import { apiClient } from "./client.js";
import type {
  CitationSemanticMode,
  HitlDecisionInput,
  StylePolicy,
  WorkflowKind,
  WorkflowRunStatus,
  WorkflowRunView,
  WorkflowStageRecordView,
} from "../types/api.js";

/**
 * WorkflowRun API。
 *
 *   GET  /api/runs?projectId=xxx → { runs: WorkflowState[] }
 *   POST /api/projects/:id/workflows { kind, citationSemanticMode? } → 202 { runId }
 *   POST /api/runs/:runId/resume { decision, payload? } → { run }（HITL 决策）
 *   POST /api/runs/:runId/cancel → { run }（cancelled 后重复取消幂等 200）
 *
 * Backend 返回完整 WorkflowState（checkpoint 全量）；这里逐字段校验后映射为
 * WorkflowRunView 子集，前端不依赖 stageResults / inputs 等内部字段。
 */

const KNOWN_KINDS: ReadonlySet<string> = new Set<WorkflowKind>([
  "idea_to_paper",
  "existing_paper_improvement",
  "existing_paper_review",
  "topic_survey",
  "thesis_from_papers",
]);

const KNOWN_SEMANTIC_MODES: ReadonlySet<string> = new Set<CitationSemanticMode>([
  "off",
  "contradiction_only",
  "full",
]);

const KNOWN_STATUSES: ReadonlySet<string> = new Set<WorkflowRunStatus>([
  "pending",
  "running",
  "awaiting_input",
  "completed",
  "failed",
  "cancelled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readError(value: unknown): WorkflowRunView["error"] {
  if (!isRecord(value) || typeof value["message"] !== "string") {
    return null;
  }
  return {
    code: typeof value["code"] === "string" ? value["code"] : "UNKNOWN",
    message: value["message"],
    ...(typeof value["stageId"] === "string" ? { stageId: value["stageId"] } : {}),
  };
}

function readAwaiting(value: unknown): WorkflowRunView["awaiting"] {
  if (!isRecord(value) || typeof value["stageId"] !== "string") {
    return null;
  }
  return {
    stageId: value["stageId"],
    prompt: typeof value["prompt"] === "string" ? value["prompt"] : "",
    options: Array.isArray(value["options"]) ? value["options"].filter((o): o is string => typeof o === "string") : [],
    // 业务上下文（可行性结论 / 大纲 / 改进计划 / Gate 摘要）：结构由各 HITL 节点
    // 定义，前端按 stageId 防御性读取；损坏时不展示而不是报错
    ...(isRecord(value["payload"]) ? { payload: value["payload"] } : {}),
  };
}

function readCompletion(value: unknown): WorkflowRunView["completion"] {
  if (!isRecord(value)) {
    return null;
  }
  const label = value["label"];
  if (label !== "final" && label !== "draft" && label !== "review" && label !== "survey") {
    return null;
  }
  // M11.3：产品终态语义（PASS / QUALITY_NOT_REACHED / NO_PROGRESS /
  // AUTHOR_DECISION_REQUIRED / SYSTEM_FAILED）——完成不是非黑即白，质量
  // 未达标的 Draft 是正常终态（不是系统崩溃）
  const summary = isRecord(value["summary"]) ? (value["summary"] as Record<string, unknown>) : null;
  const qualityStatus = typeof summary?.["qualityStatus"] === "string" ? (summary["qualityStatus"] as string) : undefined;
  const qualityStatusMessage =
    typeof summary?.["qualityStatusMessage"] === "string" ? (summary["qualityStatusMessage"] as string) : undefined;
  // M11.4：existing-paper 分层判定（旧 run 无该字段 → 单层语义）
  const revisionTaskVerdict =
    summary?.["revisionTaskVerdict"] === "PASS" ||
    summary?.["revisionTaskVerdict"] === "FAIL" ||
    summary?.["revisionTaskVerdict"] === "AUTHOR_DECISION_REQUIRED"
      ? (summary["revisionTaskVerdict"] as "PASS" | "FAIL" | "AUTHOR_DECISION_REQUIRED")
      : undefined;
  const revisionTaskSuccess = summary?.["revisionTaskSuccess"] === true ? true : undefined;
  const publicationReadiness =
    summary?.["publicationReadiness"] === "READY" ||
    summary?.["publicationReadiness"] === "NOT_READY" ||
    summary?.["publicationReadiness"] === "AUTHOR_DECISION_REQUIRED"
      ? (summary["publicationReadiness"] as "READY" | "NOT_READY" | "AUTHOR_DECISION_REQUIRED")
      : summary?.["publicationReadiness"] === null
        ? null
        : undefined;
  return {
    label,
    ...(qualityStatus !== undefined ? { qualityStatus } : {}),
    ...(qualityStatusMessage !== undefined ? { qualityStatusMessage } : {}),
    ...(revisionTaskVerdict !== undefined ? { revisionTaskVerdict } : {}),
    ...(revisionTaskSuccess !== undefined ? { revisionTaskSuccess } : {}),
    ...(publicationReadiness !== undefined ? { publicationReadiness } : {}),
  };
}

function readProgress(value: unknown): WorkflowRunView["progress"] {
  if (!isRecord(value) || typeof value["stageId"] !== "string" || !isRecord(value["data"])) {
    return null;
  }
  return {
    stageId: value["stageId"],
    data: value["data"],
    updatedAt: typeof value["updatedAt"] === "string" ? value["updatedAt"] : "",
  };
}

/** 语义核验模式（run.request 快照；旧 run 无该字段 → full，与后端兼容语义一致） */
function readSemanticMode(raw: Record<string, unknown>): CitationSemanticMode | undefined {
  const request = raw["request"];
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    return "full";
  }
  const mode = (request as Record<string, unknown>)["citationSemanticMode"];
  if (mode === undefined) {
    return "full"; // 旧版本创建的 run 实际始终执行完整语义核验
  }
  return typeof mode === "string" && KNOWN_SEMANTIC_MODES.has(mode as CitationSemanticMode)
    ? (mode as CitationSemanticMode)
    : undefined;
}

/** 语言润色策略（run.request 快照；旧 run / 缺省 → suggest_only，与后端一致） */
function readStylePolicy(raw: Record<string, unknown>): StylePolicy {
  const request = raw["request"];
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    return "suggest_only";
  }
  const value = (request as Record<string, unknown>)["stylePolicy"];
  return value === "apply_once" ? "apply_once" : "suggest_only";
}

/** stageHistory 条目：只保留时间线 / 详细信息需要的字段（summary 提炼数字白名单） */
function readStageRecord(value: unknown): WorkflowStageRecordView | null {
  if (!isRecord(value) || typeof value["stageId"] !== "string" || typeof value["status"] !== "string") {
    return null;
  }
  const error = isRecord(value["error"])
    ? {
        code: typeof value["error"]["code"] === "string" ? value["error"]["code"] : "",
        message: typeof value["error"]["message"] === "string" ? value["error"]["message"] : "",
      }
    : null;
  const summary = isRecord(value["summary"]) ? value["summary"] : undefined;
  const summaryNumbers: Record<string, number> = {};
  if (summary !== undefined) {
    for (const [key, entry] of Object.entries(summary)) {
      if (typeof entry === "number") {
        summaryNumbers[key] = entry;
      }
    }
  }
  const telemetry = isRecord(summary?.["concurrencyTelemetry"])
    ? (summary!["concurrencyTelemetry"] as Record<string, unknown>)
    : undefined;
  const concurrency =
    telemetry !== undefined &&
    typeof telemetry["reviewConcurrency"] === "number" &&
    typeof telemetry["maxObservedConcurrency"] === "number"
      ? { configured: telemetry["reviewConcurrency"], maxObserved: telemetry["maxObservedConcurrency"] }
      : undefined;
  return {
    stageId: value["stageId"],
    attempt: typeof value["attempt"] === "number" ? value["attempt"] : 1,
    status: value["status"] === "failed" ? "failed" : "completed",
    startedAt: typeof value["startedAt"] === "string" ? value["startedAt"] : "",
    finishedAt: typeof value["finishedAt"] === "string" ? value["finishedAt"] : "",
    ...(error !== null ? { error } : {}),
    ...(Object.keys(summaryNumbers).length > 0 ? { summaryNumbers } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };
}

function toRunView(raw: Record<string, unknown>): WorkflowRunView {
  const kind = raw["workflowKind"];
  const status = raw["status"];
  const citationSemanticMode = readSemanticMode(raw);
  const stageHistory = Array.isArray(raw["stageHistory"])
    ? raw["stageHistory"].map(readStageRecord).filter((record): record is WorkflowStageRecordView => record !== null)
    : [];
  return {
    runId: String(raw["runId"] ?? ""),
    projectId: String(raw["projectId"] ?? ""),
    workflowKind: typeof kind === "string" && KNOWN_KINDS.has(kind) ? (kind as WorkflowKind) : "idea_to_paper",
    status: typeof status === "string" && KNOWN_STATUSES.has(status) ? (status as WorkflowRunStatus) : "pending",
    ...(typeof raw["currentStage"] === "string" ? { currentStage: raw["currentStage"] } : {}),
    createdAt: String(raw["createdAt"] ?? ""),
    updatedAt: String(raw["updatedAt"] ?? ""),
    ...(typeof raw["startedAt"] === "string" ? { startedAt: raw["startedAt"] } : {}),
    ...(typeof raw["finishedAt"] === "string" ? { finishedAt: raw["finishedAt"] } : {}),
    awaiting: readAwaiting(raw["awaiting"]),
    error: readError(raw["error"]),
    completion: readCompletion(raw["completion"]),
    progress: readProgress(raw["progress"]),
    ...(Array.isArray(raw["completedStages"])
      ? {
          completedStages: raw["completedStages"].filter(
            (id): id is string => typeof id === "string",
          ),
        }
      : {}),
    ...(stageHistory.length > 0 ? { stageHistory } : {}),
    ...(citationSemanticMode !== undefined ? { citationSemanticMode } : {}),
    ...(kind === "existing_paper_review" ? {} : { stylePolicy: readStylePolicy(raw) }),
  };
}

export async function listProjectRuns(
  projectId: string,
  signal?: AbortSignal,
): Promise<WorkflowRunView[]> {
  const body = await apiClient.get<{ runs: Record<string, unknown>[] }>(
    `/api/runs?projectId=${encodeURIComponent(projectId)}`,
    signal,
  );
  return (body.runs ?? []).map(toRunView);
}

/**
 * 启动 WorkflowRun（existing_paper_review = PDF 快速 Review；citationSemanticMode 缺省 off；
 * stylePolicy 只对 idea / improvement 有意义——Quick Review 携带该字段会被后端 400 拒绝，
 * 因此这里对 review kind 一律不发送）
 */
export async function createWorkflowRun(
  projectId: string,
  /**
   * M11.2.1：kind 可省略——后端回落到 project.workflowKind（创建时由
   * documentType 派生，后端是映射的最终事实源）。显式传入仍优先（手动启动
   * / 既有流程不受影响）。
   */
  kind: WorkflowKind | undefined,
  options: {
    reviewProfile?:string;
    reviewEvidence?: string;
    citationSemanticMode?: CitationSemanticMode;
    stylePolicy?: StylePolicy;
    /** M11.1.4 topic_survey 的可选范围参数（随 run request 持久化） */
    survey?: { yearFrom?: number; yearTo?: number; targetLength?: string; targetJournal?: string };
  } = {},
): Promise<{ runId: string; status: string; workflowKind: WorkflowKind }> {
  return apiClient.post(`/api/projects/${encodeURIComponent(projectId)}/workflows`, {
    ...(kind !== undefined ? { kind } : {}),
    ...(options.reviewProfile ? {reviewProfile:options.reviewProfile} : {}),
    ...(options.reviewEvidence ? {reviewEvidence:options.reviewEvidence} : {}),
    ...(options.citationSemanticMode !== undefined ? { citationSemanticMode: options.citationSemanticMode } : {}),
    ...(options.stylePolicy !== undefined && kind !== "existing_paper_review" ? { stylePolicy: options.stylePolicy } : {}),
    ...(options.survey !== undefined ? { ...options.survey } : {}),
  });
}

/**
 * 取消 WorkflowRun。后端语义：立即 abort 在途模型调用、停止派发未开始的
 * 章节 / stage，循环检查点终结后落盘 cancelled。已是 cancelled 的重复取消
 * 幂等返回当前状态（200）；completed / failed → 409。
 */
export async function cancelWorkflowRun(runId: string): Promise<WorkflowRunView> {
  const body = await apiClient.post<{ run: Record<string, unknown> }>(
    `/api/runs/${encodeURIComponent(runId)}/cancel`,
    {},
  );
  return toRunView(body.run ?? {});
}

/**
 * 提交 HITL 决策（awaiting_input → running / cancelled）。
 * action 必须在当前 awaiting.options 内（后端按 WorkflowDefinition 校验）；
 * 缺 payload（如 revise 无 feedback）→ 409 WORKFLOW_INVALID_STATE。
 * 重复提交 / 过期请求：状态已不在 awaiting_input → 409。
 */
export async function resumeWorkflowRun(
  runId: string,
  input: HitlDecisionInput,
): Promise<WorkflowRunView> {
  const body = await apiClient.post<{ run: Record<string, unknown> }>(
    `/api/runs/${encodeURIComponent(runId)}/resume`,
    { decision: input.action, ...("payload" in input ? { payload: input.payload } : {}) },
  );
  return toRunView(body.run ?? {});
}

