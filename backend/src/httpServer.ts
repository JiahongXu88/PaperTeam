import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, open, readFile, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  BusinessError,
  NotFoundError,
  ProjectBusyError,
  ProjectNotArchivedError,
  RetrievalInvalidFilterError,
  toBusinessError,
} from "./errors.js";
import { packRetrievalContext } from "./retrieval/contextPacker.js";
import {
  SUPPORT_STRENGTHS,
  VERIFICATION_LEVELS,
  VERIFICATION_STATUSES,
  type EvidenceLocation,
  type EvidenceSourceRef,
} from "./evidence/EvidenceStore.js";
import { EVIDENCE_CANDIDATE_STATUSES } from "./evidence/candidates.js";
import { assetKindOfFileName } from "./ingestion/parserRegistry.js";
import { summarizeDocument } from "./ingestion/IngestionService.js";
import type { ParsedDocument } from "./ingestion/types.js";
import type { GenerationService } from "./generation/GenerationService.js";
import type { LatexImporter } from "./import/LatexImporter.js";
import type { ModelSettingsService } from "./settings/ModelSettingsService.js";
import type { NetworkSettingsService } from "./settings/NetworkSettingsService.js";
import { MAX_PAPER_PDF_BYTES } from "./paper/PaperIngestService.js";
import type { ProjectStore } from "./project/ProjectStore.js";
import { normalizeManuscriptLanguage } from "./project/language.js";
import { readExistingPaperGoal } from "./project/ProjectImportService.js";
import type { AgentRuntime, RuntimeHealth } from "./runtime/types.js";
import type { RuntimeStatusService } from "./runtime/statusService.js";
import type { ServiceStack } from "./serviceStack.js";
import { AgentMultimodalAnalyzer } from "./sources/PdfAnalyzer.js";
import { MAX_SOURCE_BYTES } from "./sources/SourceStore.js";
import { resolveGeneratedFigureAsset, resolveSourceFigureAsset } from "./vision/figureAssets.js";
import { FigureStore } from "./figures/figureStore.js";
import type { InsertParams } from "./figures/FigureService.js";
import { PACKAGE_LIMITS } from "./experiments/archive.js";
import type { ExperimentRole } from "./experiments/ExperimentPackageService.js";
import { handleResearchInputRoutes } from "./thesis/researchInputRoutes.js";
import { handleThesisRoutes } from "./thesis/thesisRoutes.js";
import type { BenchmarkTargetSpec } from "./target/types.js";
import type { SurveyEntryPatch } from "./survey/MatrixService.js";
import {
  type SurveyFieldAnchor,
  type SurveyTaxonomy,
} from "./survey/matrixTypes.js";
import { SURVEY_SYNTHESIS_KINDS, type SurveySynthesisKind } from "./survey/synthesisTypes.js";
import type { SkillRegistry } from "./skills/SkillRegistry.js";
import { ALLOWED_CONTEXT_SCOPES } from "./skills/routing.js";
import type { SkillSummaryService } from "./skills/SkillSummaryService.js";
import type { ReadinessProbe } from "./runtime/readiness.js";
import { readFeasibilityReport } from "./agents/FeasibilityService.js";
import {
  readResearchArtifact,
  supplyRequirementQuery,
  updateResearchPlan,
  type ResearchArtifact,
} from "./agents/ResearcherService.js";
import { readPlanChain } from "./agents/researchPlan.js";
import type {
  PlanExecutionAcademicResultSnapshot,
  PlanExecutionWebResultSnapshot,
} from "./agents/researchPlanExecution.js";
import {
  getResearchLoopPolicy,
  updateResearchLoopPolicy,
} from "./agents/researchLoopPolicy.js";
import { aggregateReviews } from "./review/ReviewAggregator.js";
import { selectReviewEvidence } from "./review/reviewEvidence.js";
import { ReviewReportExporter, contentDisposition } from "./review/ReviewReportExporter.js";
import { buildSubmissionReadinessReport, renderSubmissionReadinessMarkdown } from "./target/TargetSubmissionReadinessService.js";
import { REVIEW_PURPOSES, type ReviewPurpose } from "./review/reviewPurpose.js";
import {
  runBuildGateForRevision,
  loadBuildGateRecord,
  saveQualityGateReport,
} from "./quality/gates.js";
import { collectLatexFiles } from "./manuscript/LatexFiles.js";
import { revisionViews } from "./manuscript/RevisionStore.js";
import { isSurveyKind, isThesisKind, isWorkflowKind, WORKFLOW_KINDS, type WorkflowKind } from "./workflow/kinds.js";
import { evaluateProjectQualityGate } from "./workflow/definitions.js";
import {
  CITATION_SEMANTIC_MODES,
  DEFAULT_CITATION_SEMANTIC_MODE,
  isCitationSemanticMode,
  type CitationSemanticMode,
} from "./citation/semanticMode.js";
import {
  GLOBAL_REVIEW_MODES,
  PAPER_MAP_SUMMARY_MODES,
  SECTION_REVIEW_MODES,
  isGlobalReviewMode,
  isPaperMapSummaryMode,
  isSectionReviewMode,
  type GlobalReviewMode,
  type PaperMapSummaryMode,
  type SectionReviewMode,
} from "./paper/reviewRunModes.js";
import { DEFAULT_STYLE_POLICY, STYLE_POLICIES, isStylePolicy, type StylePolicy } from "./review/stylePolicy.js";
import {
  EXTERNAL_INSTRUCTION_SOURCES,
  EXTERNAL_BATCH_MAX_CHARS,
  EXTERNAL_TEXT_MAX_CHARS,
  externalInstructionId,
  parseExternalCommentBatch,
  type ExternalInstructionSource,
} from "./review/externalInstructions.js";
import { loadEditContractStore, updateEditContractStore } from "./quality/editContractStore.js";
import { applyValueChangeDecisions, type ValueChangeDecision, type ValueChangeRequest } from "./quality/valueChangeRequests.js";
import { sha256 as sha256Hex } from "./quality/editContract.js";
import { qualityReportOf } from "./quality/qualityReport.js";
import { publicationTargetOptions } from "./review/publicationTargetOptions.js";
import type { WorkflowDomainEvent, WorkflowState } from "./workflow/types.js";
import type { WorkflowOrchestrator } from "./workflow/WorkflowOrchestrator.js";

/**
 * Backend 自身的轻量 HTTP 服务（Node 原生 http，无 Web 框架）。
 *
 * 端点清单与 DTO 以 docs/API_CONTRACT.md 为准；本文件只做三件事：
 * 路由匹配与方法校验、请求体解析与字段校验、把服务层结果与 BusinessError
 * 映射为 JSON 响应。业务逻辑与文件 I/O 一律在服务层（ServiceStack）。
 *
 * 错误约定：BusinessError → 其 httpStatus + {status:"error", error:{code,message,detail?}}；
 * 其它异常统一 500 且不透传内部消息（原始错误只进日志）。
 */

/** 普通 JSON 请求体上限（字节） */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * base64 上传请求体上限：原始文件上限 × 4/3 膨胀 + JSON 包装余量。
 * 与服务层的文件大小上限联动，否则「50MB」只是文档上的数字。
 */
const UPLOAD_BODY_SLACK_BYTES = 1024 * 1024;
const MAX_SOURCE_UPLOAD_BODY_BYTES = Math.ceil((MAX_SOURCE_BYTES * 4) / 3) + UPLOAD_BODY_SLACK_BYTES;
const MAX_PAPER_UPLOAD_BODY_BYTES = Math.ceil((MAX_PAPER_PDF_BYTES * 4) / 3) + UPLOAD_BODY_SLACK_BYTES;

/** 批量全文解析单请求条数上限（M9.3；同步批次，防误传全库长阻塞） */
const MAX_BATCH_FULLTEXT_SOURCES = 50;

/** SSE 心跳间隔（毫秒） */
const SSE_HEARTBEAT_MS = 15_000;

/** GET /build/log 响应的日志上限（字符；只保留尾部——错误通常在末尾） */
const MAX_BUILD_LOG_RESPONSE_CHARS = 64 * 1024;

export interface BackendHttpServerOptions {
  chatgpt?: import("./settings/ChatGPTPlan.js").ChatGPTPlan;
  runtime: AgentRuntime;
  projects: ProjectStore;
  generation: GenerationService;
  orchestrator: WorkflowOrchestrator;
  /** 业务服务栈（文献 / Evidence / 引用 / 手稿 / PDF Review） */
  stack?: ServiceStack;
  /** Existing-LaTeX 导入器 */
  importer?: LatexImporter;
  /** Runtime 状态诊断（GET /api/runtime/status） */
  runtimeStatus?: RuntimeStatusService;
  /** Skill Registry（GET /api/skills） */
  skills?: SkillRegistry;
  skillSummaries?: SkillSummaryService;
  /** Readiness（GET /ready；M5.5：Runtime + 文件系统 + TeX / Python 工具链） */
  readiness?: ReadinessProbe;
  /** Model Settings（/api/settings/model） */
  modelSettings?: ModelSettingsService;
  /** Network Settings（/api/settings/network；M13.8 Research 代理） */
  networkSettings?: NetworkSettingsService;
}

export function createBackendHttpServer({
  runtime,
  projects,
  generation,
  orchestrator,
  stack,
  importer,
  runtimeStatus,
  skills,
  skillSummaries,
  modelSettings,
  chatgpt,
  networkSettings,
  readiness,
}: BackendHttpServerOptions): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    handleRequest(req, res, {
      runtime,
      projects,
      generation,
      orchestrator,
      stack,
      importer,
      runtimeStatus,
      skills,
      skillSummaries,
      modelSettings,
      chatgpt,
      networkSettings,
      readiness,
    }).catch((error: unknown) => {
      if (req.aborted || (req.destroyed && error instanceof Error && (error as NodeJS.ErrnoException).code === "ECONNRESET")) return;
      const businessError = toBusinessError(error);
      if (businessError !== error) {
        // 未归类异常：完整原因只进日志，响应体只给稳定的 INTERNAL_ERROR
        console.error(`[http] 未处理错误（${req.method ?? "?"} ${req.url ?? "?"}）:`, error);
      }
      if (!res.destroyed && !res.headersSent) {
        sendBusinessError(res, businessError);
      } else if (!res.destroyed) {
        res.end();
      }
    });
  });
  // SSE 长连接需要禁用请求级超时（keep-alive 由心跳维持）
  server.requestTimeout = 0;
  return server;
}

interface Services {
  chatgpt?: import("./settings/ChatGPTPlan.js").ChatGPTPlan;
  runtime: AgentRuntime;
  projects: ProjectStore;
  generation: GenerationService;
  orchestrator: WorkflowOrchestrator;
  stack?: ServiceStack;
  importer?: LatexImporter;
  runtimeStatus?: RuntimeStatusService;
  skills?: SkillRegistry;
  skillSummaries?: SkillSummaryService;
  /** Readiness（GET /ready；M5.5：Runtime + 文件系统 + TeX / Python 工具链） */
  readiness?: ReadinessProbe;
  modelSettings?: ModelSettingsService;
  networkSettings?: NetworkSettingsService;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  services: Services,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  // ---- GET /ready（M5.5 readiness：可工作 ≠ 进程活着；不调用模型）----
  if (pathname === "/ready") {
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.readiness === undefined) {
      sendJson(res, 503, { ready: false, detail: "readiness 未配置" });
      return;
    }
    const report = await services.readiness.check();
    sendJson(res, report.ready ? 200 : 503, report);
    return;
  }

  // ---- GET /health ----
  if (pathname === "/health") {
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    const health: RuntimeHealth = await services.runtime.healthCheck();
    sendJson(res, 200, {
      status: "ok",
      runtime: {
        provider: health.provider,
        ok: health.ok,
        status: health.status,
        detail: health.detail,
        latencyMs: health.latencyMs,
        checkedAt: health.checkedAt,
      },
    });
    return;
  }

  // ---- GET /api/runtime/status ----
  if (pathname === "/api/runtime/status") {
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.runtimeStatus === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "Runtime 诊断服务未配置" });
      return;
    }
    const status = await services.runtimeStatus.getStatus();
    sendJson(res, 200, { status });
    return;
  }

  // ---- GET /api/research/providers（M6.3：search provider 健康观测；无敏感信息） ----
  if (pathname === "/api/research/providers") {
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.stack === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "服务栈未配置" });
      return;
    }
    sendJson(res, 200, { providers: services.stack.discovery.providerHealth() });
    return;
  }

  // ---- /api/skills（全局 Skill 资源：approved catalog 只读 + 受控 install/update + 摘要重生成） ----
  if (pathname === "/api/skills" || pathname.startsWith("/api/skills/")) {
    if (services.skills === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "Skill Registry 未配置" });
      return;
    }
    const skillMatch =
      /^\/api\/skills\/([a-z0-9][a-z0-9-]*)(\/(summary|provenance|update-preview|update|install))?$/.exec(
        pathname,
      );
    if (skillMatch === null) {
      if (pathname === "/api/skills") {
        if (method === "GET") {
          const [skills, catalog] = await Promise.all([services.skills.list(), services.skills.catalog()]);
          sendJson(res, 200, {
            skills,
            catalog,
            bindings: services.skills.bindings(),
            allowedContextScopes: ALLOWED_CONTEXT_SCOPES,
          });
          return;
        }
        // 没有开放安装面：POST /api/skills（任意 URL / 路径）不存在
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      throw new NotFoundError("路由", pathname);
    }
    const skillId = skillMatch[1] ?? "";
    const action = skillMatch[3];
    if (action === undefined) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return;
      }
      const skill = await services.skills.get(skillId);
      if (skill === null) {
        throw new NotFoundError("Skill", skillId);
      }
      sendJson(res, 200, { skill });
      return;
    }
    if (action === "provenance") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return;
      }
      sendJson(res, 200, { provenance: await services.skills.provenance(skillId) });
      return;
    }
    if (action === "update-preview") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return;
      }
      sendJson(res, 200, { preview: await services.skills.previewUpdate(skillId) });
      return;
    }
    if (method !== "POST") {
      sendMethodNotAllowed(res, "POST", method);
      return;
    }
    if (action === "install") {
      // 只接受 approved catalog 中的 seed id；请求体不接受 url / path 等任何来源字段
      const body = await readOptionalJsonBody(req);
      if (body["url"] !== undefined || body["path"] !== undefined || body["repo"] !== undefined) {
        throw new BusinessError("INVALID_REQUEST", "Skill 只能从 approved catalog 安装，不接受 url / path / repo 输入");
      }
      const skill = await services.skills.install(skillId);
      sendJson(res, 201, { skill });
      return;
    }
    if (action === "update") {
      const body = await readOptionalJsonBody(req);
      const expected = typeof body["candidateHash"] === "string" ? body["candidateHash"] : undefined;
      if (expected !== undefined) {
        // 应用前确认用户看到的候选 hash 就是当前 seed（防止预览与应用之间 seed 变化）
        const preview = await services.skills.previewUpdate(skillId);
        if (preview.candidateHash !== expected) {
          throw new BusinessError(
            "INVALID_REQUEST",
            `候选版本已变化（预览 ${expected.slice(0, 12)} ≠ 当前 ${preview.candidateHash.slice(0, 12)}），请重新预览`,
          );
        }
      }
      const skill = await services.skills.applyUpdate(skillId);
      sendJson(res, 200, { skill });
      return;
    }
    // summary
    if (services.skillSummaries === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "Skill 摘要服务未配置" });
      return;
    }
    const skill = await services.skills.get(skillId);
    if (skill === null) {
      throw new NotFoundError("Skill", skillId);
    }
    const { generated, failed } = await services.skillSummaries.generateMissing({ only: skillId });
    if (failed.includes(skillId) || generated.length === 0) {
      throw new BusinessError("AGENT_RUN_FAILED", `简介生成失败（模型可能未配置）：${skillId}`);
    }
    sendJson(res, 200, { skill: await services.skills.get(skillId) });
    return;
  }

  if (pathname === "/api/egress" && method === "GET") {
    const settings = await services.modelSettings?.getStatus();
    sendJson(res,200,{
      researchFetch: process.env["PAPERTEAM_RESEARCH_EGRESS"] === "deny" ? "deny" : "allow",
      researchMaterials:["queries","bibliographic metadata","full-text locators"],
      model:settings?.model ?? null,
      roles:settings?.agents?.map(a=>({role:a.key,model:a.effective ?? null})),
      modelMaterials:["prompts","manuscript and evidence excerpts","tool results","images when vision is enabled"],
      boundary:"Research fetch only. Model calls, OAuth, other tools and subprocesses are separate. Provider retention unknown. Local project artifacts persist.",
    });
    return;
  }
  const plan = /^\/api\/chatgpt\/(login|logout|status|models|check|switch)$/.exec(pathname);
  if (plan) {
    res.setHeader("Cache-Control","no-store");
    const local = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
    if (!services.chatgpt || !local.test(req.headers.host ?? "") ||
        (req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) ||
        method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) {
      sendJson(res,403,{status:"local_only"}); return;
    }
    sendJson(res,200,plan[1] === "check" ? await services.chatgpt.check() : await services.chatgpt.action(plan[1]!));
    return;
  }

  // ---- /api/settings/model ----
  if (pathname === "/api/settings/model" || pathname.startsWith("/api/settings/model/")) {
    if (services.modelSettings === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "Model Settings 服务未配置" });
      return;
    }
    const handled = await handleModelSettingsRoutes(
      req,
      res,
      pathname,
      method,
      url,
      services.modelSettings,
    );
    if (handled) {
      return;
    }
    sendJson(res, 404, { status: "not_found", path: pathname });
    return;
  }

  // ---- /api/settings/network（M13.8 Research 代理）----
  if (pathname === "/api/settings/network" || pathname.startsWith("/api/settings/network/")) {
    if (services.networkSettings === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "Network Settings 服务未配置" });
      return;
    }
    const handled = await handleNetworkSettingsRoutes(req, res, pathname, method, services.networkSettings);
    if (handled) {
      return;
    }
    sendJson(res, 404, { status: "not_found", path: pathname });
    return;
  }

  // ---- GET /api/publication-target/options（发表目标的合法体系 / 层级 / 已核验期刊；零模型、只读）----
  if (pathname === "/api/publication-target/options") {
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    sendJson(res, 200, publicationTargetOptions());
    return;
  }

  // ---- /api/projects ----
  if (pathname === "/api/projects") {
    if (method === "GET") {
      // 项目列表（updatedAt 降序）；默认只返回未归档项目
      const scope = url.searchParams.get("scope") ?? "active";
      if (scope !== "active" && scope !== "archived" && scope !== "all") {
        throw new BusinessError("INVALID_REQUEST", "scope 只能是 active / archived / all");
      }
      const projects = await services.projects.listMetadata(scope);
      sendJson(res, 200, { projects, scope });
      return;
    }
    if (method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    const body = await readJsonBody(req);
    const title = readStringField(body, "title");
    if (title === undefined) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 title");
    }
    const project = await services.projects.create(title, readResearchMeta(body));
    sendJson(res, 201, { project });
    return;
  }

  // ---- POST /api/projects/import-pdf（已有论文 File-First 导入；兼容保留） ----
  if (pathname === "/api/projects/import-pdf") {
    if (method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.stack === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "业务服务栈未配置" });
      return;
    }
    const { body, fileName, content } = await readUploadBody(req, MAX_PAPER_UPLOAD_BODY_BYTES);
    await sendImportPdfResult(res, services.stack, body, fileName, content);
    return;
  }

  // ---- POST /api/projects/import-paper（统一导入入口：format=pdf | latex） ----
  if (pathname === "/api/projects/import-paper") {
    if (method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.stack === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "业务服务栈未配置" });
      return;
    }
    const body = await readJsonBody(req, MAX_PAPER_UPLOAD_BODY_BYTES);
    const format = readImportFormat(body["format"]);
    if (format === "pdf") {
      const fileName = readStringField(body, "fileName");
      if (fileName === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含 fileName 与 contentBase64");
      }
      await sendImportPdfResult(res, services.stack, body, fileName, readBase64Field(body, "contentBase64"));
      return;
    }
    // format=latex：LaTeX 工程 ZIP（File First：建项目 → 导入 manuscript/ → 失败回滚）
    if (body["goal"] !== undefined && body["goal"] !== "improvement") {
      throw new BusinessError(
        "INVALID_REQUEST",
        "LaTeX 工程导入只支持系统性改进（goal=improvement）",
      );
    }
    const fileName = readStringField(body, "fileName") ?? "paper.zip";
    const archive = readBase64Field(body, "archiveBase64");
    const result = await services.stack.projectImport.importLatex({
      fileName,
      archive,
      meta: readResearchMeta(body),
    });
    sendJson(res, 201, {
      project: result.project,
      titleSource: result.titleSource,
      report: result.report,
    });
    return;
  }

  // ---- /api/projects/:id（GET / PATCH / DELETE） ----
  const projectMatch = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,63})$/.exec(pathname);
  if (projectMatch) {
    const projectId = projectMatch[1] ?? "";
    if (method === "GET") {
      const project = await services.projects.getRequired(projectId);
      sendJson(res, 200, { project });
      return;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(req);
      const title = readOptionalTitle(body);
      const project = await services.projects.updateMeta(projectId, {
        ...readResearchMeta(body, true),
        ...(title !== undefined ? { title } : {}),
      });
      sendJson(res, 200, { project });
      return;
    }
    if (method === "DELETE") {
      await permanentlyDeleteProject(services, projectId);
      sendJson(res, 200, { status: "deleted", projectId });
      return;
    }
    res.setHeader("Allow", "GET, PATCH, DELETE");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return;
  }

  // ---- POST /api/projects/:id/archive | /restore ----
  const lifecycleMatch = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,63})\/(archive|restore)$/.exec(pathname);
  if (lifecycleMatch) {
    const projectId = lifecycleMatch[1] ?? "";
    const action = lifecycleMatch[2] ?? "";
    if (method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (action === "archive") {
      if (await services.orchestrator.hasActiveRun(projectId)) {
        throw new ProjectBusyError(
          "当前项目仍有进行中的任务，请先完成或取消任务后再归档。",
        );
      }
      const project = await services.projects.archive(projectId);
      sendJson(res, 200, { project });
      return;
    }
    const project = await services.projects.restore(projectId);
    sendJson(res, 200, { project });
    return;
  }

  // ---- POST /api/projects/:id/generate（同步形态，保留兼容） ----
  const generateMatch = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,63})\/generate$/.exec(pathname);
  if (generateMatch) {
    const projectId = generateMatch[1] ?? "";
    if (method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    const body = await readJsonBody(req);
    const prompt = readStringField(body, "prompt");
    if (prompt === undefined) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 prompt");
    }
    const result = await services.generation.generate({ projectId, prompt });
    sendJson(res, 200, result);
    return;
  }

  // ---- POST /api/projects/:id/workflows（异步 WorkflowRun） ----
  const workflowsMatch = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,63})\/workflows$/.exec(pathname);
  if (workflowsMatch) {
    const projectId = workflowsMatch[1] ?? "";
    if (method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    const body = await readJsonBody(req);
    const project = await services.projects.getRequired(projectId);
    const kind = resolveWorkflowKind(body, project);
    const prompt = readStringField(body, "prompt");
    if (project.archivedAt !== undefined) {
      throw new ProjectBusyError(`项目已归档，不能启动新任务（请先恢复项目 ${projectId}）`);
    }
    // M5.4 语言润色策略：只对会修改稿件的工作流有意义；Quick Review 100% 只读，
    // 携带 stylePolicy（任何值）直接 400——不存在「Quick Review 里应用润色」的路径
    const stylePolicy = readStylePolicyField(body, kind);
    const reviewPurpose = readReviewPurposeField(body, kind);
    // M9.7.4：稿件语言随 run 固化（planner 纯函数层消费——en 项目跳过
    // zh-only 润色链；旧 run 无此字段 = 不过滤，兼容）
    const runLanguage = normalizeManuscriptLanguage(project.language);
    // M11.1.4：topic_survey 的可选范围参数（topic = project.title，不重复传；
    // 年份范围 / 篇幅目标 / 目标期刊只作检索与规划意图，不是硬过滤）
    const surveyScope = kind === "topic_survey" ? readSurveyScopeFields(body) : {};
    // M13.6 运行前检查：(1) v1 实验包自动升级到范围级（幂等；失败不阻断启动，
    // 旧语义照旧可用）；(2) 轮换项目空闲会话——旧 run 的会话历史（可能含过期
    // 授权的实验数值）不再泄入新 run（NB-6 的产品化收口，不依赖重启 backend）
    if (services.stack !== undefined && kind !== "topic_survey") {
      try {
        const upgrade = await services.stack.experimentPackages.ensureSchemaUpgraded(projectId);
        if (upgrade.upgraded.length > 0) {
          console.log(
            `[http] 运行前自动升级实验包 v1→v2：${upgrade.upgraded.length} 个；保留确认 ${upgrade.preservedConfirmations.length} 个，需重核 ${upgrade.resetConfirmations.length} 个`,
          );
        }
      } catch (error) {
        console.error(`[http] 运行前实验包升级失败（不阻断启动）:`, errorText(error));
      }
    }
    try {
      const rotated = await services.runtime.rotateProjectIdleSessions?.(projectId) ?? 0;
      if (rotated > 0) {
        console.log(`[http] 运行前轮换项目空闲会话：${rotated} 个（旧 run 会话历史不进入新 run）`);
      }
    } catch (error) {
      console.error(`[http] 运行前会话轮换失败（不阻断启动）:`, errorText(error));
    }
    // M15.8.5：语料升级进行中 → 拒绝创建 run（升级与 run 互斥，不并发争抢
    // 同一模型账本；升级是分钟级显式操作，完成后重试即可）
    if (services.stack !== undefined && services.stack.corpusUpgrade.isUpgrading(projectId)) {
      throw new ProjectBusyError(`项目 ${projectId} 正在执行研究语料升级：完成后再次启动 run`);
    }
    const reviewRequestId = body["reviewRequestId"];
    if (reviewRequestId !== undefined && (kind !== "existing_paper_review" || typeof reviewRequestId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(reviewRequestId))) throw new BusinessError("INVALID_REQUEST","reviewRequestId 无效");
    const deep = body["reviewProfile"] === "submission";
    if (body["reviewProfile"] !== undefined && (!deep || kind !== "existing_paper_review" ||
        ["globalReviewMode","priorityView","citationSemanticMode"].some(k=>body[k] !== undefined))) {
      throw new BusinessError("INVALID_REQUEST","submission 仅用于 PDF，不能同时指定全局、优先视图或引用模式");
    }
    let evidenceBinding;
    if (body["reviewEvidence"] !== undefined) {
      if (kind !== "existing_paper_review" || !services.stack) throw new BusinessError("INVALID_REQUEST","仅 PDF 审稿可指定 reviewEvidence");
      const {paperStore,experimentPackages}=services.stack;
      evidenceBinding=(await selectReviewEvidence(projectId,body["reviewEvidence"],paperStore,experimentPackages,
        await paperStore.loadDocument(projectId))).binding;
    }
    const run = await services.orchestrator.createRun(projectId, kind, {
      ...(reviewRequestId ? {reviewRequestId} : {}),
      ...(evidenceBinding ? {evidenceBinding} : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      // 语义核验模式：显式写入 request（新 run 缺省 off；读取端对缺字段的旧 run
      // 按 full 解释，两个默认值不共用同一条兜底路径）
      ...(kind === "existing_paper_review" ? { citationSemanticMode: readCitationSemanticMode(body) } : {}),
      // M15.12：摘要模式 / 全文级 pass / 优先视图（existing_paper_review 专属；
      // 缺省 = 旧行为，历史 run 不改道）
      ...(kind === "existing_paper_review" ? { paperMapSummaryMode: readPaperMapSummaryModeField(body) } : {}),
      ...(kind === "existing_paper_review" ? { globalReviewMode: readGlobalReviewModeField(body) } : {}),
      // M15.13 A2：分节调用分配模式（缺省 per-section = 旧行为）
      ...(kind === "existing_paper_review" ? { sectionReviewMode: readSectionReviewModeField(body) } : {}),
      ...(kind === "existing_paper_review" && body["priorityView"] !== undefined
        ? { priorityView: readPriorityViewField(body) }
        : {}),
      ...(stylePolicy !== undefined ? { stylePolicy } : {}),
      ...(deep ? {reviewProfile:"submission",globalReviewMode:"on",priorityView:true,citationSemanticMode:"full"} : {}),
      ...(runLanguage !== undefined ? { language: runLanguage } : {}),
      ...(reviewPurpose !== undefined ? { reviewPurpose } : {}),
      ...surveyScope,
    });
    sendJson(res, 202, { runId: run.runId, status: run.status, workflowKind: run.workflowKind });
    return;
  }

  // ---- GET /api/runs?projectId=... ----
  if (pathname === "/api/runs") {
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    const projectId = url.searchParams.get("projectId") ?? "";
    if (projectId === "") {
      throw new BusinessError("INVALID_REQUEST", "缺少查询参数 projectId");
    }
    const runs = await services.orchestrator.listRuns(projectId);
    sendJson(res, 200, { runs });
    return;
  }

  // ---- M18.0 run-scoped 报告（CLI 导出 / run 归属核验）----
  // GET /api/runs/:runId/report           → {report, round?, runId, projectId, workflowKind, runStatus}
  // GET /api/runs/:runId/report/export.md → 绑定 run 的 Markdown 导出（未绑定 → 404，不导出空/错文件）
  const runReportMatch = /^\/api\/runs\/([a-z0-9][a-z0-9-]{0,63})\/report(\/export\.md)?$/.exec(pathname);
  if (runReportMatch) {
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return;
    }
    if (services.stack === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "业务服务栈未配置" });
      return;
    }
    const runId = runReportMatch[1] ?? "";
    const run = await services.orchestrator.getRun(runId);
    if (run.workflowKind !== "existing_paper_review") {
      throw new NotFoundError("run-scoped 报告只服务 existing_paper_review run", runId);
    }
    const bound = await services.stack.reviewArtifacts.findExistingReviewByRunId(run.projectId, runId);
    if (runReportMatch[2] === "/export.md") {
      if (bound === null) {
        // 历史报告不记录 runId（未绑定）：明确 404，绝不把「最新报告」冒充本 run 产物
        throw new NotFoundError(
          "该 run 没有绑定的 Review 报告（历史报告不记录 runId，无法归属；请对该稿件重新发起 Review）",
          runId,
        );
      }
      await sendExistingReviewMarkdownExport(
        res,
        services.orchestrator,
        run.projectId,
        bound.report,
        run,
      );
      return;
    }
    sendJson(res, 200, {
      report: bound === null ? null : bound.report,
      ...(bound !== null ? { round: bound.round } : {}),
      runId,
      projectId: run.projectId,
      workflowKind: run.workflowKind,
      runStatus: run.status,
    });
    return;
  }

  // ---- /api/runs/:runId[/events|/resume|/cancel] ----
  const runMatch = /^\/api\/runs\/([a-z0-9][a-z0-9-]{0,63})(\/[a-z]+)?$/.exec(pathname);
  if (runMatch) {
    const runId = runMatch[1] ?? "";
    const action = runMatch[2] ?? "";
    if (action === "") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      const run = await services.orchestrator.getRun(runId);
      sendJson(res, 200, { run });
      return;
    }
    if (action === "/events") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      await handleRunEventsSse(req, res, services.orchestrator, runId);
      return;
    }
    if (action === "/resume") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      const body = await readJsonBody(req);
      const decision = readStringField(body, "decision");
      if (decision === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 decision");
      }
      const payload = readPayloadField(body, "payload");
      const run = await services.orchestrator.resume(runId, { decision, ...(payload !== undefined ? { payload } : {}) });
      sendJson(res, 200, { run });
      return;
    }
    if (action === "/continue") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      const run = await services.orchestrator.continueCancelled(runId);
      sendJson(res, 200, { run });
      return;
    }
    if (action === "/cancel") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return;
      }
      const run = await services.orchestrator.cancel(runId);
      sendJson(res, 200, { run });
      return;
    }
    sendJson(res, 404, { status: "not_found", path: pathname });
    return;
  }

  // ---- 项目下资源路由（需要服务栈） ----
  if (services.stack !== undefined) {
    const handled = await handleProjectResourceRoutes(
      req,
      res,
      pathname,
      method,
      url,
      services.stack,
      services.importer,
      services.orchestrator,
    );
    if (handled) {
      return;
    }
  }

  sendJson(res, 404, { status: "not_found", path: pathname });
}

/**
 * /api/settings/network 路由组（M13.8 Research 代理；非敏感配置，无任何 key）：
 *   GET  /api/settings/network       状态 {settings}（生效配置 / 来源 / env 覆盖 / 保存值 / 作用范围）
 *   PUT  /api/settings/network       保存 {enabled, protocol, host, port} → {settings}（对后续新请求生效）
 *   POST /api/settings/network/test  测试连接 {enabled, protocol, host, port}（空体 = 测当前生效配置）→ {result}
 */
async function handleNetworkSettingsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  service: NetworkSettingsService,
): Promise<boolean> {
  if (pathname === "/api/settings/network") {
    if (method === "GET") {
      sendJson(res, 200, { settings: await service.getStatus() });
      return true;
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const settings = await service.save(readNetworkProxyInput(body));
      sendJson(res, 200, { settings });
      return true;
    }
    res.setHeader("Allow", "GET, PUT");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }
  if (pathname === "/api/settings/network/test") {
    if (method === "POST") {
      const body = await readOptionalJsonBody(req);
      const result = await service.test(Object.keys(body).length === 0 ? undefined : readNetworkProxyInput(body));
      sendJson(res, 200, { result });
      return true;
    }
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }
  return false;
}

/** {enabled, protocol, host, port} 形状校验（值域由 NetworkSettingsService 校验 → 400） */
function readNetworkProxyInput(
  body: Record<string, unknown>,
): { enabled: boolean; protocol: string; host: string; port: number | string } {
  const enabled = body["enabled"];
  if (typeof enabled !== "boolean") {
    throw new BusinessError("INVALID_REQUEST", "字段 enabled 必须是布尔值");
  }
  const protocol = body["protocol"];
  if (typeof protocol !== "string") {
    throw new BusinessError("INVALID_REQUEST", "字段 protocol 必须是字符串（http / socks5）");
  }
  const host = body["host"];
  if (typeof host !== "string") {
    throw new BusinessError("INVALID_REQUEST", "字段 host 必须是字符串");
  }
  const port = body["port"];
  if (typeof port !== "number" && typeof port !== "string") {
    throw new BusinessError("INVALID_REQUEST", "字段 port 必须是 1-65535 的整数");
  }
  return { enabled, protocol, host, port };
}

/**
 * /api/settings/model 路由组：
 *   GET    /api/settings/model                 状态（含 per-Agent 视图；不含任何 key）
 *   PUT    /api/settings/model                 保存 {model, apiKey?, agents?, apiChannel?}
 *                                            （apiKey 省略 = 保持原 Key；agents 省略 =
 *             保持现有 override，存在时整体替换，键值 null = 继承默认；
 *             apiChannel 省略 = 保持现有通道，"coding_plan" / "general_api"
 *             仅对 Z.AI 家族 provider 合法——general_api 经 baseUrl override
 *             指向按量 endpoint，真实 Runtime 与 Test Connection 同一 resolver）
 *   DELETE /api/settings/model/key             清除本地保存的 API Key
 *   GET    /api/settings/model/options         provider 列表（?provider= 查该 provider 模型）
 *   POST   /api/settings/model/test            Test Connection {model, apiKey?, apiChannel?}
 *   GET    /api/settings/model/custom-providers          自定义提供商列表（不含 key）
 *   POST   /api/settings/model/custom-providers          新建（provider.id 可缺省，
 *            服务端自动生成合法唯一 id，冲突自动加序号，绝不覆盖已有条目）
 *   PUT    /api/settings/model/custom-providers/:id      整体替换 {provider, apiKey?}
 *            （path 必须等于 provider.id——编辑时 id 不变）
 *   DELETE /api/settings/model/custom-providers/:id      删除（连同其本地凭据与指向它的模型偏好）
 *   POST   /api/settings/model/custom-providers/discover-models  模型目录发现
 *            {baseUrl, api?, authHeader?, headers?, modelsPath?, apiKey?, providerId?}
 *            （Backend 代发请求规避 CORS；key 只经请求头，绝不进 URL/日志；
 *            providerId 已注册时优先复用其已保存凭据；404/405 ≠ 网关不可用）
 *   POST   /api/settings/model/custom-providers/test     保存前 Test Connection
 *            {provider, modelId, apiKey?}（临时注册→真实 completeSimple→恢复；
 *            失败不留半配置；成功 ≠ 已保存）
 *
 * 安全约束：所有响应不携带 key 本体；apiKey 只经 PUT/test 请求体进入，
 * 不落任何日志（请求体从不打印）。agents 配置本身不含任何 key——
 * per-Agent 只保存 provider/model 规格，credential 按 provider 复用。
 * apiChannel 是非 secret 的产品语义（通道），不存 URL、不进 auth.json。
 */
async function handleModelSettingsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL,
  service: ModelSettingsService,
): Promise<boolean> {
  if (pathname === "/api/settings/model") {
    if (method === "GET") {
      const settings = await service.getStatus();
      sendJson(res, 200, { settings });
      return true;
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const model = readStringField(body, "model");
      if (model === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 model");
      }
      // apiKey：字段不存在 → 保持原 Key；空字符串 → 语义非法（400）
      const apiKeyField = body["apiKey"];
      if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
        throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
      }
      // agents（M5.7 per-Agent override，可选；字段缺省 = 保持现有 override，
      // 存在时整体替换）：值为 "provider/model-id" 或 null（继承默认）；
      // 未知键 / 非 null 字符串 → 400
      const agentsField = body["agents"];
      if (agentsField !== undefined) {
        if (typeof agentsField !== "object" || agentsField === null || Array.isArray(agentsField)) {
          throw new BusinessError("INVALID_REQUEST", "字段 agents 必须是对象（Agent 键 → 模型规格或 null）");
        }
        for (const [key, value] of Object.entries(agentsField as Record<string, unknown>)) {
          if (value !== null && typeof value !== "string") {
            throw new BusinessError(
              "INVALID_REQUEST",
              `agents.${key} 必须是 "provider/model-id" 字符串或 null（继承默认）`,
            );
          }
        }
      }
      // visionModel（M10.2，可选）：字符串 = 显式设置（须目录声明 image
      // input）；null / 空串 = 清除；字段缺省 = 保持现有
      const visionModelField = body["visionModel"];
      if (visionModelField !== undefined && visionModelField !== null && typeof visionModelField !== "string") {
        throw new BusinessError(
          "INVALID_REQUEST",
          '字段 visionModel 必须是 "provider/model-id" 字符串或 null（清除）',
        );
      }
      // apiChannel（Z.AI 双通道，可选）：缺省 = 保持现有；值域在服务层校验
      const apiChannelField = body["apiChannel"];
      if (
        apiChannelField !== undefined &&
        apiChannelField !== "coding_plan" &&
        apiChannelField !== "general_api"
      ) {
        throw new BusinessError(
          "INVALID_REQUEST",
          '字段 apiChannel 必须是 "coding_plan" 或 "general_api"',
        );
      }
      const settings = await service.saveModel({
        model,
        ...(typeof apiKeyField === "string" ? { apiKey: apiKeyField } : {}),
        ...(agentsField !== undefined
          ? { agents: agentsField as Record<string, string | null> }
          : {}),
        ...(visionModelField !== undefined
          ? { visionModel: visionModelField === null ? null : String(visionModelField) }
          : {}),
        ...(apiChannelField !== undefined ? { apiChannel: apiChannelField } : {}),
      });
      sendJson(res, 200, { settings });
      return true;
    }
    res.setHeader("Allow", "GET, PUT");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  if (pathname === "/api/settings/model/key" && method === "DELETE") {
    const settings = await service.clearApiKey();
    sendJson(res, 200, { settings });
    return true;
  }

  if (pathname === "/api/settings/model/options" && method === "GET") {
    const provider = url.searchParams.get("provider") ?? undefined;
    const options = await service.getOptions(provider === "" ? undefined : provider);
    sendJson(res, 200, { options });
    return true;
  }

  if (pathname === "/api/settings/model/test" && method === "POST") {
    const body = await readJsonBody(req);
    const model = readStringField(body, "model");
    if (model === undefined) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 model");
    }
    const apiKeyField = body["apiKey"];
    if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
      throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
    }
    // apiChannel（Z.AI 双通道，可选）：Test 与保存后的真实 Runtime 用同一通道
    const apiChannelField = body["apiChannel"];
    if (
      apiChannelField !== undefined &&
      apiChannelField !== "coding_plan" &&
      apiChannelField !== "general_api"
    ) {
      throw new BusinessError(
        "INVALID_REQUEST",
        '字段 apiChannel 必须是 "coding_plan" 或 "general_api"',
      );
    }
    const result = await service.testConnection({
      model,
      ...(typeof apiKeyField === "string" && apiKeyField !== "" ? { apiKey: apiKeyField } : {}),
      ...(apiChannelField !== undefined ? { apiChannel: apiChannelField } : {}),
    });
    sendJson(res, 200, { result });
    return true;
  }

  if (pathname === "/api/settings/model/custom-providers") {
    if (method === "GET") {
      sendJson(res, 200, { providers: await service.listCustomProviders() });
      return true;
    }
    if (method === "POST") {
      // M13.4 新建：provider.id 可缺省 / 空串（服务端自动生成）；返回体带生成后的 id
      const body = await readJsonBody(req);
      const provider = body["provider"];
      if (typeof provider !== "object" || provider === null || Array.isArray(provider)) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含对象字段 provider");
      }
      const apiKeyField = body["apiKey"];
      if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
        throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
      }
      const result = await service.saveCustomProvider(
        provider,
        typeof apiKeyField === "string" ? apiKeyField : undefined,
      );
      sendJson(res, 200, result);
      return true;
    }
    res.setHeader("Allow", "GET, POST");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  if (pathname === "/api/settings/model/custom-providers/discover-models" && method === "POST") {
    const body = await readJsonBody(req);
    const baseUrl = readStringField(body, "baseUrl");
    if (baseUrl === undefined) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 baseUrl");
    }
    const apiKeyField = body["apiKey"];
    if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
      throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
    }
    const providerIdField = body["providerId"];
    if (providerIdField !== undefined && typeof providerIdField !== "string") {
      throw new BusinessError("INVALID_REQUEST", "字段 providerId 必须是字符串");
    }
    const apiField = body["api"];
    if (
      apiField !== undefined &&
      apiField !== "anthropic-messages" &&
      apiField !== "openai-completions" &&
      apiField !== "openai-responses"
    ) {
      throw new BusinessError(
        "INVALID_REQUEST",
        '字段 api 必须是 "anthropic-messages" / "openai-completions" / "openai-responses"',
      );
    }
    const authHeaderField = body["authHeader"];
    if (authHeaderField !== undefined && typeof authHeaderField !== "boolean") {
      throw new BusinessError("INVALID_REQUEST", "字段 authHeader 必须是布尔值");
    }
    const headersField = body["headers"];
    if (headersField !== undefined && (typeof headersField !== "object" || headersField === null || Array.isArray(headersField))) {
      throw new BusinessError("INVALID_REQUEST", "字段 headers 必须是对象");
    }
    const modelsPathField = body["modelsPath"];
    if (modelsPathField !== undefined && typeof modelsPathField !== "string") {
      throw new BusinessError("INVALID_REQUEST", "字段 modelsPath 必须是字符串");
    }
    const result = await service.discoverCustomProviderModels({
      baseUrl,
      ...(apiField !== undefined ? { api: apiField } : {}),
      ...(authHeaderField !== undefined ? { authHeader: authHeaderField } : {}),
      ...(headersField !== undefined ? { headers: headersField as Record<string, string> } : {}),
      ...(modelsPathField !== undefined ? { modelsPath: modelsPathField } : {}),
      ...(typeof apiKeyField === "string" && apiKeyField !== "" ? { apiKey: apiKeyField } : {}),
      ...(typeof providerIdField === "string" && providerIdField !== "" ? { providerId: providerIdField } : {}),
    });
    sendJson(res, 200, { result });
    return true;
  }

  if (pathname === "/api/settings/model/custom-providers/test" && method === "POST") {
    const body = await readJsonBody(req);
    const provider = body["provider"];
    if (typeof provider !== "object" || provider === null || Array.isArray(provider)) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含对象字段 provider");
    }
    const modelId = readStringField(body, "modelId");
    if (modelId === undefined) {
      throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 modelId");
    }
    const apiKeyField = body["apiKey"];
    if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
      throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
    }
    const result = await service.testCustomProvider({
      provider,
      modelId,
      ...(typeof apiKeyField === "string" && apiKeyField !== "" ? { apiKey: apiKeyField } : {}),
    });
    sendJson(res, 200, { result });
    return true;
  }

  const customProviderMatch = /^\/api\/settings\/model\/custom-providers\/([^/]+)$/.exec(pathname);
  if (customProviderMatch !== null && customProviderMatch[1] !== "discover-models" && customProviderMatch[1] !== "test") {
    const id = decodeURIComponent(customProviderMatch[1] ?? "");
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const provider = body["provider"];
      if (typeof provider !== "object" || provider === null || Array.isArray(provider)) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含对象字段 provider");
      }
      if ((provider as Record<string, unknown>)["id"] !== id) {
        throw new BusinessError("INVALID_REQUEST", "路径中的 id 与 provider.id 不一致");
      }
      const apiKeyField = body["apiKey"];
      if (apiKeyField !== undefined && typeof apiKeyField !== "string") {
        throw new BusinessError("INVALID_REQUEST", "字段 apiKey 必须是字符串");
      }
      const result = await service.saveCustomProvider(provider, typeof apiKeyField === "string" ? apiKeyField : undefined);
      sendJson(res, 200, result);
      return true;
    }
    if (method === "DELETE") {
      const settings = await service.deleteCustomProvider(id);
      sendJson(res, 200, { settings });
      return true;
    }
    res.setHeader("Allow", "PUT, DELETE");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  // 不匹配的子路径（如 GET /api/settings/model/key）：交给上层 404
  if (
    pathname === "/api/settings/model/key" ||
    pathname === "/api/settings/model/options" ||
    pathname === "/api/settings/model/test" ||
    pathname === "/api/settings/model/custom-providers/discover-models" ||
    pathname === "/api/settings/model/custom-providers/test"
  ) {
    const allow =
      pathname === "/api/settings/model/key"
        ? "DELETE"
        : pathname === "/api/settings/model/options"
          ? "GET"
          : "POST";
    res.setHeader("Allow", allow);
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }
  return false;
}

/** /api/projects/:id/{sources|evidence|feasibility|citation-*|manuscript|context|review*|quality-gate|build|import} */
async function handleProjectResourceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL,
  stack: ServiceStack,
  importer?: LatexImporter,
  orchestrator?: WorkflowOrchestrator,
): Promise<boolean> {
  const base = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,63})\/([a-z-]+)(\/.*)?$/.exec(pathname);
  if (base === null) {
    return false;
  }
  const projectId = base[1] ?? "";
  const resource = base[2] ?? "";
  const rest = base[3] ?? "";

  // ---- M14.1b Research Inputs & Scientific Facts（研究材料注册 / 事实 / 冲突 / 作者决定）----
  if (resource === "research-inputs") {
    await stack.projects.getRequired(projectId);
    const handled = await handleResearchInputRoutes(req, res, projectId, rest, method, url, {
      service: stack.researchInputs,
      readJsonBody: (request) => readJsonBody(request),
      sendJson,
      sendMethodNotAllowed,
    });
    if (handled) return true;
  }

  // ---- M14.1c Thesis Document（学位论文文档模型 / 装配 / 编译）----
  if (resource === "thesis") {
    await stack.projects.getRequired(projectId);
    const handled = await handleThesisRoutes(req, res, projectId, rest, method, {
      service: stack.thesisDocuments,
      manuscript: stack.manuscript,
      ...(stack.inheritedFigures !== undefined ? { figures: stack.inheritedFigures } : {}),
      missingMaterials: { ledger: stack.missingMaterials, researchInputs: stack.researchInputs },
      readJsonBody: (request) => readJsonBody(request),
      sendJson,
      sendMethodNotAllowed,
    });
    if (handled) return true;
  }

  // ---- Experiment Packages: binary ZIP stream, bounded independently of JSON bodies ----
  // ---- M14.9.5.4 预先登记的实验论断复算（plan + 对当前稿件的确定性复算账本）----
  if (resource === "claim-checks" && rest === "") {
    await stack.projects.getRequired(projectId);
    const currentLedger = async () => {
      const files = (await collectLatexFiles(stack.projects.manuscriptDir(projectId))).allTex.map((file) => ({ file: file.relativePath, content: file.content }));
      // 工作区稿件（不一定等于某个已提交修订）：revision 记 null；审稿轮次的账本见 reviews/claim-checks-r{n}.json
      return stack.experimentPackages.evaluateClaimChecks(projectId, { revision: null, files });
    };
    if (method === "GET") {
      const { plan, error } = await stack.experimentPackages.loadClaimCheckPlan(projectId);
      const { ledger, experimentPackages } = await currentLedger();
      sendJson(res, 200, { plan, ...(error !== undefined ? { planError: error } : {}), ledger, experimentPackages });
      return true;
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const plan = await stack.experimentPackages.saveClaimCheckPlan(projectId, body);
      const { ledger, experimentPackages } = await currentLedger();
      sendJson(res, 200, { plan, ledger, experimentPackages });
      return true;
    }
    sendMethodNotAllowed(res, "GET, PUT", method);
    return true;
  }

  if (resource === "experiment-packages") {
    await stack.projects.getRequired(projectId);
    // M13.3 有界载荷：完整 manifest（含全量指标观测）可达数 MB；远程访问
    // （SSH 隧道 / 弱带宽）下逐请求 10s+ 不可用。列表只回摘要；详情与
    // 变更响应统一截断 observations 至 200 条并附 observationCount 总数
    // （磁盘 manifest 不变，workflow-context 仍读全量）。
    const sendPackage = (status: number, item: Awaited<ReturnType<typeof stack.experimentPackages.view>>) => {
      const { observations, ...rest } = item;
      sendJson(res, status, { package: { ...rest, observations: observations.slice(0, 200), observationCount: observations.length } });
    };
    const packageSummary = (item: Awaited<ReturnType<typeof stack.experimentPackages.view>>) => ({
      packageId: item.packageId, packageHash: item.packageHash, originalName: item.originalName,
      importedAt: item.importedAt, status: item.status, schemaVersion: item.schemaVersion,
      fileCount: item.files.length, groupCount: item.groups.length,
      observationCount: item.observations.length, warningCount: item.warnings.length,
    });
    if (rest === "/workflow-context") {
      if (method !== "GET") { sendMethodNotAllowed(res, "GET", method); return true; }
      sendJson(res, 200, await stack.experimentPackages.workflowContext(projectId));
      return true;
    }
    if (rest === "/ensure-upgraded") {
      // M13.6 v1 → v2 自动兼容：显式 POST（普通 GET 不做副作用）；幂等
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const result = await stack.experimentPackages.ensureSchemaUpgraded(projectId);
      sendJson(res, 200, { ...result });
      return true;
    }
    if (rest === "") {
      if (method === "GET") { sendJson(res, 200, { packages: (await stack.experimentPackages.list(projectId)).map(packageSummary) }); return true; }
      if (method === "POST") {
        if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/zip") throw new BusinessError("INVALID_REQUEST", "实验包上传需要 application/zip");
        const declared = Number(req.headers["content-length"] ?? 0);
        const rejectOversize = async (): Promise<void> => {
          // A Vite proxy may still be forwarding this request body when it receives
          // an early 413. Drain a bounded tail first so ordinary oversize uploads
          // finish through the proxy before its upstream response arrives.
          const drainBudget = 32 * 1024 * 1024;
          const drainTimeout = setTimeout(() => req.destroy(), 5_000);
          let drained = 0;
          let complete = false;
          try {
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
              drained += (chunk as Buffer).length;
              if (drained > drainBudget) {
                req.pause();
                break;
              }
            }
            complete = req.complete;
          } catch {
            // Disconnect or bounded-drain close is expected after the 413 is sent.
          } finally {
            clearTimeout(drainTimeout);
          }
          if (!res.destroyed && !res.headersSent) {
            sendBusinessError(res, new BusinessError("EXPERIMENT_ARCHIVE_LIMIT", "ZIP 超过 16 MiB 上限"));
            if (!complete) res.once("finish", () => req.destroy());
          }
        };
        if (Number.isFinite(declared) && declared > PACKAGE_LIMITS.archiveBytes) {
          await rejectOversize();
          return true;
        }
        req.setTimeout(120_000, () => {
          if (!res.headersSent) {
            sendJson(res, 408, { status: "error", error: { code: "EXPERIMENT_UPLOAD_TIMEOUT", message: "实验包上传超时（120 秒）" } });
            res.once("finish", () => req.destroy());
          } else {
            req.destroy();
          }
        });
        const directory = await mkdtemp(join(tmpdir(), "paperteam-experiment-"));
        const upload = join(directory, "upload.zip");
        const uploadDeadline = setTimeout(() => {
          if (!res.destroyed && !res.headersSent) {
            sendJson(res, 408, { status: "error", error: { code: "EXPERIMENT_UPLOAD_TIMEOUT", message: "实验包上传超时（120 秒）" } });
            res.once("finish", () => req.destroy());
          } else {
            req.destroy();
          }
        }, 120_000);
        try {
          const file = await open(upload, "wx");
          let fileClosed = false;
          let oversize = false;
          let overflowDrain = 0;
          let overflowIncomplete = false;
          let overflowTimer: NodeJS.Timeout | undefined;
          try {
            let size = 0;
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
              const data = chunk as Buffer;
              if (oversize) {
                overflowDrain += data.length;
                if (overflowDrain > 32 * 1024 * 1024) {
                  overflowIncomplete = true;
                  req.pause();
                  break;
                }
                continue;
              }
              size += data.length;
              if (size > PACKAGE_LIMITS.archiveBytes) {
                oversize = true;
                await file.close();
                fileClosed = true;
                await unlink(upload).catch(() => {});
                overflowDrain = size - PACKAGE_LIMITS.archiveBytes;
                // Consume only a bounded tail before replying; the proxy is still
                // writing this request until it sees its final upstream response.
                overflowTimer = setTimeout(() => {
                  overflowIncomplete = true;
                  if (!res.destroyed && !res.headersSent) sendBusinessError(res, new BusinessError("EXPERIMENT_ARCHIVE_LIMIT", "ZIP 超过 16 MiB 上限"));
                  req.destroy();
                }, 5_000);
                continue;
              }
              await file.write(data);
            }
          } finally {
            if (!fileClosed) await file.close();
            if (overflowTimer !== undefined) clearTimeout(overflowTimer);
          }
          if (oversize) {
            if (!res.destroyed && !res.headersSent) sendBusinessError(res, new BusinessError("EXPERIMENT_ARCHIVE_LIMIT", "ZIP 超过 16 MiB 上限"));
            if (overflowIncomplete || !req.complete) res.once("finish", () => req.destroy());
            return true;
          }
          let originalName = "experiment.zip";
          if (typeof req.headers["x-package-name"] === "string") {
            try { originalName = decodeURIComponent(req.headers["x-package-name"]).slice(0, 200); }
            catch { throw new BusinessError("INVALID_REQUEST", "X-Package-Name 编码无效"); }
          }
          const result = await stack.experimentPackages.importZip(projectId, upload, originalName);
          const { observations, ...importedRest } = result.item;
          sendJson(res, result.created ? 201 : 200, { package: { ...importedRest, observations: observations.slice(0, 200), observationCount: observations.length }, created: result.created });
        } finally {
          clearTimeout(uploadDeadline);
          await unlink(upload).catch(() => {});
          await rmdir(directory).catch(() => {});
        }
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method); return true;
    }
    // ---- M17.2 实验事实快照：预览 / 作者排除决定 / 冻结 / 列表 / 当前状态 ----
    // 响应有界：事实列表截 500 条并附总数；冲突与不可比全量（冲突必须完整呈现双方来源）
    const boundedSnapshotBody = <T extends { facts: unknown[]; comparisons: unknown[] }>(value: T) => ({
      ...value, facts: value.facts.slice(0, 500), factCount: value.facts.length, comparisons: value.comparisons.slice(0, 500), comparisonCount: value.comparisons.length,
    });
    if (rest === "/snapshot-preview") {
      if (method !== "GET") { sendMethodNotAllowed(res, "GET", method); return true; }
      sendJson(res, 200, { preview: boundedSnapshotBody(await stack.experimentPackages.previewSnapshot(projectId)) });
      return true;
    }
    if (rest === "/fact-decisions") {
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const ids = (name: string): string[] => {
        const value = body[name] ?? [];
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new BusinessError("INVALID_REQUEST", `${name} 必须是字符串数组`);
        return value as string[];
      };
      const reason = body["reason"];
      if (reason !== undefined && typeof reason !== "string") throw new BusinessError("INVALID_REQUEST", "reason 必须是字符串");
      const decisions = await stack.experimentPackages.decideFacts(projectId, { exclude: ids("exclude"), include: ids("include"), ...(reason !== undefined ? { reason } : {}) });
      sendJson(res, 200, { excludedCount: Object.keys(decisions.excluded).length, excluded: decisions.excluded });
      return true;
    }
    if (rest === "/snapshots") {
      if (method === "GET") { sendJson(res, 200, { snapshots: await stack.experimentPackages.listSnapshots(projectId) }); return true; }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const note = body["note"];
        if (note !== undefined && typeof note !== "string") throw new BusinessError("INVALID_REQUEST", "note 必须是字符串");
        const snapshot = await stack.experimentPackages.freezeSnapshot(projectId, note);
        sendJson(res, 201, { snapshot: boundedSnapshotBody(snapshot) });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method); return true;
    }
    if (rest === "/snapshots/active") {
      if (method !== "GET") { sendMethodNotAllowed(res, "GET", method); return true; }
      const state = await stack.experimentPackages.activeSnapshotState(projectId);
      sendJson(res, 200, state === null
        ? { active: null }
        : { active: { status: state.status, ...(state.status === "stale" ? { staleReasons: state.staleReasons } : {}), snapshot: boundedSnapshotBody(state.snapshot) } });
      return true;
    }
    // ---- M17.2.1 作者确认的研究方法事实：当前状态 + 研究想法候选 / 确认新版本 / 撤销 ----
    if (rest === "/method-facts") {
      if (method === "GET") {
        const state = await stack.experimentPackages.methodFactState(projectId);
        sendJson(res, 200, { state, sheets: await stack.experimentPackages.listMethodFactSheets(projectId) });
        return true;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        for (const name of ["methodVersion", "note"] as const) {
          if (body[name] !== undefined && (typeof body[name] !== "string" || (body[name] as string).length > 300)) throw new BusinessError("INVALID_REQUEST", `${name} 必须是 ≤300 字的字符串`);
        }
        const sheet = await stack.experimentPackages.confirmMethodFacts(projectId, {
          facts: body["facts"],
          ...(typeof body["methodVersion"] === "string" ? { methodVersion: body["methodVersion"] } : {}),
          ...(typeof body["note"] === "string" ? { note: body["note"] } : {}),
        });
        sendJson(res, 201, { sheet, state: await stack.experimentPackages.methodFactState(projectId) });
        return true;
      }
      sendMethodNotAllowed(res, "GET, PUT", method); return true;
    }
    if (rest === "/method-facts/revoke") {
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const reason = body["reason"];
      if (typeof reason !== "string" || reason.trim() === "") throw new BusinessError("INVALID_REQUEST", "撤销需要填写原因 reason");
      sendJson(res, 200, { state: await stack.experimentPackages.revokeMethodFacts(projectId, reason.trim()) });
      return true;
    }
    const snapshotMatch = /^\/snapshots\/(efs-\d{4})$/.exec(rest);
    if (snapshotMatch) {
      if (method !== "GET") { sendMethodNotAllowed(res, "GET", method); return true; }
      sendJson(res, 200, { snapshot: boundedSnapshotBody(await stack.experimentPackages.getSnapshot(projectId, snapshotMatch[1]!)) });
      return true;
    }
    const match = /^\/(ep-[a-f0-9]{32})(\/confirm|\/understand|\/workflow-use|\/use-for-paper|\/observations|\/rebuild|\/file-metadata)?$/.exec(rest);
    if (!match) return false;
    const packageId = match[1]!;
    if (match[2] === "/understand") {
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      sendPackage(200, await stack.experimentPackages.understand(projectId, packageId));
      return true;
    }
    if (match[2] === "/use-for-paper") {
      // M13.6「用于当前论文」：一次提交完成所选范围的确认 + 工作流授权；
      // excludeScopeIds 显式取消授权（立即生效于后续 run）
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const stringArrayField = (name: string): string[] => {
        const value = body[name] ?? [];
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
          throw new BusinessError("INVALID_REQUEST", `${name} 必须是字符串数组`);
        }
        return value as string[];
      };
      sendPackage(200, await stack.experimentPackages.applyWorkflowUse(projectId, packageId, {
        groupIds: stringArrayField("groupIds"),
        scopeIds: stringArrayField("scopeIds"),
        excludeScopeIds: stringArrayField("excludeScopeIds"),
      }));
      return true;
    }
    if (match[2] === "/file-metadata") {
      // M17.2 作者补充文件级 metadata（方法 / 数据集 / 划分 / 协议 / seed / 版本 / 指标单位）；重建观测，既有确认失效
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const path = readStringField(body, "path");
      const metadata = body["metadata"];
      if (!path || typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) throw new BusinessError("INVALID_REQUEST", "需要 path 与 metadata 对象");
      sendPackage(200, await stack.experimentPackages.editFileMetadata(projectId, packageId, path, metadata as Record<string, unknown>));
      return true;
    }
    if (match[2] === "/rebuild") {
      // M13.5.3 显式重新整理分组：v1 旧包升级到范围级核对（不改数据；既有确认与授权失效）
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      sendPackage(200, await stack.experimentPackages.rebuildPackage(projectId, packageId));
      return true;
    }
    if (match[2] === "/workflow-use") {
      // M13.5 范围级工作流授权（与确认独立的科研隔离决策）
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const scopeId = readStringField(body, "scopeId");
      const use = readStringField(body, "use");
      if (!scopeId || (use !== "allowed" && use !== "excluded")) throw new BusinessError("INVALID_REQUEST", "需要合法的 scopeId 与 use（allowed / excluded）");
      sendPackage(200, await stack.experimentPackages.setScopeWorkflowUse(projectId, packageId, scopeId, use));
      return true;
    }
    if (match[2] === "/observations") {
      // M13.5 指标浏览（只读，有界分页 + 过滤 + facet）
      if (method !== "GET") { sendMethodNotAllowed(res, "GET", method); return true; }
      const query = new URL(req.url ?? "/", "http://localhost").searchParams;
      const numberField = (name: string) => {
        const raw = query.get(name);
        return raw !== null && raw !== "" && /^\d+$/.test(raw) ? Number(raw) : undefined;
      };
      const result = await stack.experimentPackages.queryObservations(projectId, packageId, {
        split: query.get("split") ?? undefined,
        groupId: query.get("groupId") ?? undefined,
        method: query.get("method") ?? undefined,
        metric: query.get("metric") ?? undefined,
        path: query.get("path") ?? undefined,
        page: numberField("page"),
        pageSize: numberField("pageSize"),
      });
      sendJson(res, 200, result);
      return true;
    }
    if (match[2]) {
      if (method !== "POST") { sendMethodNotAllowed(res, "POST", method); return true; }
      const body = await readJsonBody(req);
      const groupIds = body["groupIds"] ?? [];
      const scopeIds = body["scopeIds"] ?? [];
      if (!Array.isArray(groupIds) || groupIds.some((id) => typeof id !== "string") || !Array.isArray(scopeIds) || scopeIds.some((id) => typeof id !== "string")) {
        throw new BusinessError("INVALID_REQUEST", "groupIds / scopeIds 必须是字符串数组");
      }
      if (groupIds.length === 0 && scopeIds.length === 0) throw new BusinessError("INVALID_REQUEST", "需要至少一个 groupIds 或 scopeIds");
      sendPackage(200, await stack.experimentPackages.confirm(projectId, packageId, groupIds, scopeIds));
      return true;
    }
    if (method === "GET") { sendPackage(200, await stack.experimentPackages.view(projectId, packageId)); return true; }
    if (method === "PATCH") {
      const body = await readJsonBody(req);
      const path = readStringField(body, "path");
      const role = readStringField(body, "role") as ExperimentRole | undefined;
      const groupId = readStringField(body, "groupId");
      const roles: ExperimentRole[] = ["main_result", "baseline_result", "ablation_result", "experiment_config", "training_log", "evaluation_log", "dataset_description", "figure_asset", "notebook", "source_code", "documentation", "unknown"];
      if (!path || !role || !roles.includes(role) || !groupId) throw new BusinessError("INVALID_REQUEST", "需要合法的 path、role、groupId");
      sendPackage(200, await stack.experimentPackages.editFile(projectId, packageId, path, role, groupId));
      return true;
    }
    sendMethodNotAllowed(res, "GET, PATCH", method); return true;
  }

  // ---- sources（M6.2：Project Literature Library——文件上传 / 导入 / 候选 / 版本关系）----
  if (resource === "sources") {
    // 项目存在性校验：避免对不存在的项目读写（否则 list 返回假空库、
    // 导入会在磁盘上创建无 project.json 的孤儿目录）
    await stack.projects.getRequired(projectId);
    if (rest === "") {
      if (method === "POST") {
        const { body, fileName, content } = await readUploadBody(req, MAX_SOURCE_UPLOAD_BODY_BYTES);
        const sourceRole = readSourceRole(body);
        const { source: item, created } = await stack.sources.add(projectId, {
          fileName,
          content,
          ...(sourceRole !== undefined ? { sourceRole } : {}),
          metadata: readSourceMetadata(body),
          ...(body["preferred"] === true ? { preferred: true } : {}),
        });
        // PDF 自动跑确定性文本层分析；分析失败不影响上传成功（原始文件已落盘）。
        // 重复上传（created=false）不重复分析——条目已有对应内容的解析产物
        let source = item;
        if (created && item.fileName !== undefined && item.fileName.toLowerCase().endsWith(".pdf")) {
          try {
            const analysis = await stack.pdfAnalyzer.analyzeFile(
              await stack.sources.filePath(projectId, item.sourceId),
            );
            source = await stack.sources.setAnalysis(projectId, item.sourceId, analysis, {
              ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
            });
          } catch (error) {
            console.error(`[http] 文献 ${item.sourceId} 自动分析失败（不影响上传）:`, errorText(error));
          }
        }
        // M10.1/M10.1.1 结构化 ingestion：全部确定性 TS parser（CSV/XLSX/
        // 文本/代码/JSON/YAML/Notebook/图片登记）上传内联完成并在响应中如实
        // 呈现（含失败）；PDF 走 docling（慢，可能含模型下载），后台触发——
        // 结果经 GET /document / POST /ingest 可见，失败可重试
        let ingestionSummary: IngestionSummaryResponse | undefined;
        if (created) {
          const kind = assetKindOfFileName(item.fileName ?? "");
          if (kind === "pdf") {
            stack.ingestion.ingestInBackground(projectId, item.sourceId);
            ingestionSummary = { status: "pending", kind: "pdf" };
          } else if (kind !== "other") {
            const document = await stack.ingestion.ingest(projectId, item.sourceId);
            ingestionSummary = ingestionResponseOf(document);
          }
        }
        sendJson(res, created ? 201 : 200, {
          source,
          created,
          ...(ingestionSummary !== undefined ? { ingestion: ingestionSummary } : {}),
        });
        return true;
      }
      if (method === "GET") {
        const items = await stack.sources.list(projectId);
        sendJson(res, 200, { sources: items });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }

    // ---- 导入路径（M6.2：DOI / arXiv / URL / BibTeX；无网络检索）----
    if (rest === "/import/doi" || rest === "/import/arxiv" || rest === "/import/url" || rest === "/import/bibtex") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const sourceRole = readSourceRole(body);
      if (rest === "/import/doi") {
        const result = await stack.sourceImport.importDoi(projectId, {
          doi: readStringField(body, "doi") ?? "",
          ...(sourceRole !== undefined ? { sourceRole } : {}),
          ...(body["enrich"] === false ? { enrich: false } : {}),
        });
        sendJson(res, result.created ? 201 : 200, result);
        return true;
      }
      if (rest === "/import/arxiv") {
        const result = await stack.sourceImport.importArxiv(projectId, {
          arxivId: readStringField(body, "arxivId") ?? "",
          ...(sourceRole !== undefined ? { sourceRole } : {}),
          ...(body["enrich"] === false ? { enrich: false } : {}),
        });
        sendJson(res, result.created ? 201 : 200, result);
        return true;
      }
      if (rest === "/import/url") {
        const result = await stack.sourceImport.importUrl(projectId, {
          url: readStringField(body, "url") ?? "",
          ...(readStringField(body, "title") !== undefined ? { title: readStringField(body, "title") } : {}),
          ...(sourceRole !== undefined ? { sourceRole } : {}),
        });
        sendJson(res, result.created ? 201 : 200, result);
        return true;
      }
      const result = await stack.sourceImport.importBibtex(projectId, {
        content: readStringField(body, "content") ?? "",
        ...(sourceRole !== undefined ? { sourceRole } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }

    // ---- Discovery 候选（CandidateSource；≠ 正式文献）----
    if (rest === "/candidates") {
      if (method === "GET") {
        const status = url.searchParams.get("status");
        const candidates = await stack.sourceImport.listCandidates(
          projectId,
          status === null ? undefined : requireEnumParam(status, ["pending_review", "accepted", "rejected"] as const, "status"),
        );
        sendJson(res, 200, { candidates });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const origin = readCandidateOrigin(body);
        const provider = readStringField(body, "provider");
        const result = await stack.sourceImport.addCandidate(projectId, {
          ...(readStringField(body, "doi") !== undefined ? { doi: readStringField(body, "doi") } : {}),
          ...(readStringField(body, "arxivId") !== undefined ? { arxivId: readStringField(body, "arxivId") } : {}),
          ...(readStringField(body, "url") !== undefined ? { url: readStringField(body, "url") } : {}),
          ...(readStringField(body, "title") !== undefined ? { title: readStringField(body, "title") } : {}),
          ...(Array.isArray(body["authors"]) && body["authors"].every((a) => typeof a === "string")
            ? { authors: body["authors"] as string[] }
            : {}),
          ...(typeof body["year"] === "number" && Number.isInteger(body["year"]) ? { year: body["year"] } : {}),
          ...(readStringField(body, "venue") !== undefined ? { venue: readStringField(body, "venue") } : {}),
          ...(readStringField(body, "snippetOrAbstract") !== undefined
            ? { snippetOrAbstract: readStringField(body, "snippetOrAbstract") }
            : {}),
          ...(origin !== undefined ? { origin } : {}),
          ...(provider !== undefined ? { provider } : {}),
        });
        sendJson(res, result.created ? 201 : 200, { candidate: result.candidate, created: result.created });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }

    const candidateMatch = /^\/candidates\/(C\d{2,})$/.exec(rest);
    if (candidateMatch) {
      const candidateId = candidateMatch[1] ?? "";
      if (method === "DELETE") {
        await stack.sourceImport.deleteCandidate(projectId, candidateId);
        sendJson(res, 200, { status: "deleted", candidateId });
        return true;
      }
      res.setHeader("Allow", "DELETE");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }

    const promoteMatch = /^\/candidates\/(C\d{2,})\/(promote|reject)$/.exec(rest);
    if (promoteMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const candidateId = promoteMatch[1] ?? "";
      const action = promoteMatch[2] ?? "promote";
      if (action === "promote") {
        const body = await readOptionalJsonBody(req);
        const sourceRole = readSourceRole(body);
        const result = await stack.sourceImport.promoteCandidate(projectId, candidateId, {
          ...(sourceRole !== undefined ? { sourceRole } : {}),
          ...(readStringField(body, "selectionReason") !== undefined
            ? { selectionReason: readStringField(body, "selectionReason") }
            : {}),
        });
        sendJson(res, 200, result);
        return true;
      }
      const candidate = await stack.sourceImport.rejectCandidate(projectId, candidateId);
      sendJson(res, 200, { candidate });
      return true;
    }

    // M11.1.1：批量 promote（Survey corpus 入选；逐条复用单条逻辑，partial success）
    if (rest === "/candidates/promote-batch") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const candidateIds = readCandidateIds(body);
      const sourceRole = readSourceRole(body);
      const result = await stack.sourceImport.promoteCandidatesBatch(projectId, {
        candidateIds,
        ...(sourceRole !== undefined ? { sourceRole } : {}),
        ...(readStringField(body, "selectionReason") !== undefined
          ? { selectionReason: readStringField(body, "selectionReason") }
          : {}),
      });
      sendJson(res, 200, result);
      return true;
    }

    // M12.2 B4：source 抽图资产（sources/figures/<sid>/<name>；扁平名白名单 +
    // 词法/realpath 双重包含校验 + ParsedDocument 登记先于读盘——vision/figureAssets.ts）
    const figureAssetMatch = /^\/([A-Z]\d{2,})\/figures\/([^/]+)$/.exec(rest);
    if (figureAssetMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const result = await resolveSourceFigureAsset({
        projects: stack.projects,
        documents: { load: (pid, sid) => stack.parsedDocuments.load(pid, sid) },
        projectId,
        sourceId: figureAssetMatch[1] ?? "",
        assetName: decodeURIComponent(figureAssetMatch[2] ?? ""),
      });
      if (!result.ok) {
        sendJson(res, result.failure.httpStatus, {
          error: { code: result.failure.code, message: result.failure.message },
        });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": result.asset.mimeType,
        "Content-Length": result.asset.byteLength,
        "Cache-Control": "private, max-age=3600",
      });
      res.end(result.asset.bytes);
      return true;
    }

    const itemMatch = /^\/([A-Z]\d{2,})$/.exec(rest);
    if (itemMatch) {
      const sourceId = itemMatch[1] ?? "";
      if (method === "GET") {
        const item = await stack.sources.getRequired(projectId, sourceId);
        sendJson(res, 200, { source: item });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const sourceRole = readSourceRole(body);
        const item = await stack.sources.update(projectId, sourceId, {
          ...(sourceRole !== undefined ? { sourceRole } : {}),
          ...(typeof body["preferred"] === "boolean" ? { preferred: body["preferred"] } : {}),
          metadata: readSourceMetadata(body),
          ...(readVersionType(body) !== undefined ? { versionType: readVersionType(body) } : {}),
        });
        sendJson(res, 200, { source: item });
        return true;
      }
      if (method === "DELETE") {
        // Evidence 引用保护：被 Evidence 引用的正式 Source 拒绝删除（409）
        await stack.sourceImport.removeSource(projectId, sourceId);
        // 检索索引失效（磁盘产物已由 SourceStore.remove 清理；这里同步进程内
        // 索引与 manifest，防幽灵命中——失效失败不回滚删除，只记日志）
        try {
          await stack.retrieval.invalidateSource(projectId, sourceId);
        } catch (error) {
          console.error(`[http] 文献 ${sourceId} 检索索引失效失败（不影响删除）:`, errorText(error));
        }
        sendJson(res, 200, { status: "deleted", sourceId });
        return true;
      }
      res.setHeader("Allow", "GET, PATCH, DELETE");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }

    const analyzeMatch = /^\/([A-Z]\d{2,})\/analyze$/.exec(rest);
    if (analyzeMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = analyzeMatch[1] ?? "";
      const body = await readOptionalJsonBody(req);
      const mode = body["mode"] === "multimodal" ? "multimodal" : "builtin";
      const path = await stack.sources.filePath(projectId, sourceId);
      const analysis =
        mode === "multimodal"
          ? await new AgentMultimodalAnalyzer({
              runtime: stack.runtime,
              agentId: stack.agentIds.researcher,
            }).analyzeReferencePaper({
              projectId,
              absolutePath: path,
            })
          : await stack.pdfAnalyzer.analyzeFile(path);
      const item = await stack.sources.getRequired(projectId, sourceId);
      const updated = await stack.sources.setAnalysis(projectId, sourceId, analysis, {
        ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
      });
      sendJson(res, 200, { source: updated });
      return true;
    }

    const enrichMatch = /^\/([A-Z]\d{2,})\/enrich$/.exec(rest);
    if (enrichMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const result = await stack.sourceImport.enrichMetadata(projectId, enrichMatch[1] ?? "");
      sendJson(res, 200, result);
      return true;
    }

    // ---- M10.1 ingestion：结构化解析 / 文档产物 / 结构化记录 / 事实确认 ----

    const ingestMatch = /^\/([A-Z]\d{2,})\/ingest$/.exec(rest);
    if (ingestMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const document = await stack.ingestion.ingest(projectId, ingestMatch[1] ?? "");
      sendJson(res, 200, { document: ingestionResponseOf(document, true) });
      return true;
    }

    const documentMatch = /^\/([A-Z]\d{2,})\/document$/.exec(rest);
    if (documentMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const sourceId = documentMatch[1] ?? "";
      const document = await stack.ingestion.getDocument(projectId, sourceId);
      if (document === null) {
        // 无产物 / 过期：如实告知（不伪造空文档）；触发解析走 POST /ingest
        sendJson(res, 200, {
          document: null,
          note: `文献 ${sourceId} 尚无有效结构化解析产物；POST /api/projects/${projectId}/sources/${sourceId}/ingest 触发解析`,
        });
        return true;
      }
      sendJson(res, 200, { document: ingestionResponseOf(document, url.searchParams.get("blocks") === "true") });
      return true;
    }

    const recordsMatch = /^\/([A-Z]\d{2,})\/records$/.exec(rest);
    if (recordsMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const sourceId = recordsMatch[1] ?? "";
      const rowFrom = readOptionalPositiveIntParam(url.searchParams.get("rowFrom"));
      const rowTo = readOptionalPositiveIntParam(url.searchParams.get("rowTo"));
      const sheet = url.searchParams.get("sheet") ?? undefined;
      const limitRaw = url.searchParams.get("limit");
      const result = await stack.ingestion.listRecords(projectId, sourceId, {
        ...(sheet !== undefined ? { sheet } : {}),
        ...(rowFrom !== undefined ? { rowFrom } : {}),
        ...(rowTo !== undefined ? { rowTo } : {}),
        ...(limitRaw !== null && Number.isInteger(Number(limitRaw)) && Number(limitRaw) > 0
          ? { limit: Number(limitRaw) }
          : {}),
      });
      sendJson(res, 200, {
        document: result.document,
        records: result.records,
      });
      return true;
    }

    const recordEvidenceMatch = /^\/([A-Z]\d{2,})\/records\/evidence$/.exec(rest);
    if (recordEvidenceMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = recordEvidenceMatch[1] ?? "";
      const body = await readJsonBody(req);
      const claim = readStringField(body, "claim");
      if (claim === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 claim");
      }
      // 寻址两态（M10.1.1）：path（JSON/YAML 结构化路径）或 row+column（表格）
      const path = readStringField(body, "path");
      const row = body["row"];
      const column = readStringField(body, "column");
      if (path === undefined) {
        if (typeof row !== "number" || !Number.isInteger(row) || row < 1) {
          throw new BusinessError(
            "INVALID_REQUEST",
            "请求体必须包含正整数字段 row + 字符串 column（表格行寻址）或字符串 path（结构化路径寻址）",
          );
        }
        if (column === undefined) {
          throw new BusinessError("INVALID_REQUEST", "row/column 寻址模式下 column 必填（表头名或列字母）");
        }
      }
      const result = await stack.ingestion.confirmRecordEvidence(projectId, sourceId, {
        ...(path !== undefined ? { path } : {}),
        ...(typeof row === "number" ? { row } : {}),
        ...(column !== undefined ? { column } : {}),
        claim,
        ...(typeof body["sheet"] === "string" && body["sheet"].trim() !== "" ? { sheet: body["sheet"] } : {}),
      });
      sendJson(res, 201, {
        evidence: result.evidence,
        record: {
          blockId: result.record.blockId,
          provenance: result.record.provenance,
        },
        cell: result.cell,
      });
      return true;
    }

    // ---- M10.2 vision：figure 视觉分析 / 状态 / 候选事实确认 ----

    const visionAnalyzeMatch = /^\/([A-Z]\d{2,})\/vision\/analyze$/.exec(rest);
    if (visionAnalyzeMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = visionAnalyzeMatch[1] ?? "";
      const body = await readOptionalJsonBody(req);
      const force = body["force"] === true;
      // 默认后台执行（逐图增量落盘，GET /vision 轮询进度）；?inline=true
      // 同步执行完再返回（小批量 / 测试 / smoke 用）
      if (url.searchParams.get("inline") === "true") {
        const result = await stack.vision.analyze(projectId, sourceId, { force });
        sendJson(res, 200, { vision: result.status, actions: result.actions });
        return true;
      }
      stack.vision.analyzeInBackground(projectId, sourceId, { force });
      sendJson(res, 200, {
        vision: await stack.vision.status(projectId, sourceId),
        mode: "background",
        note: `分析已后台触发；GET /api/projects/${projectId}/sources/${sourceId}/vision 轮询进度`,
      });
      return true;
    }

    const visionStatusMatch = /^\/([A-Z]\d{2,})\/vision$/.exec(rest);
    if (visionStatusMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const vision = await stack.vision.status(projectId, visionStatusMatch[1] ?? "", {
        includeFacts: url.searchParams.get("facts") === "true",
      });
      sendJson(res, 200, { vision });
      return true;
    }

    const visionFactEvidenceMatch = /^\/([A-Z]\d{2,})\/vision\/facts\/([A-Za-z0-9][A-Za-z0-9-]*)\/evidence$/.exec(rest);
    if (visionFactEvidenceMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = visionFactEvidenceMatch[1] ?? "";
      const factId = visionFactEvidenceMatch[2] ?? "";
      const body = await readJsonBody(req);
      const claim = readStringField(body, "claim");
      if (claim === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 claim");
      }
      const result = await stack.vision.confirmFactEvidence(projectId, sourceId, factId, { claim });
      sendJson(res, 201, {
        evidence: result.evidence,
        fact: result.fact,
        analysis: {
          analysisId: result.analysis.analysisId,
          figureBlockId: result.analysis.figureBlockId,
          model: result.analysis.model,
        },
      });
      return true;
    }

    // M7.2：全文解析手动触发 / 重试（单轮有界尝试；结局如实呈现不报错）
    const resolveFullTextMatch = /^\/([A-Z]\d{2,})\/resolve-fulltext$/.exec(rest);
    if (resolveFullTextMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = resolveFullTextMatch[1] ?? "";
      const result = await stack.sourceImport.tryResolveFullText(projectId, sourceId);
      if (result.outcome === "not_resolvable") {
        // 确定性不可解析（无 DOI/arXiv 身份）：请求永不成功 → 422（同 SOURCE_NOT_INDEXABLE 口径）
        throw new BusinessError(
          "FULLTEXT_NOT_RESOLVABLE",
          result.note ?? `文献 ${sourceId} 缺少可自动解析全文的身份（DOI / arXiv）`,
        );
      }
      sendJson(res, 200, {
        source: result.source,
        outcome: result.outcome,
        ...(result.note !== undefined ? { note: result.note } : {}),
      });
      return true;
    }

    // M9.3：批量全文解析（有界并发逐条走 tryResolveFullText；partial success 汇总）
    if (rest === "/resolve-fulltext") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const sourceIds = readBatchSourceIds(body);
      const result = await stack.sourceImport.resolveFullTextBatch(projectId, sourceIds);
      sendJson(res, 200, result);
      return true;
    }

    // M9.3：手动上传 PDF 补挂（自动解析失败的人工 fallback；不创建 Evidence）
    const attachFullTextMatch = /^\/([A-Z]\d{2,})\/fulltext$/.exec(rest);
    if (attachFullTextMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const sourceId = attachFullTextMatch[1] ?? "";
      const { fileName, content } = await readUploadBody(req, MAX_SOURCE_UPLOAD_BODY_BYTES);
      const result = await stack.sourceImport.attachManualFullText(projectId, sourceId, {
        fileName,
        content,
      });
      sendJson(res, 200, {
        source: result.source,
        outcome: result.outcome,
        ...(result.note !== undefined ? { note: result.note } : {}),
      });
      return true;
    }

    const linkMatch = /^\/([A-Z]\d{2,})\/link$/.exec(rest);
    if (linkMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const targetSourceId = readStringField(body, "targetSourceId");
      if (targetSourceId === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 targetSourceId");
      }
      const result = await stack.sourceImport.linkSources(
        projectId,
        linkMatch[1] ?? "",
        targetSourceId,
        {
          ...(readVersionType(body) !== undefined ? { versionType: readVersionType(body) } : {}),
          ...(readTargetVersionType(body) !== undefined
            ? { targetVersionType: readTargetVersionType(body) }
            : {}),
        },
      );
      sendJson(res, 200, result);
      return true;
    }
    return false;
  }

  // ---- visual-reviews（M12.2 B3：多模态视觉评审——确定性六项恒运行 + vision 四项按 capability 降级）----
  if (resource === "visual-reviews") {
    await stack.projects.getRequired(projectId);
    if (rest === "/latest") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      // 从未运行 → {report:null}（前端以 null 区分「尚未运行」，非 404）
      const report = await stack.visualReview.latestVisualReview(projectId);
      sendJson(res, 200, { report });
      return true;
    }
    if (rest === "/run") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const result = await stack.visualReview.runForProject(projectId);
      sendJson(res, 200, { report: result });
      return true;
    }
    return false;
  }

  // ---- figures（M12 Batch 3 C4：学术图表产品 API + B4 生成图资产服务）----
  if (resource === "figures") {
    // B4 资产路由（figs/generated/<figId>.pdf——manifest 登记先于读盘）
    const generatedMatch = /^\/generated\/([^/]+)$/.exec(rest);
    if (generatedMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const store = new FigureStore(
        join(stack.projects.manuscriptDir(projectId), "figs", "generated"),
      );
      const result = await resolveGeneratedFigureAsset({
        projects: stack.projects,
        projectId,
        fileName: decodeURIComponent(generatedMatch[1] ?? ""),
        registry: {
          listFigIds: async () => {
            try {
              return (await store.list()).map((record) => record.figId);
            } catch {
              return []; // manifest 损坏按无登记处理（stale_asset 如实返回）
            }
          },
        },
      });
      if (!result.ok) {
        sendJson(res, result.failure.httpStatus, {
          error: { code: result.failure.code, message: result.failure.message },
        });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": result.asset.mimeType,
        "Content-Length": result.asset.byteLength,
        "Cache-Control": "private, max-age=3600",
      });
      res.end(result.asset.bytes);
      return true;
    }

    // ---- C4 产品 API（全部零 LLM；spec/caption 校验 + 编译 + 插入）----
    const figures = stack.figures;
    if (rest === "") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      await stack.projects.getRequired(projectId);
      sendJson(res, 200, { figures: await figures.list(projectId) });
      return true;
    }
    if (rest === "/datasets") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      sendJson(res, 200, { datasets: await figures.listDatasets(projectId) });
      return true;
    }
    const datasetMatch = /^\/datasets\/([^/]+)\/([^/]+)$/.exec(rest);
    if (datasetMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const dataset = await figures.getDataset(
        projectId,
        decodeURIComponent(datasetMatch[1] ?? ""),
        decodeURIComponent(datasetMatch[2] ?? ""),
      );
      sendJson(res, 200, { dataset });
      return true;
    }
    if (rest === "/validate") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const { kind, spec } = await readFigureSpecBody(req);
      const result = await figures.validate(projectId, kind, spec);
      sendJson(res, 200, { result });
      return true;
    }
    if (rest === "/generate") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const { kind, spec } = await readFigureSpecBody(req);
      const result = await figures.generate(projectId, kind, spec);
      sendJson(res, 200, { figure: result });
      return true;
    }
    if (rest === "/insert") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const params = await readFigureInsertBody(req);
      const result = await figures.insert(projectId, params);
      sendJson(res, 200, { insertion: result });
      return true;
    }
    const figureMatch = /^\/(fig-[0-9a-f]{12,64})$/.exec(rest);
    if (figureMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const figure = await figures.get(projectId, figureMatch[1] ?? "");
      sendJson(res, 200, { figure });
      return true;
    }
    return false;
  }

  // ---- target（M12.1 A5–A8：Target Publication Intelligence——benchmark 冻结 / profile / readiness；advisory）----
  if (resource === "target") {
    await stack.projects.getRequired(projectId);
    const targets = stack.targets;
    if (rest === "/benchmark") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      // 未冻结 → {benchmark:null}（前端区分「尚未发现」；损坏 → TARGET_BENCHMARK_CORRUPTED 500）
      sendJson(res, 200, { benchmark: await targets.benchmark.get(projectId) });
      return true;
    }
    if (rest === "/benchmark/discover" || rest === "/benchmark/refresh") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const targetCount = readTargetCount(body);
      const project = await stack.projects.getRequired(projectId);
      const target = benchmarkTargetSpecOf(project);
      const input = { target, ...(targetCount !== undefined ? { targetCount } : {}) };
      if (rest === "/benchmark/discover") {
        const result = await targets.discovery.discoverAndFreeze(projectId, input);
        sendJson(res, 200, {
          revision: result.artifact.revision,
          papers: effectiveBenchmarkPapers(result.artifact.papers),
          savedSourceIds: result.savedSourceIds.length,
          venueDegraded: result.discovery.venueDegraded,
          sufficiency: result.selection.selection.sufficiency,
          requiresAttention: result.selection.selection.requiresAttention,
          alreadyFrozen: result.alreadyFrozen,
        });
        return true;
      }
      const result = await targets.discovery.rediscoverAndRefresh(projectId, input);
      sendJson(res, 200, { benchmark: result.artifact, changed: result.changed });
      return true;
    }
    if (rest === "/benchmark/papers") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const sourceId = readStringField(body, "sourceId");
      if (sourceId === undefined) {
        sendJson(res, 400, { status: "error", error: { code: "INVALID_REQUEST", message: "请求体必须包含非空字符串字段 sourceId" } });
        return true;
      }
      const benchmark = await targets.benchmark.addPaper(projectId, {
        sourceId,
        ...(Number.isFinite(body["citationCount"] as number) ? { citationCount: body["citationCount"] as number } : {}),
        ...(readStringField(body, "venueRaw") !== undefined ? { venueRaw: readStringField(body, "venueRaw") } : {}),
        ...(readStringField(body, "inclusionReason") !== undefined ? { inclusionReason: readStringField(body, "inclusionReason") } : {}),
      });
      sendJson(res, 200, { benchmark });
      return true;
    }
    const excludeMatch = /^\/benchmark\/papers\/([A-Za-z0-9][A-Za-z0-9._-]*)\/exclude$/.exec(rest);
    if (excludeMatch) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const reason = readStringField(body, "reason");
      const benchmark = await targets.benchmark.exclude(projectId, excludeMatch[1] ?? "", reason ?? "");
      sendJson(res, 200, { benchmark });
      return true;
    }
    if (rest === "/benchmark/confirm") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { benchmark: await targets.benchmark.confirm(projectId) });
      return true;
    }
    if (rest === "/profile") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const envelope = await targets.profile.get(projectId);
      if (envelope === null) {
        sendJson(res, 200, { profile: null, fresh: null });
        return true;
      }
      sendJson(res, 200, {
        profile: envelope.profile,
        fresh: envelope.fresh,
        ...(envelope.staleReason !== undefined ? { staleReason: envelope.staleReason } : {}),
      });
      return true;
    }
    if (rest === "/profile/regenerate") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const { profile } = await targets.profile.ensureCurrent(projectId);
      sendJson(res, 200, { profile });
      return true;
    }
    if (rest === "/readiness") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      sendJson(res, 200, { readiness: await targets.gap.get(projectId) });
      return true;
    }
    if (rest === "/readiness/evaluate") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { readiness: await targets.gap.evaluate(projectId) });
      return true;
    }
    // ---- M15 TJA：目标期刊评估（官方规则 profile × 分层 QualityReport；不产生任何 gate / passed）----
    //   GET  /target/journal-profiles                         → { profiles }（内置 profile + 本项目来源复核状态）
    //   POST /target/journal-profiles/:journalId/refresh      → 在线原句回放（只读公开官方页面）
    //   GET  /target/journal-assessment                       → { assessment | null }
    //   POST /target/journal-assessment                       → 生成评估（body: journalId|name|issn, articleType, includeModelReview?）
    //   POST /target/journal-assessment/revision-instructions → 逐条把可改写条目转入修改意见队列（body: assessmentId, criterionIds）
    if (rest === "/journal-profiles") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      sendJson(res, 200, { profiles: await targets.journal.listProfiles(projectId) });
      return true;
    }
    const journalRefreshMatch = rest.match(/^\/journal-profiles\/([a-z0-9-]{1,40})\/refresh$/);
    if (journalRefreshMatch !== null) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, await targets.journal.refreshProfile(projectId, journalRefreshMatch[1]!));
      return true;
    }
    if (rest === "/journal-assessment") {
      if (method === "GET") {
        sendJson(res, 200, { assessment: await targets.journal.get(projectId) });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const articleType = readStringField(body, "articleType");
        if (articleType === undefined) {
          throw new BusinessError("INVALID_REQUEST", "请求体必须包含 articleType");
        }
        const journalId = readStringField(body, "journalId");
        const name = readStringField(body, "name");
        const issn = readStringField(body, "issn");
        const includeModelReview = body["includeModelReview"] === true;
        // 未显式指定期刊 → 沿用项目发表目标中的期刊（已核验 profile 身份优先；自填名称按名称查找，查不到如实 UNVERIFIED）
        const projectTarget = journalId === undefined && name === undefined && issn === undefined
          ? (await stack.projects.getRequired(projectId)).publicationTarget
          : undefined;
        const assessment = await targets.journal.evaluate(projectId, {
          articleType: articleType as never,
          ...(journalId !== undefined ? { journalId } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(issn !== undefined ? { issn } : {}),
          ...(projectTarget?.targetJournalId !== undefined ? { journalId: projectTarget.targetJournalId } : {}),
          ...(projectTarget?.customJournalName !== undefined ? { name: projectTarget.customJournalName } : {}),
          includeModelReview,
        });
        sendJson(res, 200, { assessment });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method);
      return true;
    }
    if (rest === "/journal-assessment/revision-instructions") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const assessmentId = readStringField(body, "assessmentId");
      const criterionIds = readStringArrayField(body, "criterionIds");
      if (assessmentId === undefined || criterionIds === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含 assessmentId 与 criterionIds");
      }
      const result = await targets.journal.convertToRevision(projectId, { assessmentId, criterionIds });
      sendJson(res, 200, { ...result, instructions: await stack.externalInstructions.load(projectId) });
      return true;
    }
    // ---- M15.9 · G1：官方投稿要求工件 + 确定性符合度（advisory，零 gate 接线）----
    if (rest === "/guideline") {
      if (method === "GET") {
        sendJson(res, 200, { guideline: await targets.guideline.get(projectId) });
        return true;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const artifact = body["guideline"];
        if (typeof artifact !== "object" || artifact === null) {
          sendJson(res, 400, { status: "error", error: { code: "INVALID_REQUEST", message: "请求体必须包含 guideline 工件对象" } });
          return true;
        }
        sendJson(res, 200, { guideline: await targets.guideline.import_(projectId, artifact as never) });
        return true;
      }
      sendMethodNotAllowed(res, "GET, PUT", method);
      return true;
    }
    if (rest === "/guideline/compliance") {
      if (method === "GET") {
        sendJson(res, 200, { compliance: await targets.guideline.getReport(projectId) });
        return true;
      }
      if (method === "POST") {
        sendJson(res, 200, { compliance: await targets.guideline.evaluate(projectId) });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method);
      return true;
    }
    // ---- M15.9 · G2：期刊级 evidence-grounded rubric（模型 advisory；显式调用，不进自动 workflow）----
    if (rest === "/rubric") {
      if (method === "GET") {
        sendJson(res, 200, { rubric: await targets.rubric.get(projectId) });
        return true;
      }
      if (method === "POST") {
        const body = await readOptionalJsonBody(req);
        const guideline = await targets.guideline.getRequired(projectId);
        const rubric = await targets.rubric.evaluate(projectId, guideline, {
          ...(body !== null && body["omitBenchmarkBands"] === true ? { omitBenchmarkBands: true } : {}),
        });
        sendJson(res, 200, { rubric });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method);
      return true;
    }
    // ---- M15.16 · P0-A：贡献证据审计（实验性；feature flag off → enabled:false / 403 fail-closed）----
    if (rest === "/evidence-audit") {
      if (method === "GET") {
        if (targets.evidenceAudit === null) {
          sendJson(res, 200, { enabled: false, audit: null });
          return true;
        }
        sendJson(res, 200, { enabled: true, audit: await targets.evidenceAudit.get(projectId) });
        return true;
      }
      if (method === "POST") {
        if (targets.evidenceAudit === null) {
          sendJson(res, 403, {
            status: "error",
            error: {
              code: "TARGET_EVIDENCE_AUDIT_DISABLED",
              message:
                "证据审计（实验性）未启用：设置 PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED=true 后重启服务（默认关闭——不影响任何既有审阅/目标参照/质量门路径）",
            },
          });
          return true;
        }
        // venueId 取已冻结官方指南工件（未导入 → 不带 venue 语境执行，工件 venueId 缺省）
        const guideline = await targets.guideline.get(projectId);
        const audit = await targets.evidenceAudit.evaluate(projectId, {
          ...(guideline !== null ? { venueId: guideline.venueId } : {}),
        });
        sendJson(res, 200, { enabled: true, audit });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method);
      return true;
    }
    // ---- M15.17：审计差距 → 修订计划（flag off → enabled:false / 403，同 evidence-audit fail-closed）----
    if (rest === "/evidence-audit/revision-plan") {
      if (method === "GET") {
        if (targets.evidenceAudit === null || targets.auditRevision === null) {
          sendJson(res, 200, { enabled: false, plan: null, report: null });
          return true;
        }
        const plan = await targets.auditRevision.getPlan(projectId);
        const report = await targets.auditRevision.getReport(projectId);
        sendJson(res, 200, { enabled: true, plan, report });
        return true;
      }
      if (method === "POST") {
        if (targets.evidenceAudit === null || targets.auditRevision === null) {
          sendJson(res, 403, {
            status: "error",
            error: {
              code: "TARGET_EVIDENCE_AUDIT_DISABLED",
              message:
                "证据审计（实验性）未启用：设置 PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED=true 后重启服务（默认关闭——审计修订计划入口随之关闭）",
            },
          });
          return true;
        }
        const plan = await targets.auditRevision.generatePlan(projectId);
        sendJson(res, 200, { enabled: true, plan });
        return true;
      }
      sendMethodNotAllowed(res, "GET, POST", method);
      return true;
    }
    if (rest === "/evidence-audit/revision-plan/decide") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      if (targets.evidenceAudit === null || targets.auditRevision === null) {
        sendJson(res, 403, {
          status: "error",
          error: {
            code: "TARGET_EVIDENCE_AUDIT_DISABLED",
            message: "证据审计（实验性）未启用：审计修订决策入口关闭（PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED）",
          },
        });
        return true;
      }
      const body = await readJsonBody(req);
      const decisions = body["decisions"];
      if (!Array.isArray(decisions) || decisions.length === 0) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空 decisions 数组（[{itemId, decision:\"approve\"|\"reject\"}]）");
      }
      for (const entry of decisions) {
        if (
          typeof entry !== "object" ||
          entry === null ||
          typeof (entry as Record<string, unknown>)["itemId"] !== "string" ||
          typeof (entry as Record<string, unknown>)["decision"] !== "string"
        ) {
          throw new BusinessError("INVALID_REQUEST", "decisions 条目必须为 {itemId: string, decision: \"approve\"|\"reject\"}");
        }
      }
      const plan = await targets.auditRevision.decide(projectId, {
        decisions: decisions as Array<{ itemId: string; decision: "approve" | "reject" }>,
      });
      sendJson(res, 200, { enabled: true, plan });
      return true;
    }
    if (rest === "/evidence-audit/revision-plan/reassess") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      if (targets.evidenceAudit === null || targets.auditRevision === null) {
        sendJson(res, 403, {
          status: "error",
          error: {
            code: "TARGET_EVIDENCE_AUDIT_DISABLED",
            message: "证据审计（实验性）未启用：审计闭环复评入口关闭（PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED）",
          },
        });
        return true;
      }
      const report = await targets.auditRevision.reassess(projectId);
      sendJson(res, 200, { enabled: true, report });
      return true;
    }
    // ---- M15.18：目标期刊投稿准备度报告（既有工件确定性汇总，零模型；flag off → enabled:false / 403）----
    if (rest === "/submission-readiness" || rest === "/submission-readiness.md") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      if (targets.evidenceAudit === null || targets.auditRevision === null) {
        if (rest === "/submission-readiness") {
          sendJson(res, 200, { enabled: false, report: null });
        } else {
          sendJson(res, 403, {
            status: "error",
            error: { code: "TARGET_EVIDENCE_AUDIT_DISABLED", message: "证据审计（实验性）未启用：投稿准备度报告入口关闭（PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED）" },
          });
        }
        return true;
      }
      const [guideline, compliance, profile, readiness, benchmark, audit, plan, closure, manuscriptRevision] = await Promise.all([
        targets.guideline.get(projectId),
        targets.guideline.getReport(projectId),
        targets.profile.get(projectId),
        targets.gap.get(projectId),
        targets.benchmark.get(projectId),
        targets.evidenceAudit.get(projectId),
        targets.auditRevision.getPlan(projectId),
        targets.auditRevision.getReport(projectId),
        stack.revisions.currentRevision(projectId).catch(() => null),
      ]);
      const report = buildSubmissionReadinessReport({
        projectId,
        now: new Date(),
        manuscriptRevision,
        guideline,
        compliance,
        profile,
        readiness,
        ...(benchmark?.selection !== undefined ? { benchmarkSufficiency: benchmark.selection.sufficiency } : {}),
        ...(benchmark !== null ? { benchmarkSize: effectiveBenchmarkPapers(benchmark.papers) } : {}),
        audit,
        plan,
        closure,
      });
      const markdown = renderSubmissionReadinessMarkdown(report);
      if (rest === "/submission-readiness") {
        sendJson(res, 200, { enabled: true, report, markdown });
        return true;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", contentDisposition(`submission-readiness-${projectId}-r${manuscriptRevision ?? 0}.md`));
      res.end(markdown);
      return true;
    }
    return false;
  }

  // ---- research（M6.3：Research Discovery——project-scoped 学术 / Web 检索 + 显式候选保存）----
  if (resource === "research") {
    await stack.projects.getRequired(projectId);
    // ---- /plan/execute（M8.2：执行 approved 计划——planned query 逐一检索并回填）----
    if (rest === "/plan/execute") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const result = await stack.planExecution.execute(projectId);
      sendJson(res, 200, {
        executionId: result.executionId,
        totalQueries: result.totalQueries,
        executedQueries: result.executedQueries,
        failedQueries: result.failedQueries,
        plan: result.plan,
      });
      return true;
    }
    // ---- /plan/approve（M8.2：批准计划 draft → approved，显式 HITL 动作）----
    if (rest === "/plan/approve") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const plan = await stack.planExecution.approve(projectId);
      sendJson(res, 200, { plan });
      return true;
    }
    // ---- /plans（M8.3.1：列出全部迭代轮次——计划链 plans + activePlanId）----
    if (rest === "/plans") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const chain = await stack.planIteration.list(projectId);
      sendJson(res, 200, { plans: chain.plans, activePlanId: chain.activePlanId ?? null });
      return true;
    }
    // ---- /execution-history（M8.5：计划执行审计——executionHistory 只读视图：
    //      每条 query 的执行时间 / provider 参与 / 结果数 / 失败原因 / 结果标识符）----
    if (rest === "/execution-history") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const artifact = await readResearchArtifact(stack.projects, projectId);
      sendJson(res, 200, { executionHistory: artifact?.executionHistory ?? [] });
      return true;
    }
    // ---- /execution-results/save-candidates（M9.1：执行结果快照 → 候选的显式
    //      HITL 保存——从 execution artifact 按 executionId + queryId 定位 entry，
    //      把选中快照下标经 Discovery 单一写入口径落 CandidateStore。
    //      快照本身永不自动成为候选；M8.5 及更早的 entry 无 resultSnapshot → 409）----
    if (rest === "/execution-results/save-candidates") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const executionId = readStringField(body, "executionId");
      if (executionId === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 executionId");
      }
      const queryId = readStringField(body, "queryId");
      if (queryId === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 queryId");
      }
      const saveAsCandidates = readSaveIndexes(body);
      if (saveAsCandidates === undefined) {
        throw new BusinessError(
          "INVALID_REQUEST",
          "请求体必须包含非空整数数组字段 saveAsCandidates（快照下标，从 0 起）",
        );
      }
      const artifact = await readResearchArtifact(stack.projects, projectId);
      const entry = (artifact?.executionHistory ?? []).find(
        (candidate) => candidate.executionId === executionId && candidate.queryId === queryId,
      );
      if (entry === undefined) {
        throw new BusinessError(
          "EXECUTION_ENTRY_NOT_FOUND",
          `执行记录不存在：executionId=${executionId} queryId=${queryId}`,
        );
      }
      if (
        entry.status !== "executed" ||
        entry.resultSnapshot === undefined ||
        entry.resultSnapshot.length === 0
      ) {
        throw new BusinessError(
          "EXECUTION_RESULTS_UNAVAILABLE",
          entry.status === "failed"
            ? `该执行记录失败（${entry.error ?? "未知原因"}），没有可保存的结果；失败条目保持计划中可重试`
            : "该执行记录没有可保存的结果快照（M8.5 及更早的执行记录只留存标识符投影；请用 Discovery 检索面板重新检索后保存）",
        );
      }
      const result =
        entry.kind === "academic"
          ? await stack.discovery.saveAcademicSnapshotCandidates(
              projectId,
              entry.query,
              entry.resultSnapshot.filter(
                (snapshot): snapshot is PlanExecutionAcademicResultSnapshot =>
                  snapshot.kind === "academic",
              ),
              saveAsCandidates,
              requirementIdOfQuery(artifact, entry.queryId, entry.planId),
            )
          : await stack.discovery.saveWebSnapshotCandidates(
              projectId,
              entry.query,
              entry.resultSnapshot.filter(
                (snapshot): snapshot is PlanExecutionWebResultSnapshot => snapshot.kind === "web",
              ),
              saveAsCandidates,
              requirementIdOfQuery(artifact, entry.queryId, entry.planId),
            );
      sendJson(res, 200, { saved: result.saved, mergedExisting: result.mergedExisting });
      return true;
    }
    // ---- /coverage · /coverage/analyze（M8.3.2：Research Coverage Analyzer——
    //      只读派生视图：GET 即时重算当前活动计划覆盖；POST 同规则 + 无计划 404）----
    if (rest === "/coverage" || rest === "/coverage/analyze") {
      const isAnalyze = rest === "/coverage/analyze";
      if (method !== (isAnalyze ? "POST" : "GET")) {
        sendMethodNotAllowed(res, isAnalyze ? "POST" : "GET", method);
        return true;
      }
      const coverage = isAnalyze
        ? await stack.coverage.analyze(projectId)
        : await stack.coverage.get(projectId);
      sendJson(res, 200, { coverage });
      return true;
    }
    // ---- /gaps（M8.3.3：当前活动计划的缺口清单——覆盖派生 + HITL 决策覆盖）----
    if (rest === "/gaps") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const result = await stack.gaps.list(projectId);
      sendJson(res, 200, { planId: result.planId, gaps: result.gaps });
      return true;
    }
    // ---- /gaps/:gapId/{accept|reject|derive}（M8.3.3：缺口 HITL——
    //      分析器只产生 proposed；accept/reject 是显式用户决策；derive 只对
    //      accepted 缺口开放并复用 M8.3.1 计划派生逻辑）----
    const gapMatch = /^\/gaps\/([a-z0-9][a-z0-9-]{0,63})\/(accept|reject|derive)$/.exec(rest);
    if (gapMatch !== null) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const gapId = gapMatch[1] ?? "";
      if (gapMatch[2] === "derive") {
        // 请求体全部可选（query modifications：questions / queries 覆盖缺口默认）
        const body = await readOptionalJsonBody(req);
        const plan = await stack.gaps.derive(projectId, gapId, body);
        sendJson(res, 200, { plan });
        return true;
      }
      const gap =
        gapMatch[2] === "accept"
          ? await stack.gaps.accept(projectId, gapId)
          : await stack.gaps.reject(projectId, gapId);
      sendJson(res, 200, { gap });
      return true;
    }
    // ---- /loop · /loop/{start,resume,cancel,plan/approve,derive-next}（M8.4：
    //      Controlled Multi-round Research Executor——纯状态编排层，检索 / 覆盖 /
    //      缺口 / 派生全部委托既有服务；HITL 断点停等用户：批准不自动、缺口
    //      决策不自动、派生后不自动执行）----
    if (rest === "/loop") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      sendJson(res, 200, { loop: await stack.loop.get(projectId) });
      return true;
    }
    if (rest === "/loop/start") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { loop: await stack.loop.start(projectId) });
      return true;
    }
    if (rest === "/loop/resume") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { loop: await stack.loop.resume(projectId) });
      return true;
    }
    if (rest === "/loop/cancel") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { loop: await stack.loop.cancel(projectId) });
      return true;
    }
    if (rest === "/loop/plan/approve") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      sendJson(res, 200, { loop: await stack.loop.approvePlan(projectId) });
      return true;
    }
    if (rest === "/loop/derive-next") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      // 请求体全部可选：gapId（多 accepted 缺口时必填）+ questions / queries
      // （透传 M8.3.3 缺口派生的检索改写入口）
      const body = await readOptionalJsonBody(req);
      const { loop, plan } = await stack.loop.deriveNextPlan(projectId, body);
      sendJson(res, 200, { loop, plan });
      return true;
    }
    // ---- /loop-policy（M8.3.3：受控研究循环边界规则——M8.4 起被循环真实消费）----
    if (rest === "/loop-policy") {
      if (method === "GET") {
        sendJson(res, 200, { loopPolicy: await getResearchLoopPolicy(stack.projects, projectId) });
        return true;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const loopPolicy = await updateResearchLoopPolicy(stack.projects, projectId, body);
        sendJson(res, 200, { loopPolicy });
        return true;
      }
      sendMethodNotAllowed(res, "GET, PUT", method);
      return true;
    }
    // ---- /plan/:planId/derive · /plan/:planId/activate（M8.3.1：派生下一轮 / 切换活动计划）----
    const planIterationMatch = /^\/plan\/([a-z0-9][a-z0-9-]{0,63})\/(derive|activate)$/.exec(rest);
    if (planIterationMatch !== null) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const planId = planIterationMatch[1] ?? "";
      if (planIterationMatch[2] === "derive") {
        // 请求体全部可选（缺省整拷来源计划）；空体 / 空 JSON 均合法
        const body = await readOptionalJsonBody(req);
        const plan = await stack.planIteration.derive(projectId, planId, body);
        sendJson(res, 200, { plan });
        return true;
      }
      const plan = await stack.planIteration.activate(projectId, planId);
      sendJson(res, 200, { plan });
      return true;
    }
    // ---- /plan（M8.1：Research Plan 一等产物——读取 / 编辑调研产出的检索计划）----
    if (rest === "/plan") {
      if (method === "GET") {
        const artifact = await readResearchArtifact(stack.projects, projectId);
        sendJson(res, 200, { plan: artifact?.plan ?? null });
        return true;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const plan = await updateResearchPlan(stack.projects, projectId, body);
        sendJson(res, 200, { plan });
        return true;
      }
      sendMethodNotAllowed(res, "GET, PUT", method);
      return true;
    }
    // ---- /requirements/supply-query（M9.9 Phase 3：缺口驱动的供给检索——只把
    // 补充查询追加进活动计划（可审计），不执行；执行走既有批准 → 执行链路。
    // covered 需求拒绝（缺口驱动纪律），waived / 重复 / 状态守卫在领域函数内。
    if (rest === "/requirements/supply-query") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const requirementId =
        typeof body["requirementId"] === "string" ? body["requirementId"].trim() : "";
      if (requirementId === "") {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 requirementId");
      }
      const coverage = await stack.coverage.get(projectId);
      const entry = coverage?.requirementCoverage.find(
        (item) => item.requirementId === requirementId,
      );
      if (entry !== undefined && entry.coverage === "covered") {
        throw new BusinessError(
          "INVALID_REQUEST",
          `需求 ${requirementId} 已覆盖（covered，${entry.evidenceCount} 条已核验证据 / ${entry.promotedCount} 条入库文献），无需补充检索`,
        );
      }
      const result = await supplyRequirementQuery(
        stack.projects,
        projectId,
        body,
        entry?.coverage ?? "missing",
      );
      sendJson(res, 200, { plan: result.plan, query: result.query });
      return true;
    }
    if (rest === "/academic-search" || rest === "/web-search") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const query = readStringField(body, "query");
      if (query === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 query");
      }
      const limit = readSearchLimit(body);
      const saveAsCandidates = readSaveIndexes(body);
      const options = {
        limit,
        ...readYearRange(body),
        ...(body["openAccessOnly"] === true ? { openAccessOnly: true } : {}),
      };
      if (rest === "/academic-search") {
        const response = await stack.discovery.academicSearch(query, options);
        const saved =
          saveAsCandidates !== undefined
            ? await stack.discovery.saveAcademicCandidates(
                projectId,
                query,
                response.results,
                saveAsCandidates,
              )
            : undefined;
        sendJson(res, 200, {
          status: response.status,
          results: response.results,
          diagnostics: response.diagnostics,
          ...(saved !== undefined ? { saved } : {}),
        });
        return true;
      }
      const response = await stack.discovery.webSearch(query, { limit });
      const saved =
        saveAsCandidates !== undefined
          ? await stack.discovery.saveWebCandidates(projectId, query, response.results, saveAsCandidates)
          : undefined;
      sendJson(res, 200, {
        status: response.status,
        results: response.results,
        diagnostics: response.diagnostics,
        ...(saved !== undefined ? { saved } : {}),
      });
      return true;
    }
    return false;
  }

  // ---- survey（M11.1.1：Survey Matrix——Literature → per-paper 结构化理解；
  //      Research 阶段派生产物，≠ Verified Evidence）----
  if (resource === "survey") {
    await stack.projects.getRequired(projectId);
    // M11.3（Phase C）：GET /survey/corpus——研究语料快照（未冻结 → null）
    if (rest === "/corpus") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const snapshot = await stack.corpus.get(projectId);
      sendJson(res, 200, { snapshot });
      return true;
    }
    // M11.3（Phase C）：POST /survey/corpus/refresh——显式补齐缺失全文
    // （resume 的对立面：补齐 → corpus revision+1 + matrix 可升级条目失效，
    // 后续 matrix/synthesis/outline 按 staleness 链重算；普通 resume 不漂移）
    if (rest === "/corpus/refresh") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const outcome = await stack.corpus.refresh(projectId);
      sendJson(res, 200, { outcome });
      return true;
    }
    // M15.8.5：GET /survey/corpus/availability——零模型可用性报告（升级候选 /
    // 下游新鲜度 / Author Decision 项；downloadedFile ≠ parsedUsable ≠ fulltextBasis）
    if (rest === "/corpus/availability") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const availability = await stack.corpusUpgrade.availability(projectId);
      sendJson(res, 200, { availability });
      return true;
    }
    // M15.8.5：POST /survey/corpus/upgrade——显式 / 受控研究语料升级
    // （scoped refresh → 增量 matrix 重建 → synthesis → outline；与活跃 run
    // 互斥；body.sourceIds 可选 = 有界升级目标集；模型调用走正规账本）
    if (rest === "/corpus/upgrade") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      let sourceIds: string[] | undefined;
      const body = await readOptionalJsonBody(req);
      const ids = body["sourceIds"];
      if (ids !== undefined) {
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
          sendJson(res, 400, { status: "error", error: { code: "INVALID_REQUEST", message: "sourceIds 必须是 string[]（不指定则升级全部可升级源）" } });
          return true;
        }
        sourceIds = ids as string[];
      }
      const outcome = await stack.corpusUpgrade.upgrade(projectId, {
        ...(sourceIds !== undefined ? { sourceIds } : {}),
      });
      sendJson(res, 200, { outcome });
      return true;
    }
    // GET /survey/matrix：读取矩阵（未构建 → matrix:null，与「损坏」区分）
    if (rest === "/matrix") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const matrix = await stack.survey.getMatrix(projectId);
      sendJson(res, 200, { matrix });
      return true;
    }
    // POST /survey/matrix/build：构建 / 增量构建（单篇失败是数据不是异常）
    if (rest === "/matrix/build") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const sourceIds = readOptionalSourceIds(body);
      const taxonomy = readSurveyTaxonomy(body);
      const result = await stack.survey.buildMatrix(projectId, {
        ...(sourceIds !== undefined ? { sourceIds } : {}),
        ...(taxonomy !== undefined ? { taxonomy } : {}),
        ...(body["force"] === true ? { force: true } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }
    // PUT /survey/matrix/:entryId：HITL 修正单条（taxonomy / interpretation / 确认）
    const surveyEntryMatch = /^\/matrix\/(M-S\d{2,})$/.exec(rest);
    if (surveyEntryMatch) {
      if (method !== "PUT") {
        sendMethodNotAllowed(res, "PUT", method);
        return true;
      }
      const entryId = surveyEntryMatch[1] ?? "";
      const body = await readJsonBody(req);
      const entry = await stack.survey.updateEntry(projectId, entryId, readSurveyEntryPatch(body));
      sendJson(res, 200, { entry });
      return true;
    }
    // GET /survey/synthesis：读取综合产物（未构建 → synthesis:null，与「损坏」区分）
    if (rest === "/synthesis") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const synthesis = await stack.synthesis.getSynthesis(projectId);
      sendJson(res, 200, { synthesis });
      return true;
    }
    // POST /survey/synthesis/build：全量重建（Matrix 指纹未变且非 force 时复用）
    if (rest === "/synthesis/build") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const kinds = readSynthesisKinds(body);
      const result = await stack.synthesis.buildSynthesis(projectId, {
        ...(kinds !== undefined ? { kinds } : {}),
        ...(body["force"] === true ? { force: true } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }
    // POST /survey/outline/build：Synthesis → Survey Outline（M11.1.3；落盘
    // manuscript/outline.json——读取走既有 GET /:id/manuscript 的 outline 字段）
    if (rest === "/outline/build") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const feedback =
        typeof body["feedback"] === "string" && body["feedback"].trim() !== ""
          ? body["feedback"].trim()
          : undefined;
      const result = await stack.surveyOutline.buildSurveyOutline(projectId, {
        ...(feedback !== undefined ? { feedback } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }
    return false;
  }

  // ---- retrieval（M6.4：Project RAG——项目级 hybrid 检索 / 重建 / 状态）----
  if (resource === "retrieval") {
    await stack.projects.getRequired(projectId);
    if (rest === "/search") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const query = readStringField(body, "query");
      if (query === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 query");
      }
      const filter = readRetrievalFilter(body);
      const mode = body["mode"] === "lexical" || body["mode"] === "hybrid" || body["mode"] === "auto"
        ? (body["mode"] as "lexical" | "hybrid" | "auto")
        : undefined;
      const result = await stack.retrieval.search(projectId, query, {
        ...(readRetrievalTopK(body) !== undefined ? { topK: readRetrievalTopK(body) } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(mode !== undefined ? { mode } : {}),
      });
      const budgetTokens = readBudgetTokens(body);
      const packed =
        budgetTokens !== undefined
          ? packRetrievalContext(result.results, {
              budgetTokens,
              sourceScoped: filter?.sourceIds !== undefined,
            })
          : undefined;
      sendJson(res, 200, {
        mode: result.mode,
        query: result.query,
        results: result.results,
        diagnostics: result.diagnostics,
        ...(packed !== undefined
          ? {
              packed: {
                text: packed.text,
                usedTokens: packed.usedTokens,
                budgetTokens: packed.budgetTokens,
                excluded: packed.excluded,
              },
            }
          : {}),
      });
      return true;
    }
    if (rest === "/rebuild") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const sourceId = readStringField(body, "sourceId");
      if (sourceId !== undefined) {
        if (!/^[A-Z]\d{2,}$/.test(sourceId)) {
          throw new BusinessError("INVALID_REQUEST", "sourceId 形如 S001");
        }
        const outcome = await stack.retrieval.rebuildSource(projectId, sourceId);
        sendJson(res, 200, { outcome });
        return true;
      }
      const report = await stack.retrieval.rebuild(projectId);
      sendJson(res, 200, {
        projectId: report.projectId,
        sources: report.sources,
        chunks: report.chunks,
        durationMs: report.durationMs,
      });
      return true;
    }
    if (rest === "/stats" && method === "GET") {
      sendJson(res, 200, await stack.retrieval.stats(projectId));
      return true;
    }
    if (rest === "/stats") {
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }
    return false;
  }

  // ---- evidence ----
  if (resource === "evidence") {
    if (rest === "") {
      if (method === "GET") {
        const status = url.searchParams.get("status");
        const sourceId = url.searchParams.get("sourceId");
        const section = url.searchParams.get("section");
        const filter = {
          ...(status !== null ? { status: requireEnumParam(status, VERIFICATION_STATUSES, "status") } : {}),
          ...(sourceId !== null ? { sourceId } : {}),
          ...(section !== null ? { section } : {}),
        };
        const records = Object.keys(filter).length
          ? await stack.evidence.query(projectId, filter)
          : await stack.evidence.list(projectId);
        sendJson(res, 200, { evidence: records });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const claim = readStringField(body, "claim");
        if (claim === undefined) {
          throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串字段 claim");
        }
        // source / location 的字段级校验在 EvidenceStore.append 内完成，这里只保证是对象；
        // 核验字段（人工登记时已知的核验结论）走枚举校验
        const source = body["source"];
        const location = body["location"];
        const protocolScope = body["protocolScope"];
        if (protocolScope !== undefined && (!isRecord(protocolScope) || typeof protocolScope["protocolId"] !== "string" || typeof protocolScope["status"] !== "string")) {
          throw new BusinessError("INVALID_REQUEST", "protocolScope 必须包含 protocolId 和 status");
        }
        const record = await stack.evidence.append(
          projectId,
          {
            claim,
            ...(typeof body["summary"] === "string" ? { summary: body["summary"] } : {}),
            ...(typeof body["quote"] === "string" ? { quote: body["quote"] } : {}),
            ...(isRecord(source) ? { source: source as EvidenceSourceRef } : {}),
            ...(isRecord(location) ? { location: location as EvidenceLocation } : {}),
            ...(isRecord(protocolScope) ? { protocolScope: {
              protocolId: readStringField(protocolScope, "protocolId") ?? "",
              status: requireEnumField(protocolScope["status"], ["current", "historical", "superseded"] as const, "protocolScope.status"),
            } } : {}),
            ...(typeof body["verificationStatus"] === "string"
              ? {
                  verificationStatus: requireEnumField(
                    body["verificationStatus"],
                    VERIFICATION_STATUSES,
                    "verificationStatus",
                  ),
                }
              : {}),
            ...(typeof body["verificationLevel"] === "string"
              ? {
                  verificationLevel: requireEnumField(
                    body["verificationLevel"],
                    VERIFICATION_LEVELS,
                    "verificationLevel",
                  ),
                }
              : {}),
            ...(typeof body["supportStrength"] === "string"
              ? { supportStrength: requireEnumField(body["supportStrength"], SUPPORT_STRENGTHS, "supportStrength") }
              : {}),
          },
          "user",
        );
        sendJson(res, 201, { evidence: record });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }

    // M6.5：候选队列（GET /evidence/candidates）与核验触发（POST /evidence/ground）
    if (rest === "/candidates") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const status = url.searchParams.get("status");
      const sourceId = url.searchParams.get("sourceId");
      const chunkId = url.searchParams.get("chunkId");
      const claimContains = url.searchParams.get("claimContains");
      const candidates = await stack.evidenceCandidates.query(projectId, {
        ...(status !== null
          ? { status: requireEnumParam(status, EVIDENCE_CANDIDATE_STATUSES, "status") }
          : {}),
        ...(sourceId !== null ? { sourceId } : {}),
        ...(chunkId !== null ? { chunkId } : {}),
        ...(claimContains !== null ? { claimContains } : {}),
      });
      sendJson(res, 200, { candidates });
      return true;
    }
    if (rest === "/ground") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const candidateId =
        typeof body["candidateId"] === "string" && body["candidateId"].trim() !== ""
          ? body["candidateId"].trim()
          : undefined;
      if (candidateId !== undefined) {
        const result = await stack.evidenceGrounding.ground(projectId, candidateId, {
          ...(body["retry"] === true ? { retry: true } : {}),
        });
        sendJson(res, 200, {
          result,
          candidate: await stack.evidenceCandidates.get(projectId, candidateId),
        });
        return true;
      }
      const limitRaw = body["limit"];
      const summary = await stack.evidenceGrounding.groundPending(projectId, {
        ...(typeof limitRaw === "number" && Number.isInteger(limitRaw) && limitRaw > 0
          ? { limit: limitRaw }
          : {}),
      });
      sendJson(res, 200, { summary });
      return true;
    }

    const evidenceMatch = /^\/([A-Z]\d{2,})(\/verify)?$/.exec(rest);
    if (evidenceMatch) {
      const evidenceId = evidenceMatch[1] ?? "";
      const isVerify = evidenceMatch[2] === "/verify";
      if (!isVerify) {
        if (method !== "GET") {
          sendMethodNotAllowed(res, "GET", method);
          return true;
        }
        const record = await stack.evidence.get(projectId, evidenceId);
        if (record === null) {
          throw new NotFoundError("Evidence", evidenceId);
        }
        sendJson(res, 200, { evidence: record });
        return true;
      }
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      const body = await readJsonBody(req);
      const status = readStringField(body, "verificationStatus");
      if (status === undefined) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含 verificationStatus");
      }
      const protocolScope = body["protocolScope"];
      if (protocolScope !== undefined && (!isRecord(protocolScope) || typeof protocolScope["protocolId"] !== "string" || typeof protocolScope["status"] !== "string")) {
        throw new BusinessError("INVALID_REQUEST", "protocolScope 必须包含 protocolId 和 status");
      }
      const record = await stack.evidence.updateVerification(projectId, evidenceId, {
        verificationStatus: requireEnumField(status, VERIFICATION_STATUSES, "verificationStatus"),
        ...(typeof body["verificationMethod"] === "string"
          ? { verificationMethod: body["verificationMethod"] }
          : {}),
        ...(typeof body["verificationLevel"] === "string"
          ? { verificationLevel: requireEnumField(body["verificationLevel"], VERIFICATION_LEVELS, "verificationLevel") }
          : {}),
        ...(typeof body["supportStrength"] === "string"
          ? { supportStrength: requireEnumField(body["supportStrength"], SUPPORT_STRENGTHS, "supportStrength") }
          : {}),
        ...(isRecord(protocolScope) ? { protocolScope: {
          protocolId: readStringField(protocolScope, "protocolId") ?? "",
          status: requireEnumField(protocolScope["status"], ["current", "historical", "superseded"] as const, "protocolScope.status"),
        } } : {}),
      });
      sendJson(res, 200, { evidence: record });
      return true;
    }
    return false;
  }

  // ---- citations（PDF 引用完整性） ----
  if (resource === "citations") {
    if (rest === "/extract" && method === "POST") {
      const body = await readOptionalJsonBody(req);
      const { result, reused } = await stack.citationIntegrity.extract(projectId, {
        ...(body["force"] === true ? { force: true } : {}),
      });
      sendJson(res, 200, {
        summary: {
          referenceCount: result.references.length,
          calloutCount: result.callouts.length,
        },
        reused,
        notes: result.notes,
        references: result.references,
        callouts: result.callouts,
      });
      return true;
    }
    if (rest === "/verify-metadata" && method === "POST") {
      const body = await readOptionalJsonBody(req);
      const result = await stack.citationIntegrity.verifyMetadata(projectId, {
        ...(body["force"] === true ? { force: true } : {}),
      });
      sendJson(res, 200, {
        byStatus: result.byStatus,
        checked: result.checked,
        reused: result.reused,
        telemetry: result.telemetry,
        records: result.records,
      });
      return true;
    }
    if (rest === "/verify-claims" && method === "POST") {
      const body = await readOptionalJsonBody(req);
      const limit = readOptionalPositiveInt(body, "limit");
      const result = await stack.citationIntegrity.verifyClaims(projectId, {
        ...(body["force"] === true ? { force: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, {
        summary: result.summary,
        verified: result.verified,
        reused: result.reused,
        telemetry: result.telemetry,
        records: result.records,
      });
      return true;
    }
    if (rest === "/claims" && method === "GET") {
      const records = await stack.citationIntegrity.listClaimRecords(projectId);
      sendJson(res, 200, { records });
      return true;
    }
    if (rest === "/integrity" && method === "GET") {
      const report = await stack.citationIntegrity.integrityReport(projectId);
      sendJson(res, 200, { report });
      return true;
    }
    if (rest === "/metadata" && method === "GET") {
      const records = await stack.citationIntegrity.listMetadataRecords(projectId);
      sendJson(res, 200, { records });
      return true;
    }
    if (rest === "" && method === "GET") {
      const summary = await stack.citationIntegrity.summary(projectId);
      const references = await stack.paperStore.loadReferences<Record<string, unknown>>(projectId);
      sendJson(res, 200, { summary, references });
      return true;
    }
    return sendMethodNotAllowedIfKnown(res, method, rest, {
      "/extract": "POST",
      "/verify-metadata": "POST",
      "/verify-claims": "POST",
      "/claims": "GET",
      "/integrity": "GET",
      "/metadata": "GET",
      "": "GET",
    });
  }

  // ---- paper（Final PDF Review 输入） ----
  if (resource === "paper") {
    if (rest === "/pdf" && method === "POST") {
      const { fileName, content } = await readUploadBody(req, MAX_PAPER_UPLOAD_BODY_BYTES);
      const result = await stack.paperIngest.ingest(projectId, { fileName, content });
      sendJson(res, 201, {
        document: toPaperDocumentSummary(result.document),
        unchanged: result.unchanged,
      });
      return true;
    }
    if (rest === "/map") {
      if (method === "GET") {
        const map = await stack.paperStore.loadMap(projectId);
        sendJson(res, 200, { map });
        return true;
      }
      if (method === "POST") {
        const body = await readOptionalJsonBody(req);
        const refreshSummaries = body["refreshSummaries"] !== false;
        const map = await stack.paperMap.ensureMap(projectId, { refreshSummaries });
        sendJson(res, 200, { map });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }
    if (rest === "/review-context" && method === "GET") {
      const sectionId = url.searchParams.get("sectionId");
      if (sectionId === null) {
        const scopes = await stack.reviewContext.listSectionScopes(projectId);
        sendJson(res, 200, { sections: scopes });
        return true;
      }
      const context = await stack.reviewContext.buildSectionContext(projectId, sectionId, {
        reviewSkill: url.searchParams.get("skill") ?? undefined,
      });
      sendJson(res, 200, {
        context: {
          contextScope: context.contextScope,
          sectionId: context.sectionId,
          sectionTitle: context.sectionTitle,
          budget: context.budget,
          // additive：本次组装的 ledger（各部分实际字数 / 预算 / 截断省略），便于审计
          ...(context.ledger !== undefined ? { ledger: context.ledger } : {}),
          prompt: context.prompt,
        },
      });
      return true;
    }
    if (rest === "/reparse" && method === "POST") {
      const document = await stack.paperIngest.reparse(projectId);
      sendJson(res, 200, { document: toPaperDocumentSummary(document) });
      return true;
    }
    if (rest === "/chunks") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return true;
      }
      const sectionId = url.searchParams.get("sectionId");
      const chunks = await stack.paperStore.loadChunks(projectId);
      sendJson(res, 200, {
        chunks: sectionId === null ? chunks : chunks.filter((c) => c.sectionId === sectionId),
      });
      return true;
    }
    if (rest === "") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { status: "method_not_allowed", method });
        return true;
      }
      const document = await stack.paperStore.loadDocument(projectId);
      if (document === null) {
        sendJson(res, 200, {
          document: null,
          stages: await stack.paperIngest.getStageSummary(projectId),
          note: "尚未上传 Final PDF（POST /api/projects/:id/paper/pdf）",
        });
        return true;
      }
      sendJson(res, 200, {
        document: toPaperDocumentSummary(document),
        sections: document.sections,
        stages: await stack.paperIngest.getStageSummary(projectId),
      });
      return true;
    }
    return sendMethodNotAllowedIfKnown(res, method, rest, {
      "/pdf": "POST",
      "/review-context": "GET",
      "/reparse": "POST",
    });
  }

  // ---- paper-review（existing_paper_review 聚合报告） ----
  if (resource === "paper-review") {
    if (rest === "") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const report = await stack.reviewArtifacts.latestExistingReview(projectId);
      sendJson(res, 200, { report });
      return true;
    }
    // GET /paper-review/export.md —— Markdown 报告下载（与 Web UI 同源的结构化数据）
    if (rest === "/export.md") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const report = await stack.reviewArtifacts.latestExistingReview(projectId);
      if (report === null) {
        // 明确 404：不导出空文件（先运行快速 Review）
        throw new NotFoundError("Review 报告（先运行快速 Review）", projectId);
      }
      await sendExistingReviewMarkdownExport(res, orchestrator, projectId, report);
      return true;
    }
    return false;
  }

  // ---- artifacts / finalize / revisions / iterations / build（M4.7 Draft-Final 闭环）----

  // artifacts：Draft / Final 产物（manifest 解析；下载不接受任何路径参数）
  if (resource === "artifacts") {
    if (rest === "") {
      if (method === "GET") {
        const artifacts = await stack.artifacts.list(projectId);
        const latest = await stack.artifacts.latest(projectId);
        const revision = await stack.revisions.currentRevision(projectId);
        sendJson(res, 200, {
          artifacts,
          latestDraft: latest.draft,
          latestFinal: latest.final,
          currentRevision: revision,
          /** Final 是否对齐当前修订（false = 修订后尚未重新 Finalize） */
          finalUpToDate: latest.final !== null && latest.final.revision === revision,
        });
        return true;
      }
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }

    const itemMatch = /^\/([a-z0-9-]+)$/.exec(rest);
    if (itemMatch) {
      if (method === "GET") {
        sendJson(res, 200, { artifact: await stack.artifacts.get(projectId, itemMatch[1] ?? "") });
        return true;
      }
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }

    const downloadMatch = /^\/([a-z0-9-]+)\/download$/.exec(rest);
    if (downloadMatch) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      // 下载只经 manifest 解析（projectId + artifactId → 受控 artifacts/ 路径），
      // 不接受任何文件系统路径参数（防 path traversal）
      const artifact = await stack.artifacts.get(projectId, downloadMatch[1] ?? "");
      const buffer = await readFile(stack.artifacts.filePath(projectId, artifact));
      res.statusCode = 200;
      res.setHeader("Content-Type", artifact.file.mimeType);
      res.setHeader("Content-Length", String(buffer.length));
      res.setHeader("Cache-Control", "no-store");
      // 默认 inline：浏览器原生 viewer 新标签页查看；?disposition=attachment 才落盘
      const asAttachment = url.searchParams.get("disposition") === "attachment";
      res.setHeader(
        "Content-Disposition",
        `${asAttachment ? "attachment" : "inline"}; filename="${artifact.file.name}"`,
      );
      res.end(buffer);
      return true;
    }
    return false;
  }

  // finalize：标记 Final（纯确定性：FinalizeService 双 Gate 对齐校验，零 LLM）
  if (resource === "finalize" && rest === "") {
    if (method !== "POST") {
      sendMethodNotAllowed(res, "POST", method);
      return true;
    }
    // 与 workflow 内的 build.final 互斥：活跃 run 期间拒绝（409）
    if (orchestrator !== undefined && (await orchestrator.hasActiveRun(projectId))) {
      throw new ProjectBusyError("项目有进行中的 workflow run，结束后再标记 Final");
    }
    const result = await stack.finalize.finalize(projectId);
    sendJson(res, 200, {
      final: result.final,
      draft: result.draft,
      revision: result.revision,
      gateRound: result.gateRound,
    });
    return true;
  }

  // revisions：manuscript 修订事实（Authoritative）
  if (resource === "revisions") {
    if (rest === "") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const state = await stack.revisions.load(projectId);
      sendJson(res, 200, { current: state.current, revisions: revisionViews(state) });
      return true;
    }
    // restore：恢复历史修订 → 创建新的不可变修订（历史不动；旧 Gate 自然 stale）
    const restoreMatch = /^\/(\d+)\/restore$/.exec(rest);
    if (restoreMatch !== null) {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST", method);
        return true;
      }
      if (orchestrator !== undefined && (await orchestrator.hasActiveRun(projectId))) {
        throw new ProjectBusyError("项目有进行中的 workflow run，结束后再恢复版本");
      }
      const result = await stack.versions.restore(projectId, Number(restoreMatch[1]));
      sendJson(res, 200, result);
      return true;
    }
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "未知的 revisions 子资源" } });
    return true;
  }

  // versions：版本体验（M4.8）——ManuscriptVersionDTO 历史 + 确定性 Compare
  if (resource === "versions") {
    if (rest === "") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      sendJson(res, 200, await stack.versions.listVersions(projectId));
      return true;
    }
    if (rest === "/compare") {
      if (method !== "GET") {
        sendMethodNotAllowed(res, "GET", method);
        return true;
      }
      const from = url.searchParams.get("from");
      const to = url.searchParams.get("to");
      if (from === null || to === null || !/^\d+$/.test(from) || !/^\d+$/.test(to)) {
        throw new BusinessError("INVALID_REQUEST", "查询参数 from / to 必须是修订编号");
      }
      sendJson(res, 200, await stack.versions.compare(projectId, Number(from), Number(to)));
      return true;
    }
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "未知的 versions 子资源" } });
    return true;
  }

  // iterations：修订迭代收敛历史（每轮 gate 的 scorecard / outcome / planId）
  if (resource === "iterations" && rest === "") {
    if (method !== "GET") {
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }
    sendJson(res, 200, { iterations: await stack.reviewArtifacts.loadIterations(projectId) });
    return true;
  }

  // M17.1：默认学术风格审查报告（覆盖账本 + 发现 + 机器处置）与最近一次受控定点修订（before / after / 守卫结论）（只读）
  if (resource === "style-audit" && rest === "") {
    if (method !== "GET") {
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }
    const [report, revision, summary] = await Promise.all([
      stack.reviewArtifacts.latestStyleAudit(projectId),
      stack.reviewArtifacts.latestStyleRevision(projectId),
      stack.reviewArtifacts.latestSummary(projectId),
    ]);
    sendJson(res, 200, {
      report,
      revision,
      reviewedRevision: typeof summary?.reviewedRevision === "number" ? summary.reviewedRevision : null,
    });
    return true;
  }

  // style-polish（M5.4）：最新 style plan + 润色结果 + 是否已复审（只读）
  if (resource === "style-polish" && rest === "") {
    if (method !== "GET") {
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }
    const [plan, result, summary] = await Promise.all([
      stack.reviewArtifacts.latestStylePlan(projectId),
      stack.reviewArtifacts.latestStylePolishResult(projectId),
      stack.reviewArtifacts.latestSummary(projectId),
    ]);
    const reviewedRevision = typeof summary?.reviewedRevision === "number" ? summary.reviewedRevision : null;
    sendJson(res, 200, {
      plan,
      result,
      reviewedRevision,
      // 润色产生的修订是否已被新一轮 review 覆盖（旧 review / gate / build 结论已 stale）
      reReviewed:
        result !== null && result.status === "applied" && typeof result.revision === "number" && reviewedRevision !== null
          ? reviewedRevision >= result.revision
          : null,
    });
    return true;
  }

  // M15 长程 A3（R4）：审稿驱动修订改动作者冻结数值的逐项批准入口。
  //   GET  /value-change-requests          → {requests}
  //   POST /value-change-requests/decide   {decisions:[{requestId, decision:"approve"|"reject", boundHash}]}
  // 批准只来自本 HTTP 决策通道（Agent 无 HTTP 工具）；boundHash 必须等于所见请求内容哈希，任一条不合法整批 409。
  if (resource === "value-change-requests") {
    if (rest === "" && method === "GET") {
      const store = await loadEditContractStore(stack.projects, projectId);
      sendJson(res, 200, { requests: store.valueChangeRequests ?? [] });
      return true;
    }
    if (rest === "/decide" && method === "POST") {
      const body = await readJsonBody(req);
      const decisions = body["decisions"];
      if (!Array.isArray(decisions) || decisions.length === 0 || !decisions.every((entry) =>
        entry !== null && typeof entry === "object" &&
        typeof (entry as Record<string, unknown>)["requestId"] === "string" &&
        typeof (entry as Record<string, unknown>)["boundHash"] === "string" &&
        ["approve", "reject"].includes((entry as Record<string, unknown>)["decision"] as string))) {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空 decisions 数组（[{requestId, decision:\"approve\"|\"reject\", boundHash}]）");
      }
      const at = new Date().toISOString();
      const typed = decisions as ValueChangeDecision[];
      const approvalId = `appr-vcr-${sha256Hex(`${projectId}|${JSON.stringify(typed)}|${at}`).slice(0, 16)}`;
      let decided: ValueChangeRequest[] = [];
      await updateEditContractStore(stack.projects, projectId, (store) => {
        const next = applyValueChangeDecisions(store.valueChangeRequests ?? [], typed, approvalId, at);
        decided = next.filter((request) => typed.some((decision) => decision.requestId === request.requestId));
        const approved = decided.filter((request) => request.status === "approved");
        return {
          ...store,
          valueChangeRequests: next,
          approvals: approved.length === 0 ? store.approvals : [...store.approvals, {
            approvalId,
            kind: "value_change_request_approve" as const,
            actor: "author" as const,
            channel: "http:POST /api/projects/:id/value-change-requests/decide",
            at,
            boundContentHash: sha256Hex(JSON.stringify(approved.map((request) => request.boundHash))),
            approvedValueChanges: approved.map((request) => ({ planItemId: request.requestId, before: request.before, after: request.after })),
            contractIds: [],
          }],
        };
      });
      sendJson(res, 200, { requests: decided });
      return true;
    }
    sendMethodNotAllowed(res, rest === "" ? "GET" : "POST", method);
    return true;
  }

  // revision-plan：确定性修订计划（缺省最新轮；?round=N 指定轮）
  if (resource === "revision-plan" && rest === "") {
    if (method !== "GET") {
      sendMethodNotAllowed(res, "GET", method);
      return true;
    }
    const roundParam = url.searchParams.get("round");
    if (roundParam !== null && (!/^\d+$/.test(roundParam) || Number(roundParam) <= 0)) {
      throw new BusinessError("INVALID_REQUEST", "查询参数 round 必须是正整数");
    }
    const round =
      roundParam !== null
        ? Number(roundParam)
        : (await stack.reviewArtifacts.latestSummary(projectId))?.round ?? null;
    const plan = round !== null ? await stack.reviewArtifacts.loadPlan(projectId, round) : null;
    sendJson(res, 200, { round, plan });
    return true;
  }

  // external-instructions（M5.7）：外部修改意见（期刊专家 / 编辑 / 导师 / 用户）
  //   GET    /api/projects/:id/external-instructions            → { instructions, sectionOptions }
  //   POST   /api/projects/:id/external-instructions            → { instruction, instructions }
  //   DELETE /api/projects/:id/external-instructions/:id        → { instructions }
  // 只读写 reviews/external-instructions.json（意见原文逐字保存 + 确定性处理状态）；
  // 不改稿件、不触发 run、不携带任何凭据。Quick Review 的只读红线不受影响。
  if (resource === "external-instructions") {
    const instructions = await stack.externalInstructions.load(projectId);
    if (rest === "/parse" && method === "POST") {
      const body = await readJsonBody(req);
      const markdown = typeof body["markdown"] === "string" ? body["markdown"] : "";
      if (markdown.trim() === "") throw new BusinessError("INVALID_REQUEST", "字段 markdown 必须为非空字符串");
      try {
        const parsed = parseExternalCommentBatch(markdown);
        const existingIds = new Set(instructions.map((item) => item.instructionId));
        sendJson(res, 200, {
          ...parsed,
          existingDuplicates: parsed.comments.filter((item) =>
            existingIds.has(externalInstructionId(item.source, item.reviewerLabel, item.text)),
          ).length,
        });
      } catch (error) {
        throw new BusinessError("INVALID_REQUEST", error instanceof Error ? error.message : "批量意见解析失败");
      }
      return true;
    }
    if (rest === "/batch" && method === "POST") {
      const body = await readJsonBody(req);
      const markdown = typeof body["markdown"] === "string" ? body["markdown"] : "";
      if (markdown.trim() === "") throw new BusinessError("INVALID_REQUEST", "字段 markdown 必须为非空字符串");
      if (markdown.length > EXTERNAL_BATCH_MAX_CHARS) throw new BusinessError("INVALID_REQUEST", `批量意见文本超过 ${EXTERNAL_BATCH_MAX_CHARS} 字符上限`);
      let parsed: ReturnType<typeof parseExternalCommentBatch>;
      try {
        parsed = parseExternalCommentBatch(markdown);
      } catch (error) {
        throw new BusinessError("INVALID_REQUEST", error instanceof Error ? error.message : "批量意见导入失败");
      }
      const result = await stack.externalInstructions.addBatch(projectId, parsed.comments);
      sendJson(res, 200, { ...result, parsedCount: parsed.comments.length, sourceBlocks: parsed.sourceBlocks, parserDuplicates: parsed.duplicateBlocks });
      return true;
    }
    if (rest === "") {
      if (method === "GET") {
        sendJson(res, 200, {
          instructions,
          sectionOptions: await externalInstructionSectionOptions(stack, projectId),
        });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const source = body["source"];
        if (
          typeof source !== "string" ||
          !(EXTERNAL_INSTRUCTION_SOURCES as readonly string[]).includes(source)
        ) {
          throw new BusinessError(
            "INVALID_REQUEST",
            `字段 source 必须是以下之一：${EXTERNAL_INSTRUCTION_SOURCES.join(", ")}`,
          );
        }
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (text === "") {
          throw new BusinessError("INVALID_REQUEST", "字段 text 必须是非空字符串（外部意见原文）");
        }
        if (text.length > EXTERNAL_TEXT_MAX_CHARS) {
          throw new BusinessError(
            "INVALID_REQUEST",
            `意见原文过长（${text.length} 字符 > 上限 ${EXTERNAL_TEXT_MAX_CHARS}）：请拆分为多条`,
          );
        }
        const reviewerLabel =
          typeof body["reviewerLabel"] === "string" && body["reviewerLabel"].trim() !== ""
            ? body["reviewerLabel"].trim().slice(0, 100)
            : undefined;
        const section =
          typeof body["section"] === "string" && body["section"].trim() !== ""
            ? body["section"].trim().slice(0, 300)
            : undefined;
        // M10.3：登记导入前已在当前稿落实的历史意见（如投稿轮 reviewer 意见在
        // 提交版已回复落实）——already_satisfied 终态，不派发、不强行再改；
        // 必须携带 statusNote 说明「已落实」的依据（防止滥用为跳过通道）。
        const initialStatus =
          body["initialStatus"] === "already_satisfied" ? ("already_satisfied" as const) : undefined;
        const statusNote =
          typeof body["statusNote"] === "string" && body["statusNote"].trim() !== ""
            ? body["statusNote"].trim().slice(0, 500)
            : undefined;
        if (initialStatus !== undefined && statusNote === undefined) {
          throw new BusinessError(
            "INVALID_REQUEST",
            "initialStatus=already_satisfied 必须携带非空 statusNote（说明该意见已在当前稿落实的依据）",
          );
        }
        const instruction = await stack.externalInstructions.add(projectId, {
          source: source as ExternalInstructionSource,
          text,
          ...(reviewerLabel !== undefined ? { reviewerLabel } : {}),
          ...(section !== undefined ? { section } : {}),
          ...(initialStatus !== undefined ? { initialStatus } : {}),
          ...(statusNote !== undefined ? { statusNote } : {}),
        });
        if (instruction === null) {
          throw new BusinessError("INVALID_REQUEST", "该意见已存在（相同来源 / 标识 / 原文的幂等指纹）");
        }
        sendJson(res, 200, {
          instruction,
          instructions: await stack.externalInstructions.load(projectId),
        });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }
    const idMatch = /^\/([^/]+)$/.exec(rest);
    if (idMatch !== null && method === "DELETE") {
      const instructionId = decodeURIComponent(idMatch[1] ?? "");
      const next = await stack.externalInstructions.remove(projectId, instructionId);
      if (next === null) {
        throw new NotFoundError("外部意见", instructionId);
      }
      sendJson(res, 200, { instructions: next });
      return true;
    }
    return false;
  }

  // build：Build Gate（质量语义不影响构建；D-0015）+ Draft 冻结 + 记录 / 日志
  if (resource === "build") {
    if (rest === "/log" && method === "GET") {
      // 编译日志（UI 可展开诊断；只回尾部，超大日志不拖垮响应）
      let log = "";
      try {
        const full = await readFile(join(stack.projects.buildDir(projectId), "compile.log"), "utf8");
        log = full.length > MAX_BUILD_LOG_RESPONSE_CHARS ? full.slice(-MAX_BUILD_LOG_RESPONSE_CHARS) : full;
      } catch {
        log = "";
      }
      sendJson(res, 200, { log });
      return true;
    }
    if (rest === "") {
      if (method === "GET") {
        // Build Gate 记录 + 新鲜度（UI 构建状态卡片数据源）
        const record = await loadBuildGateRecord(stack.projects, projectId);
        const revision = await stack.revisions.currentRevision(projectId);
        sendJson(res, 200, {
          build: record,
          currentRevision: revision,
          stale: record !== null && record.revision !== revision,
        });
        return true;
      }
      if (method === "POST") {
        // Build Gate + Draft PDF 冻结（Quality Gate 不参与 Draft 判定）
        let revision = await stack.revisions.currentRevision(projectId);
        if (revision === 0) {
          // 导入后还没有修订事实（无 review 的独立构建）：先提交基线；
          // 空 manuscript 交给编译如实失败（保持「构建失败」而非 5xx）
          revision = await stack.revisions.ensureBaseline(projectId).catch(() => 0);
        }
        const { build, compile, record } = await runBuildGateForRevision(
          stack.projects,
          stack.latex,
          projectId,
          revision,
        );
        // Build 通过即冻结 Draft（幂等）
        let draftArtifactId: string | null = null;
        if (build.passed) {
          draftArtifactId = (await stack.artifacts.ensureDraft(projectId, revision, record)).artifactId;
        }
        sendJson(res, 200, {
          revision,
          build,
          draftArtifactId,
          diagnosticsCount: record.diagnostics.length,
          compile: {
            ok: compile.ok,
            tool: compile.tool,
            durationMs: compile.durationMs,
            ...(compile.pdfPath !== null ? { pdfPath: "build/paper.pdf" } : {}),
            ...(compile.logPath !== null ? { logPath: "build/compile.log" } : {}),
            ...(compile.error !== undefined ? { error: compile.error } : {}),
          },
        });
        return true;
      }
      res.setHeader("Allow", "GET, POST");
      sendJson(res, 405, { status: "method_not_allowed", method });
      return true;
    }
    return false;
  }

  // ---- feasibility / citation / manuscript / context ----
  if (rest !== "") {
    return false;
  }
  if (resource === "feasibility" && method === "GET") {
    const report = await readFeasibilityReport(stack.projects, projectId);
    if (report === null) {
      sendJson(res, 200, { feasibility: null, note: "尚未评估（先运行 idea_to_paper workflow）" });
      return true;
    }
    sendJson(res, 200, { feasibility: report });
    return true;
  }
  if (resource === "citation-check" && method === "POST") {
    const report = await stack.citation.verify(projectId);
    sendJson(res, 200, { report });
    return true;
  }
  if (resource === "citation-report" && method === "GET") {
    const report = await stack.citation.latestReport(projectId);
    sendJson(res, 200, { report });
    return true;
  }
  if (resource === "manuscript" && method === "GET") {
    const outline = await stack.manuscript.loadOutline(projectId);
    const sections = await stack.manuscript.sectionStatuses(projectId);
    // M7.0.3 聚合视图：标题 / 来源 / 当前修订 / 章节数 / 参考文献数 / 构建状态
    // （只读组装；项目不存在 → read 内 getRequired → 404）
    const overview = await stack.manuscriptOverview.read(projectId);
    sendJson(res, 200, { outline, sections, overview });
    return true;
  }
  if (resource === "context" && method === "GET") {
    const rebuild = url.searchParams.get("rebuild") === "true";
    if (rebuild) {
      const evidenceStats = await stack.evidence.stats(projectId);
      const content = await stack.manuscript.rebuildContext(projectId, { evidenceStats });
      sendJson(res, 200, { context: content, rebuilt: true });
      return true;
    }
    try {
      const content = await readFile(stack.manuscript.contextPath(projectId), "utf8");
      sendJson(res, 200, { context: content, rebuilt: false });
    } catch {
      const evidenceStats = await stack.evidence.stats(projectId);
      const content = await stack.manuscript.rebuildContext(projectId, { evidenceStats });
      sendJson(res, 200, { context: content, rebuilt: true });
    }
    return true;
  }

  // ---- review / quality-gate / build / import ----

  if (resource === "review" || resource === "reviews") {
    if (method === "POST") {
      // 独立全面审稿：三路并行 + 确定性聚合（同 workflow 内的 review.run）。
      // 同样先固化修订版本（review.snapshot），使 gate / Finalize 的修订对齐
      // 在 HTTP 独立调用路径上与 workflow 路径一致
      // M15 长程 A2：与 workflow 同一快照边界（Agent 未校验写入不吸收）
      const { revision } = await stack.revisions.commitReviewSnapshot(projectId);
      const digest = await buildReviewDigest(stack, projectId);
      const evidence = await stack.evidence.list(projectId);
      const project = await stack.projects.getRequired(projectId);
      const citation = await stack.citation.latestReport(projectId);
      const reviewLanguage = normalizeManuscriptLanguage(project.language);
      const results = await stack.reviewer.reviewAll({
        projectId,
        manuscriptDigest: digest,
        evidence: evidence.slice(0, 20),
        targetProfile: project.targetProfile,
        ...(reviewLanguage !== undefined ? { language: reviewLanguage } : {}),
        ...(citation
          ? {
              citationDigest: `cited=${citation.summary.citedCount} missing=${citation.summary.missingKeys} hallucinated=${citation.summary.hallucinated}`,
            }
          : {}),
      });
      const round = await stack.reviewArtifacts.nextSummaryRound(projectId);
      const reportPaths: string[] = [];
      for (const result of results) {
        reportPaths.push(await stack.reviewer.saveReport(projectId, round, result));
      }
      const summary = aggregateReviews(results, round, reportPaths);
      summary.reviewedRevision = revision;
      await stack.reviewArtifacts.saveSummary(projectId, round, summary);
      sendJson(res, 200, { summary });
      return true;
    }
    if (method === "GET") {
      sendJson(res, 200, { reviews: await stack.reviewArtifacts.listSummaries(projectId) });
      return true;
    }
    res.setHeader("Allow", "GET, POST");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  if (resource === "quality-gate") {
    if (method === "GET") {
      // 只读：按轮读取已落盘的 gate 产物（latest + 全轮次摘要 + 新鲜度信号）。
      // 正常情况下 workflow 的 quality.gate stage 自动产出；POST 才是重新评估。
      const rounds = await stack.reviewArtifacts.gateRounds(projectId); // 降序
      const roundParam = url.searchParams.get("round");
      let round = rounds[0] ?? null;
      if (roundParam !== null) {
        const requested = Number(roundParam);
        if (!Number.isInteger(requested) || requested <= 0) {
          throw new BusinessError("INVALID_REQUEST", "查询参数 round 必须是正整数");
        }
        if (!rounds.includes(requested)) {
          throw new NotFoundError(`Quality Gate（第 ${requested} 轮）`, projectId);
        }
        round = requested;
      }
      const artifact = round !== null ? await stack.reviewArtifacts.loadGate(projectId, round) : null;
      const summaries = await stack.reviewArtifacts.listGates(projectId);
      const latestReviewRound = (await stack.reviewArtifacts.latestSummary(projectId))?.round ?? null;
      sendJson(res, 200, {
        rounds: summaries.map((item) => ({
          round: item.round,
          passed: item.gate.passed,
          // M15 长程 B：分层报告的总体状态（旧产物为只读投影）
          overall: qualityReportOf(item.gate).overall.status,
          checkedAt: item.gate.checkedAt,
          blockerCount: item.gate.reasons.length,
        })),
        round: artifact?.round ?? null,
        gate: artifact?.gate ?? null,
        /** M15 长程 B：唯一决策事实源（新产物 = 嵌入报告；旧产物 = 只读投影，缺失信息为 NOT_EVALUATED） */
        qualityReport: artifact !== null ? qualityReportOf(artifact.gate) : null,
        /** 同轮审稿汇总快照（gate 评估时消费的输入；round 配对由产物结构保证） */
        reviewSummary: artifact?.reviewSummary ?? null,
        /** 最新三路审稿轮次（gate 落后于它 → gate 结果可能已过期） */
        latestReviewRound,
        stale: artifact !== null && latestReviewRound !== null && latestReviewRound > artifact.round,
      });
      return true;
    }
    if (method === "POST") {
      // M14.9.5.4：与 workflow 的 quality.gate stage 共用 evaluateProjectQualityGate（同一规则集合 / 前提 / 参数）。
      // 工作流上下文（类型 / 审稿目的 / build 结果）取项目最近一次 run；取不到的部分写进 evaluation.contextGaps。
      const summary = await stack.reviewArtifacts.latestSummary(projectId);
      if (summary === null) {
        throw new BusinessError("INVALID_REQUEST", "尚无 review 结果（先执行 review 或 workflow）");
      }
      const project = await stack.projects.getRequired(projectId);
      const latestRun = orchestrator !== undefined ? (await orchestrator.listRuns(projectId))[0] : undefined;
      const workflowKind = latestRun?.workflowKind ?? project.workflowKind;
      const contextGaps: string[] = [];
      if (latestRun === undefined) contextGaps.push("项目没有 workflow run 记录：审稿目的按缺省 author_manuscript、build 结果按无错误处理");
      const buildError = latestRun?.stageResults["build.draft"]?.["buildError"];
      const evaluation = await evaluateProjectQualityGate(stack.workflowServices, {
        projectId,
        workflowKind,
        ...(isSurveyKind(workflowKind) ? { survey: true } : {}),
        ...(isThesisKind(workflowKind) ? { thesis: true } : {}),
        ...(latestRun !== undefined ? { request: latestRun.request } : {}),
        ...(typeof buildError === "string" && buildError !== "" ? { buildError } : {}),
        entry: "manual",
        runId: latestRun?.runId ?? null,
        persistPatchValidation: false,
        contextGaps,
      });
      await saveQualityGateReport(stack.projects, projectId, evaluation.review.round, evaluation.gate, evaluation.review, {
        citationPreservation: evaluation.citationPreservation,
        factPreservation: evaluation.factPreservation,
        cumulativeFactPreservation: evaluation.cumulativeFactPreservation,
        ...(evaluation.evidenceCitationCoverage !== undefined ? { evidenceCitationCoverage: evaluation.evidenceCitationCoverage } : {}),
        ...(evaluation.revisionValidation !== undefined ? { revisionValidation: evaluation.revisionValidation } : {}),
        ...(evaluation.surveyWriting !== undefined ? { surveyWriting: evaluation.surveyWriting } : {}),
      });
      sendJson(res, 200, { gate: evaluation.gate, qualityReport: evaluation.gate.qualityReport ?? null, round: evaluation.review.round });
      return true;
    }
    res.setHeader("Allow", "GET, POST");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  if (resource === "import") {
    if (importer === undefined) {
      sendJson(res, 503, { status: "unavailable", detail: "LaTeX 导入器未配置" });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody(req, MAX_SOURCE_UPLOAD_BODY_BYTES);
      const files = body["files"];
      let report;
      if (body["archiveBase64"] !== undefined) {
        const archive = readBase64Field(body, "archiveBase64");
        report = await importer.importFromArchive(projectId, archive);
      } else if (Array.isArray(files)) {
        report = await importer.importFromFiles(projectId, files as never);
      } else {
        throw new BusinessError("INVALID_REQUEST", "请求体必须包含 archiveBase64 或 files");
      }
      sendJson(res, 200, { report });
      return true;
    }
    if (method === "GET") {
      try {
        const report = JSON.parse(
          await readFile(
            join(stack.projects.projectDir(projectId), "workflow", "import-report.json"),
            "utf8",
          ),
        );
        sendJson(res, 200, { report });
      } catch {
        sendJson(res, 200, { report: null, note: "尚未导入（POST archiveBase64 或 files）" });
      }
      return true;
    }
    res.setHeader("Allow", "GET, POST");
    sendJson(res, 405, { status: "method_not_allowed", method });
    return true;
  }

  return false;
}

/** import-paper / import-pdf 共用的 PDF 导入执行 + 201 响应 */
async function sendImportPdfResult(
  res: ServerResponse,
  stack: ServiceStack,
  body: Record<string, unknown>,
  fileName: string,
  content: Buffer,
): Promise<void> {
  const goal = readExistingPaperGoal(body["goal"]);
  const result = await stack.projectImport.importPdf({
    fileName,
    content,
    goal,
    meta: readResearchMeta(body),
  });
  sendJson(res, 201, {
    project: result.project,
    document: toPaperDocumentSummary(result.document),
    titleSource: result.titleSource,
  });
}

/**
 * M18.0：existing_paper_review 的 Markdown 导出（项目级 /paper-review/export.md
 * 与 run-scoped /api/runs/:runId/report/export.md 共用同一导出器与辅助数据）。
 *
 * run 元数据选择（修复历史误绑）：显式 runOverride（run-scoped 入口）>
 * 报告自带的 runId（新报告写入）> 最新 existing_paper_review run（旧行为兜底）。
 */
async function sendExistingReviewMarkdownExport(
  res: ServerResponse,
  orchestrator: WorkflowOrchestrator | undefined,
  projectId: string,
  report: Record<string, unknown>,
  runOverride?: WorkflowState,
): Promise<void> {
  type ExportInput = Parameters<ReviewReportExporter["export"]>[0];
  const frozen = report["exportSnapshot"] as Pick<ExportInput, "project" | "document" | "references" | "metadataRecords" | "calloutCount"> | undefined;
  const integrity = report["citationIntegrity"] as { citationClaims?: ExportInput["claims"] } | undefined;
  const reviewRun = runOverride ?? (typeof report["runId"] === "string"
    ? (await orchestrator?.listRuns(projectId))?.find(r => r.runId === report["runId"]) : undefined);
  const result = new ReviewReportExporter().export({
    report: report as ExportInput["report"],
    project: frozen?.project ?? { title: "未知" },
    document: frozen?.document ?? null,
    references: frozen?.references ?? [],
    metadataRecords: frozen?.metadataRecords ?? [],
    claims: integrity?.citationClaims ?? [],
    calloutCount: frozen?.calloutCount ?? 0,
    run:
      reviewRun !== undefined
        ? {
            runId: reviewRun.runId,
            status: reviewRun.status,
            ...(reviewRun.startedAt !== undefined ? { startedAt: reviewRun.startedAt } : {}),
            ...(reviewRun.finishedAt !== undefined ? { finishedAt: reviewRun.finishedAt } : {}),
            stageHistory: reviewRun.stageHistory.map((stage) => ({
              stageId: stage.stageId,
              status: stage.status,
              startedAt: stage.startedAt,
              finishedAt: stage.finishedAt,
            })),
          }
        : null,
    gate: null,
  });
  if (!frozen) result.markdown = "> 历史报告未冻结稿件及引用附件，下列附件计数为占位，实际未知。\\n\\n" + result.markdown;
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Disposition", contentDisposition(result.fileName));
  res.end(result.markdown);
}

/** HTTP 层 format 字段校验（缺省 pdf：与旧 import-pdf 请求体兼容） */
function readImportFormat(value: unknown): "pdf" | "latex" {
  if (value === undefined || value === "pdf") {
    return "pdf";
  }
  if (value === "latex") {
    return "latex";
  }
  throw new BusinessError("INVALID_REQUEST", '字段 format 只能是 pdf 或 latex（缺省 pdf）');
}

/** PaperDocument 摘要（HTTP 响应不携带 pages/chunks 全文，明细走 /chunks 端点） */
function toPaperDocumentSummary(document: {
  projectId: string;
  documentId: string;
  title?: string;
  originalFileName: string;
  bytes: number;
  sha256: string;
  parse: { pageCount: number; extractionQuality: string; parsedAt: string; parserId: string; durationMs: number };
  sections: unknown[];
  chunks: unknown[];
  abstractSectionId?: string;
  referencesSectionId?: string;
  ingestedAt: string;
}): Record<string, unknown> {
  return {
    projectId: document.projectId,
    documentId: document.documentId,
    ...(document.title !== undefined ? { title: document.title } : {}),
    originalFileName: document.originalFileName,
    bytes: document.bytes,
    sha256: document.sha256.slice(0, 12),
    parse: document.parse,
    pageCount: document.parse.pageCount,
    sectionCount: document.sections.length,
    chunkCount: document.chunks.length,
    ...(document.abstractSectionId !== undefined
      ? { abstractSectionId: document.abstractSectionId }
      : {}),
    ...(document.referencesSectionId !== undefined
      ? { referencesSectionId: document.referencesSectionId }
      : {}),
    ingestedAt: document.ingestedAt,
  };
}

/** 审稿用稿件摘要（main + sections 截断） */
async function buildReviewDigest(stack: ServiceStack, projectId: string): Promise<string> {
  const files = await collectLatexFiles(stack.projects.manuscriptDir(projectId));
  const parts: string[] = [];
  if (files.mainTex !== null) {
    parts.push(`[main.tex]\n${files.mainTex.content.slice(0, 2000)}`);
  }
  for (const section of files.sections.slice(0, 15)) {
    parts.push(`[${section.relativePath}]\n${section.content.slice(0, 2500)}`);
  }
  if (parts.length === 0) {
    throw new BusinessError("INVALID_REQUEST", "manuscript 目录没有任何 .tex 文件");
  }
  return parts.join("\n\n").slice(0, 40_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读取创建/更新项目时的研究定位字段 */
function readResearchMeta(body: Record<string, unknown>, forPatch = false): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const stringFields = [
    "researchIdea",
    "researchField",
    "documentType",
    "targetProfile",
    "targetVenue",
    "language",
  ];
  for (const field of stringFields) {
    const value = body[field];
    if (typeof value === "string" && value.trim() !== "") {
      meta[field] = value;
    } else if (forPatch && typeof value === "string") {
      meta[field] = value; // PATCH 允许空串清除（ProjectStore 归一化为不设置）
    }
  }
  // 发表目标：对象 = 设置（ProjectStore 校验体系 / 层级 / 年份 / 期刊）；null = 清除（PATCH）
  if (body["publicationTarget"] !== undefined) {
    meta["publicationTarget"] = body["publicationTarget"];
  }
  const workflowKind = body["workflowKind"];
  if (isWorkflowKind(workflowKind)) {
    meta["workflowKind"] = workflowKind;
  } else if (workflowKind !== undefined) {
    throw new BusinessError("INVALID_REQUEST", `workflowKind 只能是 ${WORKFLOW_KINDS.join("、")}`);
  }
  return meta;
}

function readSourceRole(body: Record<string, unknown>): "evidence" | "reference" | "both" | undefined {
  const value = body["sourceRole"];
  if (value === undefined) {
    return undefined;
  }
  if (value === "evidence" || value === "reference" || value === "both") {
    return value;
  }
  throw new BusinessError("INVALID_REQUEST", "sourceRole 只能是 evidence / reference / both");
}

/** 候选来源（M6.2 只有 manual；academic_search / web_search 由 M6.3 discovery 写入） */
function readCandidateOrigin(
  body: Record<string, unknown>,
): "academic_search" | "web_search" | "manual" | undefined {
  const value = body["origin"];
  if (value === undefined) {
    return undefined;
  }
  if (value === "academic_search" || value === "web_search" || value === "manual") {
    return value;
  }
  throw new BusinessError("INVALID_REQUEST", "候选 origin 只能是 academic_search / web_search / manual");
}

/** 检索结果条数（M6.3 research search）：默认 10，API 层硬帽 50（指令纪律：防请求爆炸） */
const SEARCH_LIMIT_MAX = 50;

function readSearchLimit(body: Record<string, unknown>): number {
  const value = body["limit"];
  if (value === undefined) {
    return 10;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > SEARCH_LIMIT_MAX) {
    throw new BusinessError("INVALID_REQUEST", `limit 必须是 1-${SEARCH_LIMIT_MAX} 的整数`);
  }
  return value;
}

/** 显式候选保存下标（search 不自动持久化；不传 = 只返回结果） */
function readSaveIndexes(body: Record<string, unknown>): number[] | undefined {
  const value = body["saveAsCandidates"];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => Number.isInteger(item) && item >= 0)) {
    throw new BusinessError("INVALID_REQUEST", "saveAsCandidates 必须是非空整数数组（结果下标，从 0 起）");
  }
  return value as number[];
}

/**
 * 执行条目对应计划检索的需求供给关联（M9.9 Phase 4）：从 execution 条目的
 * planId（缺省活动计划）在链上定位检索条目，取其 requirementId。普通检索 /
 * 旧计划无该字段 → undefined（候选不带关联，旧数据兼容）。只读——不改计划。
 */
function requirementIdOfQuery(
  artifact: ResearchArtifact | null,
  queryId: string,
  planId?: string,
): string | undefined {
  if (artifact === null) {
    return undefined;
  }
  const chain = readPlanChain(artifact);
  const plans =
    planId !== undefined
      ? chain.plans.filter((plan) => plan.planId === planId)
      : chain.plans.filter((plan) => plan.planId === chain.activePlanId);
  for (const plan of plans) {
    const linkage = plan.queries.find((query) => query.queryId === queryId)?.requirementId;
    if (linkage !== undefined) {
      return linkage;
    }
  }
  return undefined;
}

/** 年份区间过滤（1900-2100；from ≤ to） */
function readYearRange(body: Record<string, unknown>): { yearFrom?: number; yearTo?: number } {
  const readYear = (field: string): number | undefined => {
    const value = body[field];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1900 || value > 2100) {
      throw new BusinessError("INVALID_REQUEST", `${field} 必须是 1900-2100 的整数年份`);
    }
    return value;
  };
  const yearFrom = readYear("yearFrom");
  const yearTo = readYear("yearTo");
  if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
    throw new BusinessError("INVALID_REQUEST", `yearFrom（${yearFrom}）不能大于 yearTo（${yearTo}）`);
  }
  return { ...(yearFrom !== undefined ? { yearFrom } : {}), ...(yearTo !== undefined ? { yearTo } : {}) };
}

const SOURCE_VERSION_TYPES = ["preprint", "conference", "journal", "other"] as const;

// ---- retrieval 请求体解析（M6.4）----

const RETRIEVAL_SOURCE_ROLES = ["evidence", "reference", "both"] as const;
const RETRIEVAL_SOURCE_TYPES = [
  "pdf",
  "bibtex",
  "text",
  "markdown",
  "image",
  "xlsx",
  "doi",
  "arxiv",
  "url",
  "metadata",
] as const;

function readRetrievalTopK(body: Record<string, unknown>): number | undefined {
  const value = body["topK"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 50) {
    throw new BusinessError("INVALID_REQUEST", "topK 必须是 1-50 的整数");
  }
  return value;
}

function readBudgetTokens(body: Record<string, unknown>): number | undefined {
  const value = body["budgetTokens"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1000 || value > 24_000) {
    throw new BusinessError("INVALID_REQUEST", "budgetTokens 必须是 1000-24000 的整数");
  }
  return value;
}

function readRetrievalFilter(
  body: Record<string, unknown>,
):
  | {
      sourceIds?: string[];
      sourceRole?: (typeof RETRIEVAL_SOURCE_ROLES)[number];
      section?: string;
      yearFrom?: number;
      yearTo?: number;
      sourceType?: (typeof RETRIEVAL_SOURCE_TYPES)[number];
    }
  | undefined {
  const filter = body["filter"];
  if (filter === undefined) {
    return undefined;
  }
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    throw new BusinessError("INVALID_REQUEST", "filter 必须是对象");
  }
  const record = filter as Record<string, unknown>;
  const sourceIds = record["sourceIds"];
  const sourceRole = record["sourceRole"];
  const section = record["section"];
  const sourceType = record["sourceType"];
  const out: {
    sourceIds?: string[];
    sourceRole?: (typeof RETRIEVAL_SOURCE_ROLES)[number];
    section?: string;
    yearFrom?: number;
    yearTo?: number;
    sourceType?: (typeof RETRIEVAL_SOURCE_TYPES)[number];
  } = {};
  if (sourceIds !== undefined) {
    if (
      !Array.isArray(sourceIds) ||
      sourceIds.length === 0 ||
      !sourceIds.every((id) => typeof id === "string" && /^[A-Z]\d{2,}$/.test(id))
    ) {
      throw new RetrievalInvalidFilterError("sourceIds 必须是非空字符串数组（形如 S001）");
    }
    out.sourceIds = sourceIds as string[];
  }
  if (sourceRole !== undefined) {
    if (typeof sourceRole !== "string" || !(RETRIEVAL_SOURCE_ROLES as readonly string[]).includes(sourceRole)) {
      throw new RetrievalInvalidFilterError(`sourceRole 只能是 ${RETRIEVAL_SOURCE_ROLES.join(" / ")}`);
    }
    out.sourceRole = sourceRole as (typeof RETRIEVAL_SOURCE_ROLES)[number];
  }
  if (section !== undefined) {
    if (typeof section !== "string" || section.trim() === "") {
      throw new RetrievalInvalidFilterError("section 必须是非空字符串");
    }
    out.section = section.trim();
  }
  if (sourceType !== undefined) {
    if (typeof sourceType !== "string" || !(RETRIEVAL_SOURCE_TYPES as readonly string[]).includes(sourceType)) {
      throw new RetrievalInvalidFilterError(`sourceType 只能是 ${RETRIEVAL_SOURCE_TYPES.join(" / ")}`);
    }
    out.sourceType = sourceType as (typeof RETRIEVAL_SOURCE_TYPES)[number];
  }
  const yearFrom = record["yearFrom"];
  const yearTo = record["yearTo"];
  if (yearFrom !== undefined) {
    if (typeof yearFrom !== "number" || !Number.isInteger(yearFrom) || yearFrom < 1000 || yearFrom > 3000) {
      throw new RetrievalInvalidFilterError("yearFrom 必须是 1000-3000 的整数");
    }
    out.yearFrom = yearFrom;
  }
  if (yearTo !== undefined) {
    if (typeof yearTo !== "number" || !Number.isInteger(yearTo) || yearTo < 1000 || yearTo > 3000) {
      throw new RetrievalInvalidFilterError("yearTo 必须是 1000-3000 的整数");
    }
    out.yearTo = yearTo;
  }
  if (out.yearFrom !== undefined && out.yearTo !== undefined && out.yearFrom > out.yearTo) {
    throw new RetrievalInvalidFilterError("yearFrom 不能大于 yearTo");
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readVersionType(body: Record<string, unknown>): (typeof SOURCE_VERSION_TYPES)[number] | undefined {
  return readVersionTypeField(body, "versionType");
}

function readTargetVersionType(body: Record<string, unknown>): (typeof SOURCE_VERSION_TYPES)[number] | undefined {
  return readVersionTypeField(body, "targetVersionType");
}

function readVersionTypeField(
  body: Record<string, unknown>,
  field: "versionType" | "targetVersionType",
): (typeof SOURCE_VERSION_TYPES)[number] | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string" && (SOURCE_VERSION_TYPES as readonly string[]).includes(value)) {
    return value as (typeof SOURCE_VERSION_TYPES)[number];
  }
  throw new BusinessError("INVALID_REQUEST", `${field} 只能是 ${SOURCE_VERSION_TYPES.join(" / ")}`);
}

function readSourceMetadata(body: Record<string, unknown>): {
  title?: string;
  authors?: string[];
  year?: number;
  doi?: string;
  arxivId?: string;
  url?: string;
  venue?: string;
  abstract?: string;
} {
  const metadata: Record<string, unknown> = {};
  for (const field of ["title", "doi", "arxivId", "url", "venue", "abstract"] as const) {
    const value = body[field];
    if (typeof value === "string" && value.trim() !== "") {
      metadata[field] = value;
    }
  }
  if (Array.isArray(body["authors"]) && body["authors"].every((a) => typeof a === "string")) {
    metadata["authors"] = body["authors"];
  }
  if (typeof body["year"] === "number" && Number.isInteger(body["year"])) {
    metadata["year"] = body["year"];
  }
  return metadata;
}

// ---- SSE：WorkflowRun 进度（Domain Event replay + 实时推送） ----

async function handleRunEventsSse(
  req: IncomingMessage,
  res: ServerResponse,
  orchestrator: WorkflowOrchestrator,
  runId: string,
): Promise<void> {
  // 先订阅再 replay：replay 期间新到的事件进缓冲，按 seq 去重后补发，
  // 保证「已有事件 replay + 实时事件」无缝且不重不漏。
  const buffered: WorkflowDomainEvent[] = [];
  let replayDone = false;
  let lastSeq = 0;
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: NodeJS.Timeout | null = null;

  // 客户端可能在 subscribe / readEvents 的 await 期间断开：清理逻辑必须在第一个 await 之前挂好，
  // 否则心跳定时器与编排器监听器会一直挂着
  const cleanup = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (heartbeat !== null) {
      clearInterval(heartbeat);
    }
    unsubscribe?.();
    unsubscribe = null;
  };
  req.on("close", cleanup);
  res.on("close", cleanup);

  const send = (event: WorkflowDomainEvent) => {
    if (!closed && event.seq > lastSeq) {
      lastSeq = event.seq;
      writeSseEvent(res, event);
    }
  };

  try {
    // run 不存在时 subscribe 抛 WORKFLOW_NOT_FOUND（headers 未发送，安全映射 404）
    unsubscribe = await orchestrator.subscribe(runId, (event) => {
      if (closed) {
        return;
      }
      if (replayDone) {
        send(event);
      } else {
        buffered.push(event);
      }
    });
    if (closed) {
      cleanup();
      unsubscribe?.();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const { events, skippedLines } = await orchestrator.readEvents(runId);
    for (const event of events) {
      send(event);
    }
    if (!closed) {
      res.write(
        skippedLines > 0
          ? `: replay 完成（${events.length} 条事件，${skippedLines} 行损坏已跳过）\n\n`
          : `: replay 完成（${events.length} 条事件）\n\n`,
      );
    }
    replayDone = true;
    buffered.sort((a, b) => a.seq - b.seq);
    for (const event of buffered) {
      send(event);
    }
    if (closed) {
      return;
    }

    // 心跳：保活 + 代理缓冲提示；连接断开由 cleanup 收尾（不影响 workflow 执行）
    heartbeat = setInterval(() => {
      if (!closed) {
        res.write(": ping\n\n");
      }
    }, SSE_HEARTBEAT_MS);
  } catch (error) {
    cleanup();
    throw error;
  }
}

function writeSseEvent(res: ServerResponse, event: WorkflowDomainEvent): void {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

// ---- 请求体与字段解析 ----

/** 读取并解析 JSON 请求体；非法 JSON / 超限抛 INVALID_REQUEST */
async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > maxBytes) {
      throw new BusinessError("INVALID_REQUEST", `请求体超过 ${maxBytes} 字节上限`);
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") {
    throw new BusinessError("INVALID_REQUEST", "请求体不能为空（需要 JSON 对象）");
  }
  return parseJsonObject(text);
}

/**
 * 可选请求体：空 body 视为 {}；非空则必须是合法 JSON 对象（解析错误 / 超限如实报 400，
 * 不能把 `{"force": tru` 静默当成没有参数）。
 */
async function readOptionalJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new BusinessError("INVALID_REQUEST", `请求体超过 ${MAX_BODY_BYTES} 字节上限`);
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") {
    return {};
  }
  return parseJsonObject(text);
}

function parseJsonObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BusinessError("INVALID_REQUEST", "请求体不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BusinessError("INVALID_REQUEST", "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

// ---- Figures 请求体（M12 Batch 3 C4；spec 含 inlineDataset，放宽到 8MB）----

const MAX_FIGURE_BODY_BYTES = 8 * 1024 * 1024;

/** {kind: "plot"|"diagram", spec: object}（validate / generate 共用） */
async function readFigureSpecBody(
  req: IncomingMessage,
): Promise<{ kind: "plot" | "diagram"; spec: unknown }> {
  const body = await readJsonBody(req, MAX_FIGURE_BODY_BYTES);
  const kind = body["kind"];
  if (kind !== "plot" && kind !== "diagram") {
    throw new BusinessError("INVALID_REQUEST", '字段 kind 必须是 "plot" 或 "diagram"');
  }
  const spec = body["spec"];
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new BusinessError("INVALID_REQUEST", "字段 spec 必须是 JSON 对象（PlotSpec / DiagramSpec）");
  }
  return { kind, spec };
}

/** 插入参数（C5；字段级校验，服务层做语义校验） */
async function readFigureInsertBody(req: IncomingMessage): Promise<InsertParams> {
  const body = await readJsonBody(req);
  const figId = readStringField(body, "figId");
  if (figId === undefined || !/^fig-[0-9a-f]{12,64}$/.test(figId)) {
    throw new BusinessError("INVALID_REQUEST", "字段 figId 必须形如 fig-<12+位hex>");
  }
  const mode = body["mode"];
  if (mode !== "append" && mode !== "replace") {
    throw new BusinessError("INVALID_REQUEST", '字段 mode 必须是 "append" 或 "replace"');
  }
  const sectionId = readStringField(body, "sectionId");
  const file = readStringField(body, "file");
  if (sectionId !== undefined && file !== undefined) {
    throw new BusinessError("INVALID_REQUEST", "sectionId 与 file 只能提供一个");
  }
  if (mode === "replace" && sectionId !== undefined) {
    throw new BusinessError("INVALID_REQUEST", "replace 模式请用 file 指定目标（已有论文无 outline 章节）");
  }
  const label = readStringField(body, "label");
  const caption = readStringField(body, "caption");
  const widthExpression = readStringField(body, "widthExpression");
  const referenceSentence = readStringField(body, "referenceSentence");
  const replaceLabel = readStringField(body, "replaceLabel");
  const confirmUnverified = body["confirmUnverified"];
  if (confirmUnverified !== undefined && typeof confirmUnverified !== "boolean") {
    throw new BusinessError("INVALID_REQUEST", "字段 confirmUnverified 必须是布尔值");
  }
  return {
    figId,
    mode,
    ...(sectionId !== undefined ? { sectionId } : {}),
    ...(file !== undefined ? { file } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(widthExpression !== undefined ? { widthExpression } : {}),
    ...(referenceSentence !== undefined ? { referenceSentence } : {}),
    ...(replaceLabel !== undefined ? { replaceLabel } : {}),
    ...(typeof confirmUnverified === "boolean" ? { confirmUnverified } : {}),
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * base64 字段 → Buffer。Buffer.from(str, "base64") 从不抛错、会静默丢弃非法字符，
 * 所以必须先校验字符集，否则损坏的上传会变成一份"看起来解析失败"的乱码文件。
 */
function readBase64Field(body: Record<string, unknown>, field: string): Buffer {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new BusinessError("INVALID_REQUEST", `请求体必须包含非空字符串字段 ${field}`);
  }
  const compact = value.replace(/\s+/g, "");
  if (!BASE64_PATTERN.test(compact)) {
    throw new BusinessError("INVALID_REQUEST", `${field} 不是合法 base64`);
  }
  const content = Buffer.from(compact, "base64");
  if (content.byteLength === 0) {
    throw new BusinessError("INVALID_REQUEST", `${field} 解码后为空`);
  }
  return content;
}

/** 文件上传请求体（{fileName, contentBase64, …}）的公共解析 */
async function readUploadBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ body: Record<string, unknown>; fileName: string; content: Buffer }> {
  const body = await readJsonBody(req, maxBytes);
  const fileName = readStringField(body, "fileName");
  if (fileName === undefined) {
    throw new BusinessError("INVALID_REQUEST", "请求体必须包含 fileName 与 contentBase64");
  }
  return { body, fileName, content: readBase64Field(body, "contentBase64") };
}

/**
 * 批量全文解析的 sourceIds 字段（M9.3）：非空字符串数组，逐条形如 S001，
 * 1..MAX_BATCH_FULLTEXT_SOURCES 条（服务层另行去重保序 + 存在性校验）。
 */
function readBatchSourceIds(body: Record<string, unknown>): string[] {
  const value = body["sourceIds"];
  if (!Array.isArray(value) || value.length === 0) {
    throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空数组字段 sourceIds");
  }
  if (value.length > MAX_BATCH_FULLTEXT_SOURCES) {
    throw new BusinessError("INVALID_REQUEST", `批量全文解析单次最多 ${MAX_BATCH_FULLTEXT_SOURCES} 条`);
  }
  const sourceIds = value.map((entry) => {
    if (typeof entry !== "string" || !/^[A-Z]\d{2,}$/.test(entry)) {
      throw new BusinessError("INVALID_REQUEST", `sourceIds 含非法条目（期望形如 S001）：${String(entry).slice(0, 40)}`);
    }
    return entry;
  });
  return sourceIds;
}

/** M11.1.1 批量 promote 的 candidateIds 入参（形状与上限由服务层终检） */
function readCandidateIds(body: Record<string, unknown>): string[] {
  const value = body["candidateIds"];
  if (!Array.isArray(value) || value.length === 0) {
    throw new BusinessError("INVALID_REQUEST", "请求体必须包含非空字符串数组字段 candidateIds");
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new BusinessError(
        "INVALID_REQUEST",
        `candidateIds 含非法条目（期望候选 id 形如 C001）：${String(entry).slice(0, 40)}`,
      );
    }
    return entry.trim();
  });
}

// ---- M11.1.1 Survey Matrix 请求体辅助 ----

/** build.sourceIds（可选；提供则必须非空、形状合法） */
function readOptionalSourceIds(body: Record<string, unknown>): string[] | undefined {
  const value = body["sourceIds"];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new BusinessError("INVALID_REQUEST", "sourceIds 必须是非空数组（不指定则构建全部文献）");
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || !/^[A-Z]\d{2,}$/.test(entry)) {
      throw new BusinessError("INVALID_REQUEST", `sourceIds 含非法条目（期望形如 S001）：${String(entry).slice(0, 40)}`);
    }
    return entry;
  });
}

/** build.taxonomy（可选；families 形状校验，标签归一由服务层终检） */
function readSurveyTaxonomy(body: Record<string, unknown>): SurveyTaxonomy | undefined {
  const value = body["taxonomy"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !Array.isArray((value as { families?: unknown }).families)) {
    throw new BusinessError("INVALID_REQUEST", "taxonomy 必须是 { families: [{label, description, subFamilies?}] }");
  }
  const families = (value as { families: unknown[] }).families.map((raw) => {
    if (typeof raw !== "object" || raw === null) {
      throw new BusinessError("INVALID_REQUEST", "taxonomy.families 含非对象条目");
    }
    const record = raw as Record<string, unknown>;
    if (typeof record["label"] !== "string" || record["label"].trim() === "") {
      throw new BusinessError("INVALID_REQUEST", "taxonomy.families[].label 必须是非空字符串");
    }
    return {
      label: record["label"],
      ...(typeof record["description"] === "string" ? { description: record["description"] } : { description: "" }),
      ...(Array.isArray(record["subFamilies"])
        ? {
            subFamilies: record["subFamilies"].filter(
              (sub): sub is string => typeof sub === "string" && sub.trim() !== "",
            ),
          }
        : {}),
    };
  });
  return { families };
}

/** 字符串数组字段（严格：全字符串、允许空数组 = 清空） */
function readStringArrayField(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new BusinessError("INVALID_REQUEST", `字段 ${field} 必须是字符串数组`);
  }
  return value as string[];
}

/** PUT /survey/matrix/:entryId 请求体 → SurveyEntryPatch（present-but-empty = 清空该字段） */
function readSurveyEntryPatch(body: Record<string, unknown>): SurveyEntryPatch {
  const textFields = [
    "researchProblem",
    "methodFamily",
    "subFamily",
    "mainIdea",
    "keyTechnique",
    "assumption",
    "datasetContext",
    "strength",
    "limitation",
  ] as const;
  const patch: SurveyEntryPatch = {};
  for (const field of textFields) {
    const value = body[field];
    if (typeof value === "string") {
      (patch as Record<string, unknown>)[field] = value;
    }
  }
  const comparedMethods = readStringArrayField(body, "comparedMethods");
  if (comparedMethods !== undefined) {
    patch.comparedMethods = comparedMethods;
  }
  const keyFindings = readStringArrayField(body, "keyFindings");
  if (keyFindings !== undefined) {
    patch.keyFindings = keyFindings;
  }
  if (body["status"] === "draft" || body["status"] === "confirmed") {
    patch.status = body["status"];
  }
  const anchorsRaw = body["anchors"];
  if (anchorsRaw !== undefined) {
    if (!Array.isArray(anchorsRaw)) {
      throw new BusinessError("INVALID_REQUEST", "字段 anchors 必须是数组（整体替换语义）");
    }
    patch.anchors = anchorsRaw.map((raw, index) => {
      if (typeof raw !== "object" || raw === null) {
        throw new BusinessError("INVALID_REQUEST", `anchors[${index}] 必须是对象`);
      }
      const record = raw as Record<string, unknown>;
      if (typeof record["field"] !== "string") {
        throw new BusinessError("INVALID_REQUEST", `anchors[${index}].field 必须是字符串`);
      }
      if (!Array.isArray(record["chunkIds"])) {
        throw new BusinessError("INVALID_REQUEST", `anchors[${index}].chunkIds 必须是字符串数组`);
      }
      return {
        field: record["field"] as SurveyFieldAnchor["field"],
        chunkIds: record["chunkIds"] as string[],
        ...(Array.isArray(record["evidenceIds"])
          ? { evidenceIds: record["evidenceIds"] as string[] }
          : {}),
      };
    });
  }
  return patch;
}

function readStringField(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** target benchmark 发现类请求体的 targetCount（可选；提供但非法 → 400） */
function readTargetCount(body: Record<string, unknown>): number | undefined {
  const raw = body["targetCount"];
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new BusinessError("INVALID_REQUEST", `targetCount 必须是 1–100 的整数：${String(raw)}`);
  }
  return value;
}

/** target.benchmark 请求体 target 组装（口径同 workflow targetBenchmarkStage） */
function benchmarkTargetSpecOf(project: {
  documentType?: string;
  targetProfile?: string;
  targetVenue?: string;
  researchField?: string;
}): BenchmarkTargetSpec {
  return {
    documentType: project.documentType ?? "",
    targetProfile: project.targetProfile ?? "",
    ...(project.targetVenue !== undefined && project.targetVenue.trim() !== ""
      ? { targetVenue: project.targetVenue.trim() }
      : {}),
    researchField: project.researchField?.trim() ?? "",
  };
}

/** 冻结语料的有效条目数（未 excluded；discover 响应与 stage 口径一致） */
function effectiveBenchmarkPapers(papers: ReadonlyArray<{ excluded?: unknown }>): number {
  return papers.filter((paper) => paper.excluded === undefined).length;
}

/** POST /survey/synthesis/build 请求体的 kinds 过滤（非法值 → 400；缺省全部七类） */
function readSynthesisKinds(body: Record<string, unknown>): SurveySynthesisKind[] | undefined {
  const raw = body["kinds"];
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BusinessError("INVALID_REQUEST", "kinds 必须是非空字符串数组（不指定则构建全部七类）");
  }
  return raw.map((kind, index) => {
    if (typeof kind !== "string") {
      throw new BusinessError("INVALID_REQUEST", `kinds[${index}] 必须是字符串`);
    }
    if (!(SURVEY_SYNTHESIS_KINDS as readonly string[]).includes(kind)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `未知的 synthesis kind「${kind}」（合法值：${SURVEY_SYNTHESIS_KINDS.join(" / ")}）`,
      );
    }
    return kind as SurveySynthesisKind;
  });
}

// ---- M10.1 ingestion 辅助 ----

type IngestionSummaryResponse =
  | { status: "pending"; kind: "pdf" }
  | ReturnType<typeof summarizeDocument> & { blocks?: unknown[] };

/** ParsedDocument → HTTP 汇总投影（includeBlocks 时附带块，有界） */
function ingestionResponseOf(document: ParsedDocument, includeBlocks = false): IngestionSummaryResponse {
  const summary = summarizeDocument(document);
  if (!includeBlocks) {
    return summary;
  }
  // 全量 blocks 可能很大：截断到 500 块 + truncatedBlocks 计数（行级数据走 /records）
  const MAX_RESPONSE_BLOCKS = 500;
  const blocks = document.blocks.slice(0, MAX_RESPONSE_BLOCKS);
  return {
    ...summary,
    blocks,
    ...(document.blocks.length > MAX_RESPONSE_BLOCKS
      ? { truncatedBlocks: document.blocks.length - MAX_RESPONSE_BLOCKS }
      : {}),
  };
}

/** 可选正整数 query 参数（缺省 undefined；提供但非法 → 400） */
function readOptionalPositiveIntParam(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new BusinessError("INVALID_REQUEST", `查询参数必须是正整数：${raw}`);
  }
  return value;
}

/** 可选正整数字段（缺省 undefined；非正整数 → 400） */
function readOptionalPositiveInt(body: Record<string, unknown>, field: string): number | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new BusinessError("INVALID_REQUEST", `字段 ${field} 必须是正整数`);
  }
  return value;
}

function requireEnumField<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new BusinessError("INVALID_REQUEST", `字段 ${field} 只能是 ${allowed.join(" / ")}`);
}

function requireEnumParam<T extends string>(value: string, allowed: readonly T[], param: string): T {
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new BusinessError("INVALID_REQUEST", `查询参数 ${param} 只能是 ${allowed.join(" / ")}`);
}

function readPayloadField(
  body: Record<string, unknown>,
  field: string,
): Record<string, unknown> | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BusinessError("INVALID_REQUEST", `字段 ${field} 必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

function readWorkflowKind(body: Record<string, unknown>): WorkflowKind {
  const kind = body["kind"];
  if (kind === undefined) {
    return "idea_to_paper";
  }
  if (isWorkflowKind(kind)) {
    return kind;
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 kind 只能是 ${WORKFLOW_KINDS.join("、")}（缺省 idea_to_paper）`,
  );
}

/**
 * M11.2.1：kind 缺省时回落到 project.workflowKind（创建时经 documentType 派生
 * 并落 project.json——后端是 documentType → workflowKind 映射的最终事实源；
 * 旧项目无该字段 → idea_to_paper，与既有缺省语义一致）。
 */
function resolveWorkflowKind(
  body: Record<string, unknown>,
  project: { workflowKind?: import("./project/ProjectStore.js").ProjectWorkflowKind },
): WorkflowKind {
  if (body["kind"] === undefined) {
    return project.workflowKind ?? "idea_to_paper";
  }
  return readWorkflowKind(body);
}

/**
 * M11.1.4 topic_survey 的可选范围参数（随 run request 持久化；topic 本体 =
 * project.title，语言 = project.language，不重复传）。年份 / 篇幅 / 期刊只是
 * 检索与规划意图（prompt 注入），不是硬过滤——复用既有 settings，不建 tuning knobs。
 */
function readSurveyScopeFields(body: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of ["yearFrom", "yearTo"] as const) {
    const value = body[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1900 || value > 2100) {
      throw new BusinessError("INVALID_REQUEST", `字段 ${key} 必须是 1900-2100 的整数年份`);
    }
    fields[key] = value;
  }
  const yearFrom = fields["yearFrom"];
  const yearTo = fields["yearTo"];
  if (typeof yearFrom === "number" && typeof yearTo === "number" && yearFrom > yearTo) {
    throw new BusinessError("INVALID_REQUEST", "yearFrom 不能大于 yearTo");
  }
  for (const key of ["targetLength", "targetJournal"] as const) {
    const value = body[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new BusinessError("INVALID_REQUEST", `字段 ${key} 必须是非空字符串`);
    }
    fields[key] = value.trim().slice(0, 200);
  }
  return fields;
}

/**
 * 语言润色策略（M5.4；idea_to_paper / existing_paper_improvement 专用）：
 * 缺省 suggest_only（显式写入 request）；非法值 400；existing_paper_review 携带即 400。
 */
function readStylePolicyField(body: Record<string, unknown>, kind: WorkflowKind): StylePolicy | undefined {
  const value = body["stylePolicy"];
  if (kind === "existing_paper_review" || kind === "topic_survey") {
    if (value !== undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        kind === "topic_survey"
          ? "topic_survey（综述研究）不涉及稿件润色，不接受 stylePolicy；语言润色只在 Improvement / Idea-to-Paper 工作流可用"
          : "existing_paper_review（Quick Review）是只读流程，不接受 stylePolicy；语言润色只在 Improvement / Idea-to-Paper 工作流可用",
      );
    }
    return undefined;
  }
  if (value === undefined) {
    return DEFAULT_STYLE_POLICY;
  }
  if (isStylePolicy(value)) {
    return value;
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 stylePolicy 只能是 ${STYLE_POLICIES.join("、")}（缺省 ${DEFAULT_STYLE_POLICY}）`,
  );
}

/**
 * M14.9.3 审稿目的（可选）：缺省不写入 request（= author_manuscript，行为不变）；只有 idea_to_paper 接受
 * published_paper_assessment（第三方已发表论文只读评估）；其他工作流 / 非法值 400——已有论文返修等作者稿件
 * 流程不得借只读口径放宽实验事实守卫。
 */
function readReviewPurposeField(body: Record<string, unknown>, kind: WorkflowKind): ReviewPurpose | undefined {
  const value = body["reviewPurpose"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(REVIEW_PURPOSES as readonly string[]).includes(value)) {
    throw new BusinessError("INVALID_REQUEST", `字段 reviewPurpose 只能是 ${REVIEW_PURPOSES.join("、")}`);
  }
  if (value === "published_paper_assessment" && kind !== "idea_to_paper") {
    throw new BusinessError("INVALID_REQUEST", `reviewPurpose=published_paper_assessment 只适用于 idea_to_paper 只读评估（当前 ${kind}）`);
  }
  return value as ReviewPurpose;
}

/** 语义核验模式（existing_paper_review 专用）：非法值 400；缺省 off（新 run 默认关闭） */
function readCitationSemanticMode(body: Record<string, unknown>): CitationSemanticMode {
  const value = body["citationSemanticMode"];
  if (value === undefined) {
    return DEFAULT_CITATION_SEMANTIC_MODE;
  }
  if (isCitationSemanticMode(value)) {
    return value;
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 citationSemanticMode 只能是 ${CITATION_SEMANTIC_MODES.join("、")}（缺省 ${DEFAULT_CITATION_SEMANTIC_MODE}）`,
  );
}

/** M15.12 B1：PaperMap 摘要模式（缺省 per-section = 旧行为） */
function readPaperMapSummaryModeField(body: Record<string, unknown>): PaperMapSummaryMode {
  const value = body["paperMapSummaryMode"];
  if (value === undefined || isPaperMapSummaryMode(value)) {
    return value ?? "per-section";
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 paperMapSummaryMode 只能是 ${PAPER_MAP_SUMMARY_MODES.join("、")}（缺省 per-section）`,
  );
}

/** M15.12 B2：全文级 Goal–Method–Claim–Evidence pass（缺省 off = 旧行为） */
function readGlobalReviewModeField(body: Record<string, unknown>): GlobalReviewMode {
  const value = body["globalReviewMode"];
  if (value === undefined || isGlobalReviewMode(value)) {
    return value ?? "off";
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 globalReviewMode 只能是 ${GLOBAL_REVIEW_MODES.join("、")}（缺省 off）`,
  );
}

/** M15.13 A2：分节审阅调用分配模式（缺省 per-section = 旧行为） */
function readSectionReviewModeField(body: Record<string, unknown>): SectionReviewMode {
  const value = body["sectionReviewMode"];
  if (value === undefined || isSectionReviewMode(value)) {
    return value ?? "per-section";
  }
  throw new BusinessError(
    "INVALID_REQUEST",
    `字段 sectionReviewMode 只能是 ${SECTION_REVIEW_MODES.join("、")}（缺省 per-section）`,
  );
}

/** M15.12 B3：top-K 优先视图（缺省不写 request = 关闭） */
function readPriorityViewField(body: Record<string, unknown>): boolean {
  const value = body["priorityView"];
  if (typeof value === "boolean") {
    return value;
  }
  throw new BusinessError("INVALID_REQUEST", "字段 priorityView 只能是布尔值（缺省 false）");
}

/** PATCH 请求体中的可选 title（重命名；非字符串或空串视为不修改） */
function readOptionalTitle(body: Record<string, unknown>): string | undefined {
  const value = body["title"];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * 永久删除项目（仅已归档；无进行中任务）：
 * 前置校验 → 释放 Runtime 内该项目的 idle Agent Session → 删除整个工作区目录。
 */
async function permanentlyDeleteProject(services: Services, projectId: string): Promise<void> {
  const project = await services.projects.getRequired(projectId);
  if (project.archivedAt === undefined) {
    throw new ProjectNotArchivedError(projectId);
  }
  if (await services.orchestrator.hasActiveRun(projectId)) {
    throw new ProjectBusyError("当前项目仍有进行中的任务，请先完成或取消任务后再删除。");
  }
  // Runtime 会话清理：Workspace 删除后进程内不能长期保留该论文上下文
  try {
    await services.runtime.releaseProjectSessions?.(projectId);
  } catch (error) {
    // 会话清理失败不阻塞删除（目录已是事实源的全部）；仅记录
    console.error(`[http] 释放项目 Runtime 会话失败（projectId=${projectId}）:`, error);
  }
  await services.projects.delete(projectId);
}

function sendBusinessError(res: ServerResponse, error: BusinessError): void {
  sendJson(res, error.httpStatus, {
    status: "error",
    error: {
      code: error.code,
      message: error.message,
      ...(error.detail !== undefined ? { detail: error.detail } : {}),
    },
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/** 外部意见的「涉及章节」候选（M5.7：大纲优先；无大纲时 manuscript 内非 main 的 tex） */
async function externalInstructionSectionOptions(
  stack: ServiceStack,
  projectId: string,
): Promise<string[]> {
  const outline = await stack.manuscript.loadOutline(projectId);
  if (outline !== null && outline.sections.length > 0) {
    return outline.sections.map((section) => `sections/${section.file}`);
  }
  try {
    const files = await collectLatexFiles(stack.projects.manuscriptDir(projectId));
    return files.sections.map((file) => file.relativePath);
  } catch {
    return [];
  }
}

function sendMethodNotAllowed(res: ServerResponse, allowed: string, method: string): void {
  res.setHeader("Allow", allowed);
  sendJson(res, 405, { status: "method_not_allowed", method });
}

/**
 * 子路径已知但方法不对 → 405（带 Allow）；子路径未知 → 交给上层 404。
 * 用于 citations / paper 这类「一个资源前缀下多个动作」的路由组。
 */
function sendMethodNotAllowedIfKnown(
  res: ServerResponse,
  method: string,
  rest: string,
  allowedByPath: Record<string, string>,
): boolean {
  const allowed = allowedByPath[rest];
  if (allowed === undefined) {
    return false;
  }
  sendMethodNotAllowed(res, allowed, method);
  return true;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
