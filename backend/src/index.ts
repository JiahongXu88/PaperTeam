import { ChatGPTPlan } from "./settings/ChatGPTPlan.js";
import { ConfigError, loadConfig } from "./config/config.js";
import { applyEnvFile, findEnvFile } from "./config/envFile.js";
import { createBackendHttpServer } from "./httpServer.js";
import { LatexCompiler } from "./latex/LatexCompiler.js";
import { ProjectStore } from "./project/ProjectStore.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PiRuntimeAdapter, parseModelSpec } from "./runtime/PiRuntimeAdapter.js";
import { GlobalBudgetLedger } from "./runtime/globalBudgetLedger.js";
import { createWorkspaceGuardPolicy, createWorkspaceGuardTools } from "./runtime/pi/workspaceGuard.js";
import { createScriptedRuntime } from "./runtime/scriptedRuntime.js";
import { RuntimeStatusService } from "./runtime/statusService.js";
import type { AgentRuntime, RuntimeHealth } from "./runtime/types.js";
import { CustomProviderStore } from "./settings/CustomProviderStore.js";
import { applyStoredApiChannels } from "./settings/apiChannels.js";
import { ModelSettingsService, registerStoredCustomProviders } from "./settings/ModelSettingsService.js";
import { ScriptedVisionRuntime } from "./vision/scriptedVisionRuntime.js";
import { ModelSettingsStore, resolveStartupModelSpec } from "./settings/ModelSettingsStore.js";
import { initResearchNetwork } from "./network/researchNetworkBootstrap.js";
import { buildServiceStack } from "./serviceStack.js";
import { SkillRegistry } from "./skills/SkillRegistry.js";
import { ReadinessProbe } from "./runtime/readiness.js";
import { SkillSummaryService } from "./skills/SkillSummaryService.js";
import { createScholarlyTools } from "./skills/scholarlyTools.js";
import { createRetrieveLibraryTool } from "./retrieval/tools.js";
import { evidenceToolsForRole } from "./evidence/tools.js";
import {
  createExistingPaperDefinition,
  createExistingPaperReviewDefinition,
  createIdeaToPaperDefinition,
  createTopicSurveyDefinition,
  createThesisFromPapersDefinition,
} from "./workflow/definitions.js";
import { WorkflowOrchestrator } from "./workflow/WorkflowOrchestrator.js";
import { WorkflowRunStore } from "./workflow/runStore.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * PaperTeam Backend 启动入口。
 *
 * 启动流程：
 *   1. 加载 .env（可选，仅补缺，不覆盖真实环境变量）
 *   2. 加载并校验配置
 *   3. 装配 PiRuntimeAdapter（in-process SDK；无 Gateway 子进程 / 端口 / 握手）
 *   4. 执行一次 Runtime 健康检查并输出结果（模型就绪度独立报告）
 *   5. 装配 WorkflowOrchestrator 并恢复中断的 WorkflowRun（checkpoint 恢复）
 *   6. 启动 HTTP 服务；shutdown 时先停编排器再收敛 Runtime 在途 run
 */

export async function startBackend(): Promise<void> {
  console.log("PaperTeam Backend starting...");

  loadDotEnvBestEffort();

  // 测试专用 seam：PAPERTEAM_TEST_RUNTIME=scripted 时用确定性脚本 Runtime 替换
  // PiRuntimeAdapter（浏览器级 E2E 驱动完整真实链路：编排器 / checkpoint / SSE /
  // HTTP / React 全部真实，只有「模型输出」是脚本）。正式环境不设置该变量。
  const useScriptedRuntime = process.env["PAPERTEAM_TEST_RUNTIME"]?.trim() === "scripted";
  // M14.3 测试专用 seam：与 scripted runtime 同族——浏览器 E2E 的 HITL resume
  // 允许显式声明 actor=test_fixture（决定台账如实记录 actorKind；不设置 = 生产
  // 拒绝该 actor，语义不变）。
  const allowTestFixtureActor = process.env["PAPERTEAM_TEST_ALLOW_FIXTURE_ACTOR"]?.trim() === "1";
  // M10.2 测试专用 seam：PAPERTEAM_TEST_VISION=scripted 时 Vision 分析用确定性
  // 假模型（不访问任何真实模型；链路其余部分全部真实）
  const useScriptedVision = process.env["PAPERTEAM_TEST_VISION"]?.trim() === "scripted";

  let config;
  try {
    config = loadConfig();
    if (!["allow","deny"].includes(process.env["PAPERTEAM_RESEARCH_EGRESS"] ?? "allow"))
      throw new Error("PAPERTEAM_RESEARCH_EGRESS must be allow or deny");
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`配置加载失败：${error.message}`);
    }
    throw error;
  }

  console.log(`  env:          ${config.env}`);
  if (useScriptedRuntime) {
    console.log(`  runtime:      SCRIPTED（PAPERTEAM_TEST_RUNTIME=scripted，测试专用：不访问任何模型）`);
  }
  console.log(`  runtime:      pi（in-process，@earendil-works/pi-coding-agent）`);
  console.log(`  pi:           model=${config.pi.model ?? "(未配置)"} agentDir=${config.pi.agentDir}`);
  console.log(`  projectsRoot: ${config.projectsRoot}`);
  console.log(`  agents:       researcher=${config.agents.researcher} writer=${config.agents.writer} reviewer=${config.agents.reviewer} citation=${config.agents.citation}`);

  // Skill Registry：安装仓库内审计过的 seed（pin revision + LICENSE +
  // PROVENANCE）到 PaperTeam 数据目录的 Skill Store；按角色注入 Pi Session。
  const skillRegistry = new SkillRegistry({
    storeRoot: join(config.runtimeRoot, "skills"),
    disabledSkillIds: config.skills.disabledSkillIds,
    log: (message) => console.log(message),
  });
  const installedSkills = await skillRegistry.ensureInstalled();
  console.log(
    `  skills:       ${installedSkills.length} 个已安装（${installedSkills
      .map((s) => `${s.id}@${s.contentHash.slice(0, 8)}${s.disabledByConfig ? "(disabled)" : ""}`)
      .join(", ")}）`,
  );

  // 受控学术检索工具（paper-search skill 的工具面）：闭包延迟引用 stack，
  // 保证与 CitationIntegrityService 共享同一个 resolver（缓存 / telemetry）
  let stackRef: ReturnType<typeof buildServiceStack> | undefined;
  // 启动即解析生效模型：env（PAPERTEAM_PI_MODEL，含 .env）> Settings
  // 保存的本地偏好（<runtimeRoot>/settings/model.json）——否则重启后 stored
  // 配置只有展示、Runtime 仍 not_configured
  const modelSettingsStore = new ModelSettingsStore({
    settingsDir: join(config.runtimeRoot, "settings"),
  });
  const effectiveModelSpec = await resolveStartupModelSpec(config.pi.model, modelSettingsStore);
  // 共享 ModelRuntime：adapter 与 ModelSettingsService 用同一实例，
  // Settings 保存/清除 Key（login/logout）后 adapter 立即可见（同一 credential store）
  const modelRuntime = await ModelRuntime.create({
    authPath: join(config.pi.agentDir, "auth.json"),
    modelsPath: join(config.pi.agentDir, "models.json"),
  });
  const chatgpt = config.host === "127.0.0.1" && config.pi.agentDir === join(config.runtimeRoot,"runtime","pi","agent")
    ? await ChatGPTPlan.create(modelRuntime,config.pi.agentDir) : undefined;
  // Settings UI 添加的自定义提供商：先于 adapter 解析启动模型注入 Runtime
  const customProviderStore = new CustomProviderStore({
    settingsDir: join(config.runtimeRoot, "settings"),
  });
  const customProviderCount = await registerStoredCustomProviders(modelRuntime, customProviderStore, (message) =>
    console.log(message),
  );
  if (customProviderCount > 0) {
    console.log(`  providers:    ${customProviderCount} 个自定义提供商已注入 Runtime`);
  }
  // Z.AI API 通道：存储的 general_api 绑定同样先于 adapter 解析启动模型注入
  // （Pi provider baseUrl override；与 Settings 保存 / Test Connection 同一 resolver）
  await applyStoredApiChannels(modelRuntime, modelSettingsStore, (message) => console.log(message));
  // M12 A7：TargetProfile 的 method/writing 摘要模型——生效默认模型（文本即可）
  // 目录命中 + 凭据确认才装配；否则两维如实 UNAVAILABLE（不伪造、不阻塞）
  let targetSummaryModel: import("./target/TargetProfileService.js").TargetSummaryModel | undefined;
  if (effectiveModelSpec !== undefined) {
    const parsedSpec = parseModelSpec(effectiveModelSpec);
    if (parsedSpec !== undefined) {
      const catalogEntry = modelRuntime.getModel(parsedSpec.provider, parsedSpec.modelId);
      if (catalogEntry !== undefined && modelRuntime.hasConfiguredAuth(parsedSpec.provider)) {
        targetSummaryModel = { caller: modelRuntime, catalogEntry, spec: effectiveModelSpec };
      }
    }
  }
  // scripted 实现含 no-op reconfigure / unknown 模型状态；两边都满足
  // AgentRuntime ∩ ModelSettingsRuntime，下游（服务栈 / Settings）无需感知差异
  const runtime: AgentRuntime & import("./settings/ModelSettingsService.js").ModelSettingsRuntime =
    useScriptedRuntime
      ? createScriptedRuntime().runtime
      : new PiRuntimeAdapter({
          ...(effectiveModelSpec !== undefined ? { modelSpec: effectiveModelSpec } : {}),
          ...(config.pi.apiKey !== undefined ? { apiKey: config.pi.apiKey } : {}),
          agentDir: config.pi.agentDir,
          workspaceRoot: config.projectsRoot,
          runTimeoutMs: config.pi.runTimeoutMs,
          ...(config.pi.executionTimeoutMs !== undefined
            ? { executionTimeoutMs: config.pi.executionTimeoutMs }
            : {}),
          // M10.4.4 first-activity watchdog（恒有默认值，直接透传；0 = 关闭）
          firstActivityTimeoutMs: config.pi.firstActivityTimeoutMs,
          ...(config.pi.queueTimeoutMs !== undefined
            ? { queueTimeoutMs: config.pi.queueTimeoutMs }
            : {}),
          ...(config.pi.sessionTimeoutMs !== undefined
            ? { sessionTimeoutMs: config.pi.sessionTimeoutMs }
            : {}),
          ...(config.pi.initTimeoutMs !== undefined
            ? { initTimeoutMs: config.pi.initTimeoutMs }
            : {}),
          // M5.2 全局并发与有界受理（恒有默认值，直接透传）
          maxConcurrentRuns: config.pi.maxConcurrentRuns,
          maxQueuedRuns: config.pi.maxQueuedRuns,
          // M5.2 长程治理：rotation fallback / 会话 TTL / 容量 / 输出预留
          maxRunsPerSession: config.pi.maxRunsPerSession,
          sessionIdleTtlMs: config.pi.sessionIdleTtlMs,
          maxSessions: config.pi.maxSessions,
          ...(config.pi.outputReserveTokens !== undefined
            ? { outputReserveTokens: config.pi.outputReserveTokens }
            : {}),
          modelRuntime,
          // M5.7 per-Agent 模型：Settings 保存的 override（model.json agents 字段）
          // 在初始化 / reconfigure 时经此回调读取；null/缺省键 = 继承默认模型
          agentModelSpecs: async () => (await modelSettingsStore.load()).agents ?? {},
          // 只有 role + contextScope 路由到、installed 且完整性 ok 的 skill 版本快照进入
          // 对应会话（progressive disclosure；M5.3 版本固定于 generation）
          roleSkills: (role, scope, language) => skillRegistry.skillAssignmentsFor(role, scope, language),
          roleCustomTools: (role, projectId) => {
            const tools = [];
            if ((role === "researcher" || role === "citation") && stackRef !== undefined) {
              tools.push(
                ...createScholarlyTools(
                  stackRef.citationIntegrity.scholarlyResolver,
                  stackRef.discovery,
                  // M7.1a：仅 researcher 绑定项目（检索写缓存 + save_candidates）；
                  // citation 保持纯检索/核验，不持有候选保存面
                  role === "researcher" ? projectId : undefined,
                ),
              );
            }
            // M6.4 retrieve_library：按会话绑定的 projectId 闭包构造（项目隔离
            // 由构造边界保证，Agent 无法指定其他项目）；最小接线——工具只注册，
            // 不改 Writer/Reviewer workflow，不自动检索
            if (
              (role === "researcher" || role === "writer" || role === "reviewer") &&
              stackRef !== undefined &&
              projectId !== undefined
            ) {
              tools.push(createRetrieveLibraryTool(stackRef.retrieval, projectId));
            }
            // M6.5 Evidence 工具面（权限矩阵唯一事实源 evidenceToolsForRole）：
            // researcher = get_chunk + propose_evidence + evidence_query；
            // reviewer/citation = get_chunk + evidence_query；writer = evidence_query。
            // 全部只读或只入候选队列——EvidenceStore 写路径仍在 grounding 管道。
            if (stackRef !== undefined && projectId !== undefined) {
              tools.push(
                ...evidenceToolsForRole(
                  role,
                  {
                    chunkAccess: stackRef.chunkAccess,
                    grounding: stackRef.evidenceGrounding,
                    evidence: stackRef.evidence,
                  },
                  projectId,
                ),
              );
            }
            return tools;
          },
          // M13.5.4 工作区隔离：Agent 文件工具只能看项目目录（+ skill 快照只读根），
          // experiments/ 与 workflow/ 整体不可见，EXPERIMENT_PACKAGE 来源文件不可见；
          // 来源清单不可用时整个 sources/ 不可见（fail closed）；写入只限 manuscript/。
          // 授权实验数据的唯一入口仍是 experimentPackages.workflowContext（结构化 prompt）。
          workspaceGuard: async ({ projectId, cwd, skillDirs, toolNames }) => {
            let protectedSourceIds: string[] = [];
            let protectAllSources = false;
            if (projectId !== undefined) {
              if (stackRef === undefined) {
                protectAllSources = true;
              } else {
                try {
                  protectedSourceIds = (await stackRef.sources.list(projectId))
                    .filter((item) => item.origin === "EXPERIMENT_PACKAGE")
                    .map((item) => item.sourceId);
                } catch (error) {
                  protectAllSources = true;
                  console.warn(
                    `[workspace-guard] 读取项目 ${projectId} 来源清单失败，整个 sources/ 对 Agent 不可见：${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
            }
            return createWorkspaceGuardTools(
              createWorkspaceGuardPolicy({ projectDir: cwd, readOnlyRoots: skillDirs, protectedSourceIds, protectAllSources }),
              {
                cwd,
                toolNames,
                // M15 长程 A2：Agent 写入日志（review.snapshot 据此拒绝吸收未经契约校验的 Agent 改动）。
                // stack 未就绪时无法记录 → 拒绝写入（fail closed），不让无记录写入存在
                onWrite: async (absPath, content) => {
                  if (projectId === undefined) return;
                  if (stackRef === undefined) throw new Error("Agent 写入日志不可用：拒绝写入");
                  await stackRef.revisions.agentWriteJournal.record(projectId, absPath, content);
                },
              },
            );
          },
        });

  // M13.8 Research 网络代理：env PAPERTEAM_RESEARCH_PROXY_URL > settings/network.json > 直连。
  // 只注入学术检索 / 全文下载 / 元数据核验的 HTTP 客户端（buildServiceStack.researchFetch）；
  // 模型 Runtime / 网关 / 本机 API / docling 不经过它（不触碰进程全局 dispatcher）。
  // M15.8.1：装配抽到 network/researchNetworkBootstrap.ts，与真实运行脚本共用同一套
  // 初始化（脚本漏配曾致 M15.8 全程直连、19 篇全文获取失败）。
  const researchNet = await initResearchNetwork({
    settingsDir: join(config.runtimeRoot, "settings"),
    ...(config.research.proxyUrl !== undefined ? { envProxyUrl: config.research.proxyUrl } : {}),
    hints: {
      ...(config.search.openalexMailto !== undefined ? { openalexMailto: config.search.openalexMailto } : {}),
      ...(config.search.semanticScholarApiKey !== undefined
        ? { semanticScholarApiKey: config.search.semanticScholarApiKey }
        : {}),
      ...(config.citation.contactEmail !== undefined ? { crossrefMailto: config.citation.contactEmail } : {}),
    },
    log: (message) => console.log(message),
  });
  const researchRouter = researchNet.router;
  const networkSettings = researchNet.networkSettings;
  const projects = new ProjectStore({ root: config.projectsRoot });
  const latex = new LatexCompiler({ timeoutMs: config.latex.compileTimeoutMs });
  const stack = buildServiceStack({
    runtime,
    projects,
    latex,
    latexTimeoutMs: config.latex.compileTimeoutMs,
    thesisCompileTimeoutMs: config.latex.thesisCompileTimeoutMs,
    agentIds: config.agents,
    stageTimeoutMs: config.workflow.stageTimeoutMs,
    stageMaxAttempts: config.workflow.stageMaxAttempts,
    writing: { argumentUnits: config.workflow.argumentUnitWriting },
    // M14.4：run 级模型预算（0 = 不限制；RunBudgetLedgerRuntime 装饰 runtime）
    ...(config.workflow.maxModelCallsPerRun > 0 || config.workflow.maxRunTokensPerRun > 0
      ? {
          runBudget: {
            maxModelCallsPerRun: config.workflow.maxModelCallsPerRun,
            maxRunTokensPerRun: config.workflow.maxRunTokensPerRun,
          },
        }
      : {}),
    // M14.9.1 C1：任务级（跨 run / 跨进程）预算账本——外层任务的所有 run 与脚本共享一个硬上限
    ...(config.workflow.globalBudget !== undefined
      ? {
          globalBudget: {
            ledger: new GlobalBudgetLedger({
              path: config.workflow.globalBudget.ledgerPath,
              limits: { maxCalls: config.workflow.globalBudget.maxCalls, maxTokens: config.workflow.globalBudget.maxTokens },
              label: "PaperTeam backend",
            }),
            outputReserveTokens: config.workflow.globalBudget.outputReserveTokens,
          },
        }
      : {}),
    longRunTimeoutMs: config.pi.longRunTimeoutMs,
    review: {
      maxRevisionRounds: config.review.maxRevisionRounds,
      academicPassScore: config.review.academicPassScore,
      styleRiskMax: config.review.styleRiskMax,
      academicConfirmationBand: config.review.academicConfirmationBand,
      academicConfirmationSamples: config.review.academicConfirmationSamples,
      reviewConcurrency: config.review.reviewConcurrency,
      reviewSectionLimit: config.review.reviewSectionLimit,
      incrementalUnitReuse: config.review.incrementalUnitReuse,
      inputMode: config.review.inputMode,
      neutralityPolicy: config.review.neutralityPolicy,
      unitContextPolicy: config.review.unitContextPolicy,
      unitDependencyBudgetChars: config.review.unitDependencyBudgetChars,
      claimAudit: config.review.claimAudit,
      claimRecheckMaxCalls: config.review.claimRecheckMaxCalls,
      findingRecheckMaxCalls: config.review.findingRecheckMaxCalls,
      claimStage: config.review.claimStage,
      wholePaperSynthesis: config.review.wholePaperSynthesis,
      wholePaperMaxChars: config.review.wholePaperMaxChars,
      academicStyleAudit: config.review.academicStyleAudit,
      academicStyleAuditMaxCalls: config.review.academicStyleAuditMaxCalls,
      academicStyleMaxAutoRewrites: config.review.academicStyleMaxAutoRewrites,
      academicStyleAuditBatchChars: config.review.academicStyleAuditBatchChars,
      academicStyleAuditBatchUnits: config.review.academicStyleAuditBatchUnits,
      academicStyleParagraphCaveat: config.review.academicStyleParagraphCaveat,
      academicStyleParagraphCaveatMaxParagraphs: config.review.academicStyleParagraphCaveatMaxParagraphs,
      stageCallReserve: config.review.stageCallReserve,
      candidateShadow: config.review.candidateShadow,
      revisionTask: config.review.revisionTask,
    },
    summaryConcurrency: config.review.summaryConcurrency,
    // M14.3 测试 seam：仅显式设置 PAPERTEAM_TEST_ALLOW_FIXTURE_ACTOR=1 时开启
    //（与 scripted runtime 同族；缺省不设置 = 生产拒绝 test_fixture actor）
    ...(allowTestFixtureActor ? { thesis: { allowTestFixtureActor: true } } : {}),
    citation: {
      metadataEnabled: config.citation.metadataEnabled,
      maxMetadataLookups: config.citation.maxMetadataLookups,
      metadataTimeoutMs: config.citation.metadataTimeoutMs,
      ...(config.citation.contactEmail ? { contactEmail: config.citation.contactEmail } : {}),
    },
    search: config.search,
    researchFetch: process.env["PAPERTEAM_RESEARCH_EGRESS"] === "deny"
      ? async () => { throw new Error("RESEARCH_EGRESS_DENIED"); }
      : researchRouter.fetch,
    fullText: { batchConcurrency: config.fullText.batchConcurrency },
    // M10.2 Vision 模型接入：scripted seam（测试）或共享 ModelRuntime（生产，
    // 与 adapter / ModelSettingsService 同一实例）。偏好解析：显式 visionModel
    // 设置 > 生效默认模型（env PAPERTEAM_PI_MODEL > settings model.json）。
    vision: useScriptedVision
      ? {
          modelRuntime: new ScriptedVisionRuntime(),
          modelCandidates: () => ({ visionModel: "scripted/vision-mock" }),
        }
      : {
          modelRuntime,
          modelCandidates: async () => {
            const stored = await modelSettingsStore.load();
            return {
              visionModel: stored.visionModel,
              defaultModel: effectiveModelSpec,
            };
          },
        },
    ...(config.pdf.pythonCommand !== undefined ? { pdfPythonCommand: config.pdf.pythonCommand } : {}),
    ...(config.pdf.doclingPythonCommand !== undefined
      ? { doclingPythonCommand: config.pdf.doclingPythonCommand }
      : {}),
    doclingMaxConcurrency: config.ingestion.doclingConcurrency,
    doclingLimits: {
      timeoutMs: config.ingestion.doclingTimeoutMs,
      idleTimeoutMs: config.ingestion.doclingIdleTimeoutMs,
      warmupTimeoutMs: config.ingestion.doclingWarmupTimeoutMs,
      modelPreflight: config.ingestion.doclingModelPreflight,
    },
    ...(targetSummaryModel !== undefined ? { targetSummaryModel } : {}),
    // M15.16：Target 面板「证据审计（实验性）」——PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED
    // 缺省 false（不装配服务；既有 Review / Target / Gate 路径零改动）
    ...(config.target.evidenceAuditEnabled ? { targetEvidenceAuditEnabled: true } : {}),
    // M13.3 实验包语义理解：与 Test Connection / 真实任务同一 ModelRuntime；
    // 默认模型按调用时读取存储偏好（UI 保存切换后即时生效），回落启动快照
    experimentSemanticModel: {
      runtime: modelRuntime,
      defaultModel: async () => (await modelSettingsStore.load()).model ?? effectiveModelSpec,
    },
    log: (message) => console.log(message),
  });
  // Existing-LaTeX 导入器：栈内单例（projectImport 的 format=latex 路径与
  // POST /api/projects/:id/import 共用；此处只取引用）
  const importer = stack.latexImport;
  stackRef = stack;

  // 中文简介：模型可用时补齐（一次生成、持久化；失败保持 summary_pending）。
  // scripted 测试栈跳过（输出无意义且会污染 skill store）
  const skillSummaries = new SkillSummaryService({
    registry: skillRegistry,
    runtime,
    agentId: config.agents.researcher,
    log: (message) => console.log(message),
  });
  if (!useScriptedRuntime) {
    void skillSummaries
      .generateMissing()
      .then(({ generated, failed }) => {
        if (generated.length > 0 || failed.length > 0) {
          console.log(
            `  skills:       中文简介 generated=${generated.length} pending=${failed.length}`,
          );
        }
      })
      .catch(() => {});
  }

  const health = await runtime.healthCheck();
  reportRuntimeHealth(health);

  // PDF 解析依赖自检：缺失不阻塞启动（导入时给结构化 503 + 安装指引），但要在启动日志里说清楚
  const pdfToolchain = await stack.paperParser.checkAvailability();
  console.log(
    pdfToolchain.available
      ? `  pdf parser:   ready（${pdfToolchain.command} ${pdfToolchain.args.join(" ")}，Python ${pdfToolchain.pythonVersion}，pymupdf ${pdfToolchain.pymupdfVersion}）`
      : `  pdf parser:   不可用 —— ${pdfToolchain.detail}（可运行 npm run doctor 检查）`,
  );

  // Runtime 诊断（GET /api/runtime/status）
  const runtimeStatus = new RuntimeStatusService({
    runtime,
    agentIds: config.agents,
    pdfParser: stack.paperParser,
    log: (message) => console.log(message),
  });

  const orchestrator = new WorkflowOrchestrator({
    projects,
    runStore: new WorkflowRunStore(projects, { log: (message) => console.log(message) }),
    definitionFactory: (kind) => {
      switch (kind) {
        case "idea_to_paper":
          return createIdeaToPaperDefinition(stack.workflowServices);
        case "existing_paper_improvement":
          return createExistingPaperDefinition(stack.workflowServices);
        case "existing_paper_review":
          return createExistingPaperReviewDefinition(stack.workflowServices);
        case "topic_survey":
          return createTopicSurveyDefinition(stack.workflowServices);
        case "thesis_from_papers":
          return createThesisFromPapersDefinition(stack.workflowServices);
      }
    },
    log: (message) => console.log(message),
  });

  // 进程重启后：恢复中断的 WorkflowRun（依据 checkpoint，不依赖对话历史）
  const recovered = await orchestrator.recoverInterruptedRuns();
  if (recovered.length > 0) {
    console.log(`  workflow:     恢复 ${recovered.length} 个中断的 WorkflowRun`);
  }

  // Model Settings：env（PAPERTEAM_PI_*）> 本地保存（model.json + auth.json）
  const modelSettings = new ModelSettingsService({
    modelRuntime,
    runtime,
    store: modelSettingsStore,
    customProviders: customProviderStore,
    env: {
      ...(config.pi.model !== undefined ? { piModel: config.pi.model } : {}),
      ...(config.pi.apiKey !== undefined ? { piApiKey: config.pi.apiKey } : {}),
    },
    log: (message) => console.log(message),
  });

  // Readiness（GET /ready）：Runtime 可初始化 + 两个数据根可写 + TeX / Python 工具链状态
  const readiness = new ReadinessProbe({
    runtime,
    paths: [
      { label: "PROJECTS_ROOT", path: config.projectsRoot },
      { label: "PAPERTEAM_RUNTIME_ROOT", path: config.runtimeRoot },
    ],
    latex,
    pdfParser: stack.paperParser,
  });

  const server = createBackendHttpServer({
    runtime,
    projects,
    generation: stack.generation,
    orchestrator,
    stack,
    importer,
    runtimeStatus,
    skills: skillRegistry,
    skillSummaries,
    modelSettings,
    chatgpt,
    networkSettings,
    readiness,
  });
  server.listen(config.port, config.host, () => {
    const displayHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
    console.log(
      `PaperTeam Backend listening on http://${displayHost}:${config.port} (bind ${config.host}; PAPERTEAM_HOST 可改绑定点)` +
        ` (GET /health, GET /api/runtime/status, GET|POST /api/projects,` +
        ` POST /api/projects/:id/generate, POST /api/projects/:id/workflows,` +
        ` GET /api/runs/:runId[/events])`,
    );
  });

  registerShutdown(server, runtime, orchestrator, config.shutdownTimeoutMs, () => researchRouter.close());
}

function loadDotEnvBestEffort(): void {
  // 依次尝试：当前工作目录 → backend/ → 仓库根
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(here, "..", ".env"),
    resolve(here, "..", "..", ".env"),
  ];
  const envFile = findEnvFile(candidates);
  if (!envFile) {
    return;
  }
  const applied = applyEnvFile(process.env, envFile.values);
  console.log(`  dotenv:       ${envFile.path}（载入 ${applied.length} 个变量）`);
}

function reportRuntimeHealth(health: RuntimeHealth): void {
  const latency = health.latencyMs === null ? "" : `（${health.latencyMs}ms）`;
  if (health.ok) {
    console.log(`Pi Runtime: healthy${latency}`);
    console.log(`  detail: ${health.detail}`);
    return;
  }
  console.log(`Pi Runtime: unavailable（${health.status}）${latency}`);
  console.log(`  reason: ${health.detail}`);
}

/**
 * 优雅停机（docker stop → SIGTERM；M5.5 专项审计）：
 *   1. server.close()：立刻停止接受新连接（新任务不再受理；在途 HTTP / SSE 连接保留）
 *   2. orchestrator.close()：请求取消活跃 run（queued 即时终态、running 协作式 abort），
 *      等待循环退出——checkpoint 随每个 stage 落盘，取消不会写出半个 checkpoint
 *   3. runtime.close()：收敛在途 run、释放全部 AgentSession、清理 GC / 超时定时器
 *   4. closeAllConnections + 退出码 0
 * 兜底：任何一步悬挂超过 shutdownTimeoutMs（PAPERTEAM_SHUTDOWN_TIMEOUT_MS，默认 30s，
 * 应小于 compose 的 stop_grace_period）→ 记录日志并以退出码 1 强制退出；
 * 旧实现固定 5s 对长任务的状态落盘过短，已改为可配置。
 */
function registerShutdown(
  server: import("node:http").Server,
  runtime: AgentRuntime,
  orchestrator: WorkflowOrchestrator,
  shutdownTimeoutMs: number,
  closeResearchNetwork?: () => Promise<void>,
): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return; // 第二次 Ctrl+C：已在退出流程中，不重复 close
    }
    shuttingDown = true;
    const startedAt = Date.now();
    console.log(`\nPaperTeam Backend shutting down (${signal})... budget=${shutdownTimeoutMs}ms`);
    const hardExit = setTimeout(() => {
      console.error(
        `[paperteam] 优雅停机超过 ${shutdownTimeoutMs}ms（编排器 / Runtime 未收敛），强制退出（exit 1）`,
      );
      process.exit(1);
    }, shutdownTimeoutMs);
    hardExit.unref();
    // 1. 立即停止接受新连接（不再受理新任务；已建立的连接等下面收敛后统一关闭）
    server.close();
    void (async () => {
      // 2. 先停编排器（请求取消活跃 run 并等循环退出，checkpoint 已随执行落盘）
      await orchestrator.close().catch((error: unknown) => {
        console.error("[paperteam] 编排器关闭异常：", errorText(error));
      });
      // 3. 再收敛 Runtime 在途 run / 释放全部 AgentSession / 清理定时器
      await runtime.close().catch((error: unknown) => {
        console.error("[paperteam] Runtime 关闭异常：", errorText(error));
      });
      // 3b. 释放 Research 代理 dispatcher（在途学术请求已随编排器 / Runtime 收敛）
      await closeResearchNetwork?.().catch((error: unknown) => {
        console.error("[paperteam] Research 代理释放异常：", errorText(error));
      });
      // 4. SSE 长连接会阻止 server.close 完成，主动 closeAllConnections 让退出即时、干净
      server.closeAllConnections?.();
      clearTimeout(hardExit);
      console.log(`PaperTeam Backend stopped cleanly in ${Date.now() - startedAt}ms`);
      process.exit(0);
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  startBackend().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paperteam] 启动失败：${message}`);
    process.exitCode = 1;
  });
}
