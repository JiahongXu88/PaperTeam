/**
 * paperteam review —— PDF 只读审稿（M18.1 P0）。
 *
 * 链路（全部既有 API，见 docs/cli/contract.md §6.1）：
 *   本地校验 → import-paper（goal=review_only，新项目）或 --project 复用
 *   → POST workflows（existing_paper_review）→ 可选 --wait 轮询
 *   → run-scoped 报告端点 → 原生 Markdown + 结构化 JSON 落盘
 */

import { createHash,randomUUID } from "node:crypto";
import { readFile,writeFile,rename } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type BackendClient } from "../client.js";
import { CliError, EXIT_FAILURE, EXIT_HITL, EXIT_REPORT_UNAVAILABLE, EXIT_USAGE } from "../errors.js";
import { buildOk, type JsonEnvelope, type Reporter } from "../output.js";
import { loadPdfInput } from "../pdfio.js";
import { ensureDirectory, writeReportPair } from "../writeout.js";
import { DEFAULT_WAIT_TIMEOUT_S, waitInterruptedError, waitForTerminalStatus } from "../wait.js";

export interface ReviewOptions {
  readonly pdfPath: string;
  readonly outDir: string;
  readonly wait: boolean;
  readonly projectId?: string;
  readonly replacePaper: boolean;
  readonly citationSemanticMode?: string;
  readonly globalReviewMode?: string;
  readonly again?: boolean;
  readonly submission?: boolean;
  readonly reviewEvidence?: string;
  readonly priorityView: boolean;
  readonly timeoutS?: number;
  readonly cwd?: string;
  readonly reporter: Reporter;
  readonly signal?: AbortSignal;
}

interface ImportPaperResponse {
  readonly project: { id: string; title: string };
  readonly titleSource?: string;
  readonly document?: { sha256?: string };
}

interface PaperUploadResponse {
  readonly document?: { sha256?: string } | null;
  readonly unchanged?: boolean;
  readonly note?: string;
}

interface WorkflowsResponse {
  readonly runId: string;
  readonly status: string;
  readonly workflowKind: string;
}

interface RunReportResponse {
  readonly report: Record<string, unknown> | null;
  readonly round?: number;
  readonly runId: string;
  readonly projectId: string;
  readonly workflowKind: string;
  readonly runStatus: string;
}

export async function runReviewCommand(client: BackendClient, options: ReviewOptions): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const cwd = options.cwd ?? process.cwd();
  const pdf = await loadPdfInput(options.pdfPath, cwd);
  options.reporter.diag(`输入：${pdf.absolutePath}（${pdf.bytes.length} bytes，sha256 ${pdf.sha256.slice(0, 12)}…）`);

  if (options.submission && (options.globalReviewMode || options.citationSemanticMode || options.priorityView)) throw new CliError({code:"USAGE",message:"--submission 与单项模式互斥",exitCode:EXIT_USAGE});
  if (options.reviewEvidence && !options.projectId) throw new CliError({code:"USAGE",message:"实验对账需要 --project",exitCode:EXIT_USAGE});
  // 1. 项目解析：新项目导入 or 显式复用（稿件身份核验）


  // 2. 启动只读审稿工作流（POST 不重试；失败如实上抛）
  const workflowBody: Record<string, unknown> = { kind: "existing_paper_review" };
  if (options.citationSemanticMode !== undefined) {
    workflowBody["citationSemanticMode"] = options.citationSemanticMode;
  }
  if (options.globalReviewMode !== undefined) {
    workflowBody["globalReviewMode"] = options.globalReviewMode;
  }
  if (options.submission) workflowBody["reviewProfile"]="submission";
  if (options.reviewEvidence) workflowBody["reviewEvidence"]=options.reviewEvidence;
  if (options.priorityView) {
    workflowBody["priorityView"] = true;
  }
  const {projectId,started,recovered}=await submitOrRecover(client,options,pdf,workflowBody,cwd);
  const runId = started.runId;
  options.reporter.diag(`审稿 run：${runId}（${started.workflowKind} / ${started.status}）`);

  const baseFields: Record<string, unknown> = {
    projectId,
    recovered,
    runId,
    workflowKind: started.workflowKind,
    runStatus: started.status,
    reportStatus: "pending",
    input: { path: pdf.absolutePath, sha256: pdf.sha256, bytes: pdf.bytes.length },
    nextStep: `paperteam runs wait ${runId} --json`,
  };

  // 3. 不带 --wait：异步提交成功即返回（退出 0）
  if (!options.wait) {
    options.reporter.info(`已提交审稿 run ${runId}（未等待完成）`);
    options.reporter.info(`观察进度：paperteam runs wait ${runId}`);
    return { exitCode: 0, envelope: buildOk("review", baseFields) };
  }

  // 4. --wait：有界轮询；终态 completed → run-scoped 导出
  const outcome = await waitForTerminalStatus(client, runId, {
    timeoutMs: (options.timeoutS ?? DEFAULT_WAIT_TIMEOUT_S) * 1_000,
    progress: (text) => options.reporter.diag(text),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (outcome.kind !== "terminal") {
    throw waitInterruptedError(outcome.run, outcome.kind === "timeout" ? "timeout" : "interrupted");
  }
  const run = outcome.run;
  baseFields["runStatus"] = run.status;

  if (run.status === "awaiting_input") {
    throw new CliError({
      code: "AWAITING_INPUT",
      message: `run ${runId} 等待作者决定（${run.awaiting?.prompt ?? "HITL"}）`,
      exitCode: EXIT_HITL,
      hint: "请作者查看 runs status 后通过 runs resume 提交决定",
      detail: { runId, projectId, awaiting: run.awaiting ?? null },
    });
  }
  if (run.status === "failed") {
    throw new CliError({
      code: "RUN_FAILED",
      message: `审稿 run 失败：${run.error?.message ?? "无错误详情"}`,
      exitCode: EXIT_FAILURE,
      hint: `查看阶段：paperteam runs status ${runId} --json`,
      detail: { runId, projectId, runError: run.error ?? null },
    });
  }
  if (run.status === "cancelled") {
    throw new CliError({
      code: "RUN_FAILED",
      message: `run ${runId} 已被取消`,
      exitCode: EXIT_FAILURE,
      detail: { runId, projectId },
    });
  }

  // 5. run-scoped 报告获取与导出（绑定缺失 → 退出 4，绝不导出「最新报告」冒充）
  const exported = await exportRunReport(client, {
    runId,
    projectId,
    outDir: options.outDir,
    cwd,
    reporter: options.reporter,
  });
  return {
    exitCode: 0,
    envelope: buildOk("review", {
      ...baseFields,
      runStatus: run.status,
      completionLabel: run.completion?.label ?? null,
      reportStatus: "available",
      ...exported,
    }),
  };
}

/** review export 子命令 / review --wait 共用：run-scoped 获取 + 落盘 */
export async function exportRunReport(
  client: BackendClient,
  input: { runId: string; projectId?: string; outDir: string; cwd?: string; reporter: Reporter },
): Promise<Record<string, unknown>> {
  const cwd = input.cwd ?? process.cwd();
  let reportResponse: RunReportResponse;
  try {
    reportResponse = await client.getJson<RunReportResponse>(`/api/runs/${input.runId}/report`);
  } catch (error) {
    if (error instanceof ApiError && error.httpStatus === 404) {
      throw new CliError({
        code: "RUN_NOT_FOUND",
        message: `run 不存在：${input.runId}`,
        exitCode: EXIT_FAILURE,
      });
    }
    throw error;
  }
  if (reportResponse.runId !== input.runId || reportResponse.projectId !== input.projectId ||
      (reportResponse.report !== null && reportResponse.report["runId"] !== input.runId)) {
    throw new CliError({ code: "BACKEND_ERROR", message: "报告与指定项目或 run 不匹配", exitCode: EXIT_FAILURE });
  }
  if (reportResponse.report === null) {
    throw new CliError({
      code: "REPORT_NOT_BOUND",
      message: `run ${input.runId} 没有绑定的审稿报告（历史报告不记录 runId，无法归属）`,
      exitCode: EXIT_REPORT_UNAVAILABLE,
      hint: "对该稿件重新发起审稿：paperteam review <pdf> --out <dir> --wait",
      detail: { runId: input.runId, runStatus: reportResponse.runStatus },
    });
  }
  const report = reportResponse.report;
  const markdown = await client.getText(`/api/runs/${input.runId}/report/export.md`);

  const outDir = await ensureDirectory(input.outDir, cwd);
  const jsonPath = `${outDir}/${input.runId}.json`;
  const mdPath = `${outDir}/${input.runId}.md`;
  const [jsonWrite, mdWrite] = await writeReportPair(jsonPath, JSON.stringify(report, null, 2) + "\n", mdPath, markdown);
  input.reporter.info(`报告已导出：${mdWrite.absolutePath}`);
  input.reporter.info(`结构化数据：${jsonWrite.absolutePath}`);

  return {
    report: {
      round: reportResponse.round ?? null,
      generatedAt: typeof report["generatedAt"] === "string" ? report["generatedAt"] : null,
      citationSemanticMode: typeof report["citationSemanticMode"] === "string" ? report["citationSemanticMode"] : null,
      reviewModes: report["reviewModes"] ?? null,
      evidenceAudit: report["evidenceAudit"] ?? null,
      review: projectReviewStats(report),
      coverage: projectReviewCoverage(report),
    },
    artifacts: { markdown: mdWrite.absolutePath, json: jsonWrite.absolutePath },
  };
}

/** Persist a submission intent before the first POST. A retry never guesses the newest run. */
async function submitOrRecover(client:BackendClient,options:ReviewOptions,pdf:Awaited<ReturnType<typeof loadPdfInput>>,body:Record<string,unknown>,cwd:string) {
  const fingerprint=createHash("sha256").update(JSON.stringify([client.baseUrl,options.projectId,pdf.sha256,body])).digest("hex");
  const dir=await ensureDirectory(options.outDir,cwd);
  const path=join(dir,".paperteam-"+fingerprint+".json");
  const reviewRequestId=randomUUID();
  const save=async (value:object)=>{
    const tmp=path+"."+randomUUID();
    await writeFile(tmp,JSON.stringify(value),{flag:"wx",mode:0o600});
    await rename(tmp,path);
  };
  try {
    await writeFile(path,JSON.stringify({reviewRequestId}),{flag:"wx",mode:0o600});
  } catch(error){
    if((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
    if(!options.again){
      const receipt=JSON.parse(await readFile(path,"utf8")) as {projectId?:string;reviewRequestId?:string;runId?:string};
      const projectId=receipt.projectId;
      if(projectId && /^[a-z0-9-]+$/.test(projectId) && receipt.reviewRequestId && (!options.projectId || options.projectId===projectId)){
        type Run=WorkflowsResponse & {projectId:string;request?:{reviewRequestId?:string}};
        const {runs}=await client.getJson<{runs:Run[]}>("/api/runs?projectId="+projectId);
        const matches=runs.filter(r=>r.projectId===projectId && r.workflowKind==="existing_paper_review" &&
          (!receipt.runId || r.runId===receipt.runId) && r.request?.reviewRequestId===receipt.reviewRequestId);
        if(matches.length===1){
          options.reporter.diag("已恢复原 run，重新审稿请使用 --again");
          return {projectId,started:matches[0]!,recovered:true};
        }
      }
      throw new CliError({code:"BACKEND_ERROR",message:"已有提交意图，无法唯一定位原 run，未重提。核对后可用 --again",exitCode:1});
    }
    await save({reviewRequestId});
  }
  const projectId=await resolveProject(client,options,pdf).catch(async error=>{
    // A rejected local precondition has not started any workflow.
    if(error instanceof CliError && error.code==="USAGE"){
      const { unlink }=await import("node:fs/promises");
      await unlink(path);
    }
    throw error;
  });
  await save({reviewRequestId,projectId});
  const started=await client.postJson<WorkflowsResponse>("/api/projects/"+projectId+"/workflows",{...body,reviewRequestId});
  await save({reviewRequestId,projectId,runId:started.runId});
  return {projectId,started,recovered:false};
}

/** 显式项目复用：核验稿件身份，不把新论文静默挂到旧项目 */
async function resolveProject(client: BackendClient, options: ReviewOptions, pdf: { sha256: string; fileName: string; bytes: Buffer }): Promise<string> {
  if (options.projectId === undefined) {
    const imported = await client.postJson<ImportPaperResponse>("/api/projects/import-paper", {
      format: "pdf",
      fileName: pdf.fileName,
      contentBase64: pdf.bytes.toString("base64"),
      goal: "review_only",
    });
    return imported.project.id;
  }
  // --project 复用：先读当前稿件摘要，比对身份
  let current: PaperUploadResponse | null = null;
  try {
    current = await client.getJson<PaperUploadResponse>(`/api/projects/${options.projectId}/paper`);
  } catch (error) {
    if (error instanceof ApiError && (error.httpStatus === 404 || error.code === "PROJECT_NOT_FOUND")) {
      throw new CliError({
        code: "PROJECT_NOT_FOUND",
        message: `项目不存在：${options.projectId}`,
        exitCode: EXIT_FAILURE,
      });
    }
    throw error;
  }
  const currentSha = current?.document?.sha256;
  if (currentSha !== undefined && !pdf.sha256.startsWith(currentSha)) {
    if (!options.replacePaper) {
      throw new CliError({
        code: "USAGE",
        message: `项目 ${options.projectId} 当前稿件与输入 PDF 内容不同（sha256 前缀 ${currentSha} ≠ ${pdf.sha256.slice(0, currentSha.length)}）`,
        exitCode: EXIT_USAGE,
        hint: "复用项目只接受同一稿件；换新项目（去掉 --project）或显式 --replace-paper 替换项目稿件（作者决定）",
      });
    }
  }
  const uploaded = await client.postJson<PaperUploadResponse>(`/api/projects/${options.projectId}/paper/pdf`, {
    fileName: pdf.fileName,
    contentBase64: pdf.bytes.toString("base64"),
  });
  options.reporter.diag(`稿件上传：${uploaded.unchanged === true ? "内容未变（幂等）" : "已接收"}`);
  return options.projectId;
}

/** 报告统计投影（不捏造：字段缺失 → null） */
function projectReviewStats(report: Record<string, unknown>): Record<string, unknown> {
  const review = report["review"];
  if (review === null || typeof review !== "object") {
    return { findingsTotal: null };
  }
  const record = review as Record<string, unknown>;
  return {
    ...(typeof record["findingsTotal"] === "number" ? { findingsTotal: record["findingsTotal"] } : { findingsTotal: null }),
    ...(typeof record["sectionsReviewed"] === "number" ? { sectionsReviewed: record["sectionsReviewed"] } : {}),
    ...(typeof record["sectionsTotal"] === "number" ? { sectionsTotal: record["sectionsTotal"] } : {}),
    ...(record["bySeverity"] !== null && typeof record["bySeverity"] === "object" ? { bySeverity: record["bySeverity"] } : {}),
    // additive：结论状态汇总（待视觉核查 / 审稿方声明局部无法验证 / 证据缺口），原样透出；旧报告没有该字段
    ...(record["assessment"] !== null && typeof record["assessment"] === "object" ? { assessment: record["assessment"] } : {}),
  };
}

/**
 * 覆盖块投影：reviewCoverage.status + notEvaluated（视觉/图表恒不评估，如实列出）
 * + 报告自带的正文覆盖清单 / notEvaluated / 能力边界（additive；与 Web / 导出同一 schema，CLI 不改数字）。
 */
function projectReviewCoverage(report: Record<string, unknown>): Record<string, unknown> {
  const review = report["review"];
  const coverage =
    review !== null && typeof review === "object"
      ? (review as Record<string, unknown>)["coverage"]
      : undefined;
  /** CLI 本地恒列的未评估项（报告没带 notEvaluated 时也如实声明） */
  const NOT_EVALUATED_ALWAYS = ["visual_layout", "figures", "tables_rendering"];
  if (coverage !== null && typeof coverage === "object") {
    const record = coverage as Record<string, unknown>;
    const reportedNotEvaluated = Array.isArray(record["notEvaluated"])
      ? (record["notEvaluated"] as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    return {
      notEvaluated: [...NOT_EVALUATED_ALWAYS, ...reportedNotEvaluated.filter((item) => !NOT_EVALUATED_ALWAYS.includes(item))],
      ...(typeof record["complete"] === "boolean" ? { complete: record["complete"] } : {}),
      ...(typeof record["reviewed"] === "number" ? { reviewed: record["reviewed"] } : {}),
      ...(typeof record["reviewableSections"] === "number" ? { reviewableSections: record["reviewableSections"] } : {}),
      ...(typeof record["failed"] === "number" ? { failedSections: record["failed"] } : {}),
      ...(typeof record["skipped"] === "number" ? { skippedSections: record["skipped"] } : {}),
      // additive：正文覆盖清单（按字符）与本次 run 的能力边界，原样透出
      ...(record["textCoverage"] !== null && typeof record["textCoverage"] === "object" ? { textCoverage: record["textCoverage"] } : {}),
      ...(record["capabilityBoundary"] !== null && typeof record["capabilityBoundary"] === "object"
        ? { capabilityBoundary: record["capabilityBoundary"] }
        : {}),
      // 章节计数不等于文本覆盖：提示消费方不要把 reviewed / reviewableSections 当成覆盖率
      coverageBasis: record["textCoverage"] !== undefined ? "text-chars" : "section-counts-only",
    };
  }
  return { notEvaluated: [...NOT_EVALUATED_ALWAYS], status: "unknown" };
}
