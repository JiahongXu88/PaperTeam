/**
 * PaperTeam Backend 配置（Runtime = Pi in-process，无 Gateway 配置）。
 *
 * 配置来源：环境变量（可选地从仓库根 / backend 目录的 .env 文件补缺）。
 * 语义与根目录 .env.example 保持一致，不引入新的必填项。
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import {
  ResearchProxyConfigError,
  formatResearchProxyUrl,
  parseResearchProxyUrl,
} from "../network/researchProxy.js";
import {
  DEFAULT_UNIT_DEPENDENCY_BUDGET_CHARS,
  parseReviewUnitContextPolicy,
  REVIEW_UNIT_CONTEXT_POLICIES,
  type ReviewUnitContextPolicy,
} from "../review/reviewContextSnapshot.js";
import { DOCLING_DEFAULT_LIMITS } from "../ingestion/doclingLimits.js";
import { CLAIM_AUDIT_MODES, parseClaimAuditMode, type ClaimAuditMode } from "../review/claimAuditMode.js";
import type { UnitClaimStage } from "../review/claimAudit.js";

export class ConfigError extends Error {
  override readonly name = "ConfigError";

  constructor(message: string) {
    super(message);
  }
}

export type NodeEnv = "development" | "production" | "test";

export interface LatexConfig {
  /** 单次 LaTeX 编译超时（毫秒） */
  compileTimeoutMs: number;
  /**
   * 学位论文编译超时（毫秒）。M14.0 预研实测：高校模板（ctexbook 基）
   * 首次冷启动 133s+ 超过普通论文 120s 预算——学位论文走独立预算
   * （缺省 600s；上限同 compileTimeoutMs 的 1800s）。
   */
  thesisCompileTimeoutMs: number;
}

export interface WorkflowConfig {
  /** 单个 Stage 执行超时（毫秒） */
  stageTimeoutMs: number;
  /** 单个 Stage 最大尝试次数（含首次） */
  stageMaxAttempts: number;
  /**
   * M13.7.10：章节论证单元写作（B2：逐节证据分配 + 角色 / 任务 / 负向范围 + 上限长度）。
   * PAPERTEAM_ARGUMENT_UNIT_WRITING；默认开启；设为 false 回到旧的「同一证据快照 + 约 N 字」组织。
   */
  argumentUnitWriting: boolean;
  /**
   * M14.4：每个 workflow run 的模型调用硬上限（0 = 不限制）。
   * RunBudgetLedgerRuntime 在 startAgent 启动前拦截（超限抛 MODEL_BUDGET_EXCEEDED，
   * 不再启动新模型任务；在途调用自然 settle 入账）。WORKFLOW_MAX_MODEL_CALLS_PER_RUN。
   */
  maxModelCallsPerRun: number;
  /**
   * M14.4：每个 workflow run 的 token 硬上限（input+output+cacheWrite；0 = 不限制）。
   * 订阅渠道 per-call 费用不可靠，预算主键是调用数与 token。WORKFLOW_MAX_RUN_TOKENS_PER_RUN。
   */
  maxRunTokensPerRun: number;
  /**
   * M14.9.1 C1：任务级（跨 run / 跨进程）预算账本。PAPERTEAM_GLOBAL_BUDGET_LEDGER = 账本
   * 文件绝对路径（未设 = 不启用）；PAPERTEAM_GLOBAL_MAX_MODEL_CALLS / PAPERTEAM_GLOBAL_MAX_TOKENS
   * 为上限（只能收紧）；PAPERTEAM_GLOBAL_OUTPUT_RESERVE_TOKENS = 每次请求预留的输出上界。
   */
  globalBudget?: { ledgerPath: string; maxCalls: number; maxTokens: number; outputReserveTokens: number };
}

export interface CitationConfig {
  /** metadata 核验开关（关闭时仅静态层） */
  metadataEnabled: boolean;
  /** 最多核验的 bib 条目数（rate-limit friendly） */
  maxMetadataLookups: number;
  /** 单请求超时（毫秒） */
  metadataTimeoutMs: number;
  /** CrossRef 礼仪邮箱（可选，不写入任何密钥） */
  contactEmail?: string;
}

export interface ReviewConfig {
  /** 自动 revision 最大轮数（bounded loop；超出进 HITL） */
  maxRevisionRounds: number;
  /** Quality Gate：academic 总分阈值 */
  academicPassScore: number;
  /** Quality Gate：AI 文风风险上限 */
  styleRiskMax: number;
  /**
   * M13 Final Closure（任务 B）：academicScore 带内复核的对称触发带宽（分）。主样本分数落在
   * [academicPassScore − band, academicPassScore + band) 时追加独立 academic 采样取中位数；
   * 0 = 关闭。QUALITY_ACADEMIC_CONFIRMATION_BAND，缺省 5。
   */
  academicConfirmationBand: number;
  /** 带内复核的额外采样上限（份；0 = 关闭，最大 2）。QUALITY_ACADEMIC_CONFIRMATION_SAMPLES，缺省 2。 */
  academicConfirmationSamples: number;
  /** section review 有界并发度（PAPERTEAM_REVIEW_CONCURRENCY；无效值回退默认，不报错） */
  reviewConcurrency: number;
  /** PaperMap 章节摘要有界并发度（PAPERTEAM_SUMMARY_CONCURRENCY；无效值回退默认） */
  summaryConcurrency: number;
  /** 单次 review.sections 最多审阅的章节数（benchmark / 诊断用；0 = 不限制） */
  reviewSectionLimit: number;
  /** M14.8.1-MOT：长文档单元审查跨轮合法缓存（PAPERTEAM_REVIEW_INCREMENTAL，缺省 true） */
  incrementalUnitReuse: boolean;
  /**
   * M14.9.1（实验开关，缺省关闭、未经 A/B 复核）：Reviewer 输入模式。metadata_blind = digest 模式下按字段 / span
   * 移除作者 / 单位 / 邮箱 / \thanks / 致谢 / 源码注释后再审（PAPERTEAM_REVIEW_INPUT_MODE）。
   */
  inputMode: "production" | "metadata_blind";
  /** M14.9.1（实验开关，缺省关闭、未经 A/B 复核）：审稿 prompt 追加「元数据 / 投稿格式不计入学术评分」条款（PAPERTEAM_REVIEW_NEUTRALITY_POLICY） */
  neutralityPolicy: boolean;
  /**
   * M14.9.5.1 长文档单元审稿的上下文策略（PAPERTEAM_REVIEW_UNIT_CONTEXT；缺省 shared_session，真实验收前不默认切换）：
   *   shared_session            同一项目全部单元共用 review/academic/unit 会话（单元能看到哪些其他单元取决于调度顺序与
   *                             超时后会话是否重建——不可复现，仅为历史行为 / 回滚口径）；
   *   isolated_no_dependencies  每次尝试全新封闭会话，不附跨单元依赖（归因对照臂）；
   *   isolated_snapshot         每次尝试全新封闭会话 + 确定性 Review Context Snapshot（跨单元表 / 图 / 公式依赖与缺口）。
   * 旧开关 PAPERTEAM_REVIEW_UNIT_ISOLATION=1 等价 isolated_snapshot（两者同时设置时以 PAPERTEAM_REVIEW_UNIT_CONTEXT 为准）。
   */
  unitContextPolicy: ReviewUnitContextPolicy;
  /** M14.9.5.1：单个单元附带的跨单元依赖原文上限（字符；PAPERTEAM_REVIEW_UNIT_DEPENDENCY_CHARS，缺省 12000） */
  unitDependencyBudgetChars: number;
  /**
   * M15.1 Review Claim Ledger（PAPERTEAM_REVIEW_CLAIM_AUDIT；缺省 auto）：auto = 只读评估 extended / 作者稿件 shadow；
   * off = 不产出；shadow = 不改 prompt 只整理既有输出；extended = 单元 / digest prompt 追加论断账本契约。
   * 产物 reviews/claim-audit-r{round}.json 是 shadow：生产 Gate 规则与阈值不读它。
   */
  claimAudit: ClaimAuditMode;
  /** M15.1：extended 模式下每轮有界跨单元论断复核的模型调用上限（PAPERTEAM_REVIEW_CLAIM_RECHECK_CALLS，缺省 2，0 = 关闭） */
  claimRecheckMaxCalls: number;
  /**
   * M15.2：extended 模式下每轮 finding 定向复核的模型调用上限（PAPERTEAM_REVIEW_FINDING_RECHECK_CALLS，缺省 3，0 = 关闭）。
   * 只复核 critical / major 中词面诊断为 CONTEXT_INCOMPLETE 的条目；结果只进 shadow 四轴裁决。
   */
  findingRecheckMaxCalls: number;
  /**
   * M15.2：extended 模式下单元论断账本的抽取方式（PAPERTEAM_REVIEW_CLAIM_STAGE，缺省 inline = M15.1 口径）。
   * separate = 审稿 prompt 与无契约口径逐字节一致 + 每单元一次独立 sealed 抽取调用（A/B 杠杆；G5 重复采样未显示 inline 的
   * 净召回损失，缺省未切换）。
   */
  claimStage: UnitClaimStage;
  /**
   * M16 后续（缺省 on——新留出 12 篇预注册判定 ADOPT_HYBRID_DEFAULT 且盲化独立核验无安全回退；PAPERTEAM_REVIEW_WHOLE_PAPER=off 关闭）：长文档单元审稿之后追加一次有界的整稿综合审查
   * 。输入为被审全文（超出 wholePaperMaxChars 时退化为各章摘要，并如实标注
   * GLOBAL_DIGEST——不冒充通读全文）；只报研究问题 / 贡献 / 强基线 / 实验充分性 / 论证闭环类整稿意见；
   * 产出一律 L2 待核验（blocking=false、AUTHOR_CHECK_REQUIRED），不计入正文覆盖率。
   */
  wholePaperSynthesis: "off" | "on";
  /** 整稿综合审查的全文字符上限（PAPERTEAM_REVIEW_WHOLE_PAPER_MAX_CHARS，缺省 160000） */
  wholePaperMaxChars: number;
  /**
   * M17.1：默认学术风格 / 过度防御性表达审查（PAPERTEAM_ACADEMIC_STYLE_AUDIT，缺省 on——产品默认必检；
   * off 只用于开发 / 故障排查，覆盖状态如实为 DISABLED）。每轮调用上限 PAPERTEAM_ACADEMIC_STYLE_AUDIT_MAX_CALLS（缺省 80），
   * 每 run 自动定点修订上限 PAPERTEAM_ACADEMIC_STYLE_MAX_AUTO_REWRITES（缺省 30）。
   */
  academicStyleAudit: "on" | "off";
  academicStyleAuditMaxCalls: number;
  academicStyleMaxAutoRewrites: number;
  /**
   * M17.1B：短单元批量风格审查（PAPERTEAM_ACADEMIC_STYLE_AUDIT_BATCH_CHARS，缺省 0 = 关闭，每单元一次调用；M17.1B 有界实验中批量对预登记可改片段的识别少于逐单元，按冻结规则不作为缺省）与
   * 单批单元数上限（PAPERTEAM_ACADEMIC_STYLE_AUDIT_BATCH_UNITS，缺省 6）。批内每个单元独立结论、只按自身原文锚定，
   * 单元结果缺失 / 违约时回退单单元调用。
   */
  academicStyleAuditBatchChars: number;
  academicStyleAuditBatchUnits: number;
  /**
   * M17.1C：段落级「同一命题的重复限定」受控合并（PAPERTEAM_STYLE_PARAGRAPH_CAVEAT，**缺省 off**——实验开关，
   * 未经作者 / 独立人工评价不作为产品缺省）与每 run 段落候选上限（PAPERTEAM_STYLE_PARAGRAPH_CAVEAT_MAX_PARAGRAPHS，缺省 6）。
   * 见 docs/research/M17_1C_PARAGRAPH_DEFENSIVE_WRITING_CLOSURE.md。
   */
  academicStyleParagraphCaveat: "on" | "off";
  academicStyleParagraphCaveatMaxParagraphs: number;
  /**
   * M16 工程收口 B（PAPERTEAM_REVIEW_STAGE_CALL_RESERVE，缺省 on；off = 旧的先到先得）：配置了 run / 任务级调用上限时，
   * 单元论断修复为跨章 / 整稿预留调用额度，单元重试为未开始的单元首审预留。无调用上限时不生效。
   */
  stageCallReserve: "on" | "off";
  /**
   * M15.4.3：CandidateProposer 影子旁路（PAPERTEAM_CANDIDATE_SHADOW，缺省 off）。
   * on = claim-audit 构建后为有界论断子集（≤4）运行提案→确定性核验，产物 candidate-shadow-r{round}.json
   * （SHADOW_OBSERVATION_ONLY：不进 Quality Gate / Finding / HITL / 评分）；off = 零额外调用零产物。
   */
  candidateShadow: "off" | "on";
  /**
   * M11.4 Product Closure：existing-paper revision 的分层 gate 策略
   * （Revision Task Success vs Publication Ready）。集中 typed 配置，
   * 不散落 magic number；idea_to_paper / topic_survey 不受影响。
   */
  revisionTask: RevisionTaskPolicyConfig;
}

/**
 * M11.4（Option C）：calibrated floor + relative non-regression +
 * blocking findings hard gate 的分层策略。
 * - mode：task_scoped（分层，缺省）/ legacy（回退 gate.passed 单层语义）。
 * - academicFloor：任务层绝对下限。null = 未校准不启用（诚实缺省——
 *   benchmark 真实 revision family 不足时绝不伪装已校准）。
 * - academicFloorStatus：floor 数值的证据状态（calibrated / provisional /
 *   unavailable），呈现层据此标注。
 * - regressionTolerance：非回归容差（分）。吸收单样本评审方差
 *   （M11.4 benchmark 实测同锚点 sd 5–12）；candidate ≥ baseline − 容差
 *   即视为无实质回退，机械的严格不小于会被噪声支配。
 */
export interface RevisionTaskPolicyConfig {
  mode: "task_scoped" | "legacy";
  academicFloor: number | null;
  academicFloorStatus: "calibrated" | "provisional" | "unavailable";
  regressionTolerance: number;
}

export interface PiRuntimeConfig {
  /** 模型规格 "provider/model-id"（如 anthropic/claude-opus-4-5）；缺省 = 模型未配置 */
  model?: string;
  /** Provider API Key（可选；不设置则按 Pi 官方优先级：auth.json > 标准环境变量） */
  apiKey?: string;
  /** Pi 全局配置目录（auth.json / models.json；默认 <PAPERTEAM_RUNTIME_ROOT>/runtime/pi/agent） */
  agentDir: string;
  /**
   * 单次 runAgent 的整体超时（毫秒；M5.1 兼容字段）：未设置
   * executionTimeoutMs 时作为执行阶段超时的默认值。
   */
  runTimeoutMs: number;
  /** 执行阶段超时（毫秒；PAPERTEAM_PI_EXECUTION_TIMEOUT_MS；缺省回退 runTimeoutMs） */
  executionTimeoutMs?: number;
  /**
   * First-activity watchdog（毫秒；M10.4.4；PAPERTEAM_PI_FIRST_ACTIVITY_TIMEOUT_MS）：
   * 进入 session.prompt 后，在该时长内未收到任何 provider 活动（assistant
   * 消息事件——message_start 在 provider 首个流事件时发出，reasoning/text delta
   * 均为有效活动）即主动 abort 并以 timed_out(FIRST_ACTIVITY_TIMEOUT) 终态
   * 收口，交既有 stage retry。首条活动到达即解除——后续合法长生成只受
   * executionTimeoutMs / longRunTimeoutMs 约束，watchdog 不再介入。
   * 依据：M10.4.1 观测到 provider 0-activity 挂起白等整个执行预算（长任务
   * 默认 30 分钟）；TTFB 与生成长度无关（正常量级秒级）。默认 180000 =
   * 3 分钟（>60× 典型 TTFB 裕量）；0 = 关闭（min 0 允许显式停用）。
   */
  firstActivityTimeoutMs: number;
  /**
   * 长论文阶段的执行超时（毫秒；PAPERTEAM_PI_LONG_RUN_TIMEOUT_MS；默认 1800000 = 30 分钟，M10.3.1 按真实整文件修订延迟方差放宽；
   * 1s-1h）。只用于 Writer（章节写作 / 逐节修订 / 润色 / 改进计划 / 编译修复）、三路
   * Reviewer 与分章节 Reviewer、Researcher 这类以整篇论文为输入的长任务——M5.6 真实
   * 26 页论文验收实测单节修订最长 626s、单路审稿 315s，通用默认 300s 会高频误超时。
   * 其余短任务（可行性评估 / PaperMap 摘要 / PDF 分析 / 引用核验 / Skill 简介）仍走
   * runTimeoutMs / executionTimeoutMs 的通用默认，Runtime 全局超时契约不变：本值只是
   * 逐 run 的 RunAgentInput.timeoutMs 覆盖，不改 Runtime 缺省。
   */
  longRunTimeoutMs: number;
  /** 排队阶段超时（毫秒；PAPERTEAM_PI_QUEUE_TIMEOUT_MS；缺省不限） */
  queueTimeoutMs?: number;
  /** 会话创建阶段超时（毫秒；PAPERTEAM_PI_SESSION_TIMEOUT_MS；缺省不限） */
  sessionTimeoutMs?: number;
  /** Runtime 懒初始化阶段超时（毫秒；PAPERTEAM_PI_INIT_TIMEOUT_MS；缺省不限） */
  initTimeoutMs?: number;
  /**
   * 全局最大同时执行数（PAPERTEAM_PI_MAX_CONCURRENT_RUNS；默认 4）。
   * 整个进程同时真实执行的 run 数上限（Runtime 层最后一道 admission /
   * execution guard，跨一切业务维度生效）。非法值启动报错（容量约束是
   * 正确性契约，不同于可静默回退的并发调优项）。
   */
  maxConcurrentRuns: number;
  /**
   * 全局最大等待任务数（PAPERTEAM_PI_MAX_QUEUED_RUNS；默认 32；0 = 不
   * 允许任何等待）。已受理未执行任务达到上限后新任务立即结构化失败
   * （RUNTIME_QUEUE_FULL）。非法值启动报错。
   */
  maxQueuedRuns: number;
  /**
   * 单会话 run 数回转上限（PAPERTEAM_PI_MAX_RUNS_PER_SESSION；默认 32）。
   * context usage 不可得/非实测时（provider 不返回 usage）的 session
   * rotation fallback。非法值启动报错。
   */
  maxRunsPerSession: number;
  /**
   * 会话空闲 TTL（PAPERTEAM_PI_SESSION_IDLE_TTL_MS；默认 1800000 = 30 分钟；
   * 60s-24h）。空闲会话（无在途/排队/到达中任务）超时后由 GC 回收。
   * 非法值启动报错。
   */
  sessionIdleTtlMs: number;
  /**
   * 受管会话数硬上限（PAPERTEAM_PI_MAX_SESSIONS；默认 16；1-256）。达到
   * 上限时先回收空闲会话（TTL → LRU），全忙则新任务结构化失败
   * （RUNTIME_SESSION_CAPACITY）。非法值启动报错。
   */
  maxSessions: number;
  /**
   * 输出预留 token 数（PAPERTEAM_PI_OUTPUT_RESERVE_TOKENS；可选，缺省按
   * resolved model 推导：min(maxTokens, ⌈contextWindow×25%⌉, 32768)）。
   * 设置后仍被夹紧到模型真实能力内。非法值启动报错。
   */
  outputReserveTokens?: number;
}

export interface PdfConfig {
  /** PDF 解析用 Python 解释器（PAPERTEAM_PDF_PYTHON；缺省自动探测 python / python3 / py -3） */
  pythonCommand?: string;
  /** 结构化文档解析（docling）用 Python 解释器（PAPERTEAM_DOCLING_PYTHON；缺省同上探测；未安装时 PDF 显式降级文本层） */
  doclingPythonCommand?: string;
}

/** Research Discovery / Search 配置（M6.3；全部可缺省——零配置时学术链路照常启动） */
export interface SearchConfig {
  /** 独立 SearXNG 服务地址（PAPERTEAM_SEARXNG_URL；未配置 = Web Search 不可用，不影响启动） */
  searxngUrl?: string;
  /** OpenAlex 礼貌池标识（PAPERTEAM_OPENALEX_MAILTO；回退 CITATION_CONTACT_EMAIL） */
  openalexMailto?: string;
  /** Semantic Scholar API Key（PAPERTEAM_SEMANTIC_SCHOLAR_API_KEY；可选，匿名亦可调用） */
  semanticScholarApiKey?: string;
  /** AMiner API Key（PAPERTEAM_AMINER_API_KEY；缺失 = AMiner provider 不注册） */
  aminerApiKey?: string;
  /** 禁用的 provider（PAPERTEAM_SEARCH_DISABLED_PROVIDERS，逗号分隔：openalex/semantic-scholar/arxiv/aminer/searxng） */
  disabledProviders: string[];
  /** 单 provider HTTP 超时（PAPERTEAM_SEARCH_TIMEOUT_MS；默认 10000） */
  providerTimeoutMs: number;
}

/** Project Retrieval / RAG chunk 配置（M6.4；全部可缺省） */
export interface RetrievalConfig {
  /** chunk 目标大小（token 估算；PAPERTEAM_RETRIEVAL_CHUNK_TARGET_TOKENS，默认 400） */
  chunkTargetTokens: number;
  /** chunk 硬上限（PAPERTEAM_RETRIEVAL_CHUNK_MAX_TOKENS，默认 600；≥ target） */
  chunkMaxTokens: number;
  /** 相邻 chunk 重叠（PAPERTEAM_RETRIEVAL_CHUNK_OVERLAP_TOKENS，默认 60；< target） */
  chunkOverlapTokens: number;
}

/** 文献全文获取配置（M9.3；可缺省） */
export interface FullTextConfig {
  /**
   * 批量全文解析的有界并发度（PAPERTEAM_FULLTEXT_BATCH_CONCURRENCY；无效值
   * 回退默认 3，不报错——性能调优项而非正确性约束，与 reviewConcurrency 同
   * 纪律；每条是「resolver 链 + 下载」的真实外呼，过高对 OA 服务方失礼）。
   */
  batchConcurrency: number;
}

/** Ingestion 并发配置（M12.2.5 dual-runtime；可缺省） */
export interface IngestionConfig {
  /**
   * docling 解析子进程的进程级并发上限（PAPERTEAM_DOCLING_CONCURRENCY；
   * 默认 1——docling 是 CPU/内存密集（torch）子进程，逐个执行避免 N 个
   * torch 进程同时争抢（本地保守值；服务器资源充足可调 2）。性能调优项：
   * 无效值回退默认，不阻断启动（与 reviewConcurrency 同纪律）。
   */
  doclingConcurrency: number;
  /**
   * M17.2.2 docling 解析分层上限（毫秒；越界报错——超时是正确性约束）：
   * - doclingTimeoutMs：单篇解析总时长硬上限（PAPERTEAM_DOCLING_TIMEOUT_MS，默认 30 min）；
   * - doclingIdleTimeoutMs：单篇解析无进展上限（PAPERTEAM_DOCLING_IDLE_TIMEOUT_MS，默认 5 min；
   *   解析器每完成一批页面即续期）；
   * - doclingWarmupTimeoutMs：首次模型下载上限（PAPERTEAM_DOCLING_WARMUP_TIMEOUT_MS，默认 30 min；
   *   与文档解析分开计时）。
   */
  doclingTimeoutMs: number;
  doclingIdleTimeoutMs: number;
  doclingWarmupTimeoutMs: number;
  /**
   * 模型资源预检（PAPERTEAM_DOCLING_MODEL_PREFLIGHT，默认 true）：首次解析前离线确认模型缓存，
   * 命中则解析子进程离线运行；未命中则先独立下载。false = 旧行为（每篇联网核对模型）。
   */
  doclingModelPreflight: boolean;
}

/** Research 网络出口（M13.8） */
export interface ResearchNetworkConfig {
  /**
   * 学术检索 / 文献元数据核验 / 合法全文下载的出口代理（PAPERTEAM_RESEARCH_PROXY_URL；
   * `http://host:port` 或 `socks5://host:port`，不接受 userinfo）。缺省 = 直连（旧版行为）；
   * 存在即覆盖 Settings UI 保存的 network.json。不影响模型 API / 本机 API / 其它出口。
   */
  proxyUrl?: string;
}

export interface AppConfig {
  env: NodeEnv;
  port: number;
  /**
   * HTTP 监听地址（PAPERTEAM_HOST；默认 127.0.0.1——单用户本地工具的保守
   * 默认，未显式配置不暴露到网络接口）。Linux 服务器 / Docker 内由部署
   * 配置显式设为 0.0.0.0（backend 容器需被 nginx 访问）；PaperTeam 无
   * 鉴权，任何非回环绑定都应配合 SSH tunnel / 私有网络使用（见
   * docs/deployment/linux-server.md）。
   */
  host: string;
  /** PaperTeam 用户级 Runtime 根目录（skills store 等挂在其下） */
  runtimeRoot: string;
  /** Pi Runtime 配置（唯一 Runtime） */
  pi: PiRuntimeConfig;
  /** 各业务 Agent 的会话标识（sessionKey 组成段与诊断标签；Pi 无 agent 注册表） */
  agents: AgentIds;
  /** 论文项目工作区根目录（绝对路径） */
  projectsRoot: string;
  latex: LatexConfig;
  workflow: WorkflowConfig;
  citation: CitationConfig;
  review: ReviewConfig;
  pdf: PdfConfig;
  search: SearchConfig;
  retrieval: RetrievalConfig;
  fullText: FullTextConfig;
  ingestion: IngestionConfig;
  research: ResearchNetworkConfig;
  skills: SkillsConfig;
  /** M15.16：Target 面板实验性功能开关（证据审计） */
  target: TargetConfig;
  /**
   * 进程收到 SIGTERM / SIGINT 后协作式收敛（停止受理 → 取消在途 run → checkpoint
   * 落盘 → 释放会话 → 关 HTTP）的最长等待；超过即强制退出（M5.5；
   * PAPERTEAM_SHUTDOWN_TIMEOUT_MS，默认 30000，1s-10min；与 docker stop 的
   * stop_grace_period 对齐）。
   */
  shutdownTimeoutMs: number;
}

/** Skill Registry 配置（M5.3） */
export interface SkillsConfig {
  /**
   * 由 PAPERTEAM_DISABLED_SKILLS（逗号分隔 skill id）禁用的 Skill：仍显示在
   * Skills 页但不注入任何会话（A/B 验收「academic Skills disabled」的开关）。
   */
  disabledSkillIds: string[];
}

/**
 * Target Publication Intelligence 配置（M15.16）。
 *
 * evidenceAuditEnabled：目标面板「证据审计（实验性）」feature flag——
 * PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED，缺省 false。只影响新增入口的装配：
 * 关闭时 TargetEvidenceAuditService 不入栈（GET 返回 enabled:false、POST 403），
 * 既有 Review / Target / Quality Gate 路径零改动。
 */
export interface TargetConfig {
  evidenceAuditEnabled: boolean;
}

export interface AgentIds {
  writer: string;
  researcher: string;
  reviewer: string;
  citation: string;
}

const DEFAULT_PORT = 3000;
/**
 * HTTP 监听地址默认：回环（单用户本地工具的保守默认）。此前省略 host 时
 * Node 会绑定全部接口（::/0.0.0.0）——对无鉴权服务是意外的网络暴露面。
 */
const DEFAULT_HOST = "127.0.0.1";
/** host 合法字符：IP（v4/v6）、主机名；显式排除路径分隔符与空白 */
const HOST_PATTERN = /^[A-Za-z0-9._:\[\]-]{1,255}$/;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const DEFAULT_RUN_TIMEOUT_MS = 300_000;
/**
 * 长论文阶段（Writer / Reviewer / Researcher）的执行超时默认。
 * M5.6 真实论文验收实测口径；M10.3.1：900s → 1_800s——M10.3 真实 E2E 整文件
 * 修订单轮 8-12 分钟（贴边），rerun 实测同一 78KB 论文超 15 分钟被
 * AGENT_TIMEOUT 掐断（×2 重试均超）。30 分钟有界放宽，覆盖真实整文件
 * Writer 延迟方差；环境变量仍可覆盖。
 */
const DEFAULT_LONG_RUN_TIMEOUT_MS = 1_800_000;
/**
 * First-activity watchdog 默认（M10.4.4）：provider 0-activity 静默期上限。
 * 180s = 典型 TTFB（秒级）的 >60× 裕量，同时把 M10.4.1 观测的 0-turn 挂起
 * 白等（stage 无进展 deadline 900s / 执行预算 30min）压缩到 3 分钟内。
 */
const DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS = 180_000;
/** 0 = 显式关闭 watchdog；>0 时下限 1s */
const FIRST_ACTIVITY_TIMEOUT_MIN_MS = 0;
const DEFAULT_PROJECTS_ROOT = "./projects";
const DEFAULT_LATEX_COMPILE_TIMEOUT_MS = 120_000;
/** 学位论文编译预算（M14.0 预研：高校模板冷启动 133s+ > 120s 普通预算） */
const DEFAULT_THESIS_COMPILE_TIMEOUT_MS = 600_000;
const DEFAULT_STAGE_TIMEOUT_MS = 900_000;
const DEFAULT_STAGE_MAX_ATTEMPTS = 2;
const DEFAULT_CITATION_MAX_LOOKUPS = 40;
const DEFAULT_CITATION_TIMEOUT_MS = 8_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_TIMEOUT_MIN_MS = 1_000;
const SEARCH_TIMEOUT_MAX_MS = 60_000;
const DEFAULT_MAX_REVISION_ROUNDS = 2;
const DEFAULT_ACADEMIC_PASS_SCORE = 80;
const DEFAULT_ACADEMIC_CONFIRMATION_BAND = 5;
const DEFAULT_ACADEMIC_CONFIRMATION_SAMPLES = 2;
const DEFAULT_STYLE_RISK_MAX = 35;
/** M11.4：非回归容差缺省（benchmark 同锚点 sd 5–12 的上沿取整；env 可覆盖） */
const DEFAULT_REVISION_TASK_REGRESSION_TOLERANCE = 10;
const DEFAULT_REVIEW_CONCURRENCY = 3;
const DEFAULT_SUMMARY_CONCURRENCY = 3;
/** 批量全文解析默认并发（M9.3）：resolver 链 + 下载是外呼，3 与 review/summary 同档 */
const DEFAULT_FULLTEXT_BATCH_CONCURRENCY = 3;
/** docling 解析默认并发（M12.2.5）：本地保守值 1（逐个 torch 子进程） */
const DEFAULT_DOCLING_CONCURRENCY = 1;
/** 并发度允许范围：1（纯串行）到 8（Provider 限流压力已明显） */
const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 8;
const DEFAULT_REVIEW_SECTION_LIMIT = 0;
const REVIEW_SECTION_LIMIT_MAX = 40;
/** Runtime 全局并发上限（M5.2）：>= Reviewer 三路 fan-out + 一路余量 */
const DEFAULT_PI_MAX_CONCURRENT_RUNS = 4;
const PI_MAX_CONCURRENT_MIN = 1;
const PI_MAX_CONCURRENT_MAX = 64;
/** Runtime 全局等待队列容量（M5.2）：单机单用户的 Workflow 级排队余量 */
const DEFAULT_PI_MAX_QUEUED_RUNS = 32;
const PI_MAX_QUEUED_MIN = 0;
const PI_MAX_QUEUED_MAX = 1024;
/** 单会话 run 回转上限（M5.2 任务 I）：context usage 缺失时的 fallback */
const DEFAULT_PI_MAX_RUNS_PER_SESSION = 32;
const PI_MAX_RUNS_PER_SESSION_MIN = 1;
const PI_MAX_RUNS_PER_SESSION_MAX = 10_000;
/** 会话空闲 TTL（M5.2 任务 J）：默认 30 分钟（stage 间隔分钟级，30min = 本轮工作确实结束） */
const DEFAULT_PI_SESSION_IDLE_TTL_MS = 30 * 60_000;
const PI_SESSION_IDLE_TTL_MIN_MS = 60_000;
const PI_SESSION_IDLE_TTL_MAX_MS = 24 * 60 * 60_000;
/** 受管会话数上限（M5.2 任务 J）：4 角色 × ≤4 scope × 单活跃项目 */
const DEFAULT_PI_MAX_SESSIONS = 16;
const PI_MAX_SESSIONS_MIN = 1;
const PI_MAX_SESSIONS_MAX = 256;
/** 输出预留 token（M5.2 任务 H3）：与 runtime/pi/contextBudget.ts 同口径 */
const PI_OUTPUT_RESERVE_MIN = 1_024;
const PI_OUTPUT_RESERVE_MAX = 262_144;

const RUN_TIMEOUT_MIN_MS = 1_000;
const RUN_TIMEOUT_MAX_MS = 3_600_000;
const LATEX_TIMEOUT_MIN_MS = 1_000;
const LATEX_TIMEOUT_MAX_MS = 1_800_000;
const STAGE_TIMEOUT_MIN_MS = 5_000;
const STAGE_TIMEOUT_MAX_MS = 3_600_000;
const STAGE_MAX_ATTEMPTS_MIN = 1;
const STAGE_MAX_ATTEMPTS_MAX = 5;

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const NODE_ENVS: readonly NodeEnv[] = ["development", "production", "test"];

/** PaperTeam 用户级运行时根目录的环境变量覆盖 */
const PAPERTEAM_RUNTIME_ROOT_ENV = "PAPERTEAM_RUNTIME_ROOT";

/**
 * PaperTeam 用户级 Runtime 根目录（默认 ~/.paperteam）。
 * Pi 的 auth.json / models.json 隔离在 <root>/runtime/pi/agent 下。
 */
export function resolveRuntimeRoot(
  source: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const override = source[PAPERTEAM_RUNTIME_ROOT_ENV]?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      // 相对路径拒绝（resolve 会基于 cwd 静默补全，掩盖配置错误）
      throw new ConfigError(`PAPERTEAM_RUNTIME_ROOT 必须是绝对路径："${override}"`);
    }
    return resolve(override);
  }
  return join(home, ".paperteam");
}

export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  return {
    env: readNodeEnv(source),
    port: readPort(source),
    host: readHost(source),
    runtimeRoot: resolveRuntimeRoot(source),
    pi: {
      model: readOptionalValue(source, "PAPERTEAM_PI_MODEL"),
      apiKey: readOptionalValue(source, "PAPERTEAM_PI_API_KEY"),
      agentDir:
        readOptionalValue(source, "PAPERTEAM_PI_AGENT_DIR") ??
        join(resolveRuntimeRoot(source), "runtime", "pi", "agent"),
      runTimeoutMs: readTimeoutMs(source, "PAPERTEAM_PI_RUN_TIMEOUT_MS", {
        default: DEFAULT_RUN_TIMEOUT_MS,
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      executionTimeoutMs: readOptionalTimeoutMs(source, "PAPERTEAM_PI_EXECUTION_TIMEOUT_MS", {
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      firstActivityTimeoutMs: readTimeoutMs(source, "PAPERTEAM_PI_FIRST_ACTIVITY_TIMEOUT_MS", {
        default: DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
        min: FIRST_ACTIVITY_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      longRunTimeoutMs: readTimeoutMs(source, "PAPERTEAM_PI_LONG_RUN_TIMEOUT_MS", {
        default: DEFAULT_LONG_RUN_TIMEOUT_MS,
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      queueTimeoutMs: readOptionalTimeoutMs(source, "PAPERTEAM_PI_QUEUE_TIMEOUT_MS", {
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      sessionTimeoutMs: readOptionalTimeoutMs(source, "PAPERTEAM_PI_SESSION_TIMEOUT_MS", {
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      initTimeoutMs: readOptionalTimeoutMs(source, "PAPERTEAM_PI_INIT_TIMEOUT_MS", {
        min: RUN_TIMEOUT_MIN_MS,
        max: RUN_TIMEOUT_MAX_MS,
      }),
      // 容量上限（M5.2）用严格 readInt：非法值报 ConfigError 拒绝启动
      //（区别于 reviewConcurrency 等可静默回退的性能调优项——容量契约
      //  被静默放大/缩小会掩盖背压语义）
      maxConcurrentRuns: readInt(source, "PAPERTEAM_PI_MAX_CONCURRENT_RUNS", {
        default: DEFAULT_PI_MAX_CONCURRENT_RUNS,
        min: PI_MAX_CONCURRENT_MIN,
        max: PI_MAX_CONCURRENT_MAX,
      }),
      maxQueuedRuns: readInt(source, "PAPERTEAM_PI_MAX_QUEUED_RUNS", {
        default: DEFAULT_PI_MAX_QUEUED_RUNS,
        min: PI_MAX_QUEUED_MIN,
        max: PI_MAX_QUEUED_MAX,
      }),
      // M5.2 长程治理（任务 H/I/J）：容量类约束同用严格 readInt（非法值
      // ConfigError 拒绝启动，不静默回退）
      maxRunsPerSession: readInt(source, "PAPERTEAM_PI_MAX_RUNS_PER_SESSION", {
        default: DEFAULT_PI_MAX_RUNS_PER_SESSION,
        min: PI_MAX_RUNS_PER_SESSION_MIN,
        max: PI_MAX_RUNS_PER_SESSION_MAX,
      }),
      sessionIdleTtlMs: readTimeoutMs(source, "PAPERTEAM_PI_SESSION_IDLE_TTL_MS", {
        default: DEFAULT_PI_SESSION_IDLE_TTL_MS,
        min: PI_SESSION_IDLE_TTL_MIN_MS,
        max: PI_SESSION_IDLE_TTL_MAX_MS,
      }),
      maxSessions: readInt(source, "PAPERTEAM_PI_MAX_SESSIONS", {
        default: DEFAULT_PI_MAX_SESSIONS,
        min: PI_MAX_SESSIONS_MIN,
        max: PI_MAX_SESSIONS_MAX,
      }),
      ...(readOptionalValue(source, "PAPERTEAM_PI_OUTPUT_RESERVE_TOKENS") !== undefined
        ? {
            outputReserveTokens: readInt(source, "PAPERTEAM_PI_OUTPUT_RESERVE_TOKENS", {
              default: 16_384,
              min: PI_OUTPUT_RESERVE_MIN,
              max: PI_OUTPUT_RESERVE_MAX,
            }),
          }
        : {}),
    },
    agents: {
      // 会话标识默认为 main：业务角色
      // （Researcher/Writer/Reviewer/Citation）靠 prompt + contextScope 隔离
      // 会话（方案 A，见 docs/DECISIONS.md D-0018）。Pi 无 agent 注册表，
      // 此值仅作为 sessionKey 组成段与诊断标签；需要区分会话键时用环境变量覆盖。
      writer: readAgentId(source, "PAPERTEAM_WRITER_AGENT_ID", "main"),
      researcher: readAgentId(source, "PAPERTEAM_RESEARCHER_AGENT_ID", "main"),
      reviewer: readAgentId(source, "PAPERTEAM_REVIEWER_AGENT_ID", "main"),
      citation: readAgentId(source, "PAPERTEAM_CITATION_AGENT_ID", "main"),
    },
    projectsRoot: readProjectsRoot(source),
    latex: {
      compileTimeoutMs: readTimeoutMs(source, "LATEX_COMPILE_TIMEOUT_MS", {
        default: DEFAULT_LATEX_COMPILE_TIMEOUT_MS,
        min: LATEX_TIMEOUT_MIN_MS,
        max: LATEX_TIMEOUT_MAX_MS,
      }),
      thesisCompileTimeoutMs: readTimeoutMs(source, "LATEX_THESIS_COMPILE_TIMEOUT_MS", {
        default: DEFAULT_THESIS_COMPILE_TIMEOUT_MS,
        min: LATEX_TIMEOUT_MIN_MS,
        max: LATEX_TIMEOUT_MAX_MS,
      }),
    },
    workflow: {
      stageTimeoutMs: readTimeoutMs(source, "WORKFLOW_STAGE_TIMEOUT_MS", {
        default: DEFAULT_STAGE_TIMEOUT_MS,
        min: STAGE_TIMEOUT_MIN_MS,
        max: STAGE_TIMEOUT_MAX_MS,
      }),
      stageMaxAttempts: readInt(source, "WORKFLOW_STAGE_MAX_ATTEMPTS", {
        default: DEFAULT_STAGE_MAX_ATTEMPTS,
        min: STAGE_MAX_ATTEMPTS_MIN,
        max: STAGE_MAX_ATTEMPTS_MAX,
      }),
      argumentUnitWriting: readBool(source, "PAPERTEAM_ARGUMENT_UNIT_WRITING", true),
      maxModelCallsPerRun: readInt(source, "WORKFLOW_MAX_MODEL_CALLS_PER_RUN", {
        default: 0,
        min: 0,
        max: 100_000,
      }),
      maxRunTokensPerRun: readInt(source, "WORKFLOW_MAX_RUN_TOKENS_PER_RUN", {
        default: 0,
        min: 0,
        max: 2_000_000_000,
      }),
      ...readGlobalBudget(source),
    },
    citation: {
      metadataEnabled: readBool(source, "CITATION_METADATA_ENABLED", true),
      maxMetadataLookups: readInt(source, "CITATION_MAX_METADATA_LOOKUPS", {
        default: DEFAULT_CITATION_MAX_LOOKUPS,
        min: 0,
        max: 200,
      }),
      metadataTimeoutMs: readTimeoutMs(source, "CITATION_METADATA_TIMEOUT_MS", {
        default: DEFAULT_CITATION_TIMEOUT_MS,
        min: 1_000,
        max: 60_000,
      }),
      ...(readOptionalValue(source, "CITATION_CONTACT_EMAIL") !== undefined
        ? { contactEmail: readOptionalValue(source, "CITATION_CONTACT_EMAIL") }
        : {}),
    },
    review: {
      maxRevisionRounds: readInt(source, "WORKFLOW_MAX_REVISION_ROUNDS", {
        default: DEFAULT_MAX_REVISION_ROUNDS,
        min: 0,
        max: 5,
      }),
      academicPassScore: readInt(source, "QUALITY_ACADEMIC_PASS_SCORE", {
        default: DEFAULT_ACADEMIC_PASS_SCORE,
        min: 0,
        max: 100,
      }),
      styleRiskMax: readInt(source, "QUALITY_STYLE_RISK_MAX", {
        default: DEFAULT_STYLE_RISK_MAX,
        min: 0,
        max: 100,
      }),
      academicConfirmationBand: readInt(source, "QUALITY_ACADEMIC_CONFIRMATION_BAND", {
        default: DEFAULT_ACADEMIC_CONFIRMATION_BAND,
        min: 0,
        max: 20,
      }),
      academicConfirmationSamples: readInt(source, "QUALITY_ACADEMIC_CONFIRMATION_SAMPLES", {
        default: DEFAULT_ACADEMIC_CONFIRMATION_SAMPLES,
        min: 0,
        max: 2,
      }),
      revisionTask: {
        mode: readOptionalValue(source, "PAPERTEAM_REVISION_TASK_POLICY") === "legacy" ? "legacy" : "task_scoped",
        academicFloor:
          readOptionalValue(source, "PAPERTEAM_REVISION_TASK_ACADEMIC_FLOOR") !== undefined
            ? readInt(source, "PAPERTEAM_REVISION_TASK_ACADEMIC_FLOOR", { default: 0, min: 0, max: 100 })
            : null,
        academicFloorStatus: (() => {
          const value = readOptionalValue(source, "PAPERTEAM_REVISION_TASK_FLOOR_STATUS");
          return value === "calibrated" || value === "provisional" ? value : "unavailable";
        })(),
        regressionTolerance: readInt(source, "PAPERTEAM_REVISION_TASK_REGRESSION_TOLERANCE", {
          default: DEFAULT_REVISION_TASK_REGRESSION_TOLERANCE,
          min: 0,
          max: 40,
        }),
      },
      // 并发度是性能调优项，不是正确性约束：0 / 负数 / 超上限 / 非数字一律
      // 回退默认值继续跑（不让一次手滑让整个后端拒绝启动）
      reviewConcurrency: readIntWithFallback(source, "PAPERTEAM_REVIEW_CONCURRENCY", {
        default: DEFAULT_REVIEW_CONCURRENCY,
        min: CONCURRENCY_MIN,
        max: CONCURRENCY_MAX,
      }),
      summaryConcurrency: readIntWithFallback(source, "PAPERTEAM_SUMMARY_CONCURRENCY", {
        default: DEFAULT_SUMMARY_CONCURRENCY,
        min: CONCURRENCY_MIN,
        max: CONCURRENCY_MAX,
      }),
      reviewSectionLimit: readIntWithFallback(source, "PAPERTEAM_REVIEW_SECTION_LIMIT", {
        default: DEFAULT_REVIEW_SECTION_LIMIT,
        min: 0,
        max: REVIEW_SECTION_LIMIT_MAX,
      }),
      incrementalUnitReuse: readBool(source, "PAPERTEAM_REVIEW_INCREMENTAL", true),
      inputMode: readReviewInputMode(source),
      neutralityPolicy: readBool(source, "PAPERTEAM_REVIEW_NEUTRALITY_POLICY", false),
      unitContextPolicy: readReviewUnitContextPolicy(source),
      unitDependencyBudgetChars: readIntWithFallback(source, "PAPERTEAM_REVIEW_UNIT_DEPENDENCY_CHARS", {
        default: DEFAULT_UNIT_DEPENDENCY_BUDGET_CHARS,
        min: 0,
        max: 200_000,
      }),
      claimAudit: readClaimAuditMode(source),
      claimRecheckMaxCalls: readIntWithFallback(source, "PAPERTEAM_REVIEW_CLAIM_RECHECK_CALLS", { default: 2, min: 0, max: 8 }),
      findingRecheckMaxCalls: readIntWithFallback(source, "PAPERTEAM_REVIEW_FINDING_RECHECK_CALLS", { default: 3, min: 0, max: 8 }),
      claimStage: readOptionalValue(source, "PAPERTEAM_REVIEW_CLAIM_STAGE")?.trim().toLowerCase() === "separate" ? "separate" : "inline",
      wholePaperSynthesis: readOptionalValue(source, "PAPERTEAM_REVIEW_WHOLE_PAPER")?.trim().toLowerCase() === "off" ? "off" : "on",
      wholePaperMaxChars: readIntWithFallback(source, "PAPERTEAM_REVIEW_WHOLE_PAPER_MAX_CHARS", { default: 160_000, min: 10_000, max: 600_000 }),
      academicStyleAudit: readOptionalValue(source, "PAPERTEAM_ACADEMIC_STYLE_AUDIT")?.trim().toLowerCase() === "off" ? "off" : "on",
      academicStyleAuditMaxCalls: readIntWithFallback(source, "PAPERTEAM_ACADEMIC_STYLE_AUDIT_MAX_CALLS", { default: 80, min: 1, max: 1000 }),
      academicStyleMaxAutoRewrites: readIntWithFallback(source, "PAPERTEAM_ACADEMIC_STYLE_MAX_AUTO_REWRITES", { default: 30, min: 0, max: 200 }),
      academicStyleAuditBatchChars: readIntWithFallback(source, "PAPERTEAM_ACADEMIC_STYLE_AUDIT_BATCH_CHARS", { default: 0, min: 0, max: 20000 }),
      academicStyleAuditBatchUnits: readIntWithFallback(source, "PAPERTEAM_ACADEMIC_STYLE_AUDIT_BATCH_UNITS", { default: 6, min: 1, max: 20 }),
      academicStyleParagraphCaveat: source["PAPERTEAM_STYLE_PARAGRAPH_CAVEAT"]?.trim().toLowerCase() === "on" ? "on" : "off",
      academicStyleParagraphCaveatMaxParagraphs: readIntWithFallback(source, "PAPERTEAM_STYLE_PARAGRAPH_CAVEAT_MAX_PARAGRAPHS", { default: 6, min: 1, max: 30 }),
      stageCallReserve: readOptionalValue(source, "PAPERTEAM_REVIEW_STAGE_CALL_RESERVE")?.trim().toLowerCase() === "off" ? "off" : "on",
      /** M15.4.3：CandidateProposer 影子旁路（缺省 off；off = 零额外模型调用、零产物、零行为差异） */
      candidateShadow: readOptionalValue(source, "PAPERTEAM_CANDIDATE_SHADOW")?.trim().toLowerCase() === "on" ? "on" : "off",
    },
    skills: {
      disabledSkillIds: (readOptionalValue(source, "PAPERTEAM_DISABLED_SKILLS") ?? "")
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => /^[a-z0-9][a-z0-9-]*$/.test(item)),
    },
    shutdownTimeoutMs: readTimeoutMs(source, "PAPERTEAM_SHUTDOWN_TIMEOUT_MS", {
      default: DEFAULT_SHUTDOWN_TIMEOUT_MS,
      min: 1_000,
      max: 600_000,
    }),
    pdf: {
      ...(readOptionalValue(source, "PAPERTEAM_PDF_PYTHON") !== undefined
        ? { pythonCommand: readOptionalValue(source, "PAPERTEAM_PDF_PYTHON") }
        : {}),
      ...(readOptionalValue(source, "PAPERTEAM_DOCLING_PYTHON") !== undefined
        ? { doclingPythonCommand: readOptionalValue(source, "PAPERTEAM_DOCLING_PYTHON") }
        : {}),
    },
    search: {
      ...(readOptionalValue(source, "PAPERTEAM_SEARXNG_URL") !== undefined
        ? { searxngUrl: readOptionalValue(source, "PAPERTEAM_SEARXNG_URL") }
        : {}),
      ...(readOptionalValue(source, "PAPERTEAM_OPENALEX_MAILTO") !== undefined
        ? { openalexMailto: readOptionalValue(source, "PAPERTEAM_OPENALEX_MAILTO") }
        : {}),
      ...(readOptionalValue(source, "PAPERTEAM_SEMANTIC_SCHOLAR_API_KEY") !== undefined
        ? { semanticScholarApiKey: readOptionalValue(source, "PAPERTEAM_SEMANTIC_SCHOLAR_API_KEY") }
        : {}),
      ...(readOptionalValue(source, "PAPERTEAM_AMINER_API_KEY") !== undefined
        ? { aminerApiKey: readOptionalValue(source, "PAPERTEAM_AMINER_API_KEY") }
        : {}),
      disabledProviders: (readOptionalValue(source, "PAPERTEAM_SEARCH_DISABLED_PROVIDERS") ?? "")
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => /^[a-z0-9-]+$/.test(item)),
      providerTimeoutMs: readTimeoutMs(source, "PAPERTEAM_SEARCH_TIMEOUT_MS", {
        default: DEFAULT_SEARCH_TIMEOUT_MS,
        min: SEARCH_TIMEOUT_MIN_MS,
        max: SEARCH_TIMEOUT_MAX_MS,
      }),
    },
    retrieval: readRetrievalConfig(source),
    research: readResearchConfig(source),
    target: {
      evidenceAuditEnabled: readBool(source, "PAPERTEAM_TARGET_EVIDENCE_AUDIT_ENABLED", false),
    },
    fullText: {
      batchConcurrency: readIntWithFallback(source, "PAPERTEAM_FULLTEXT_BATCH_CONCURRENCY", {
        default: DEFAULT_FULLTEXT_BATCH_CONCURRENCY,
        min: CONCURRENCY_MIN,
        max: CONCURRENCY_MAX,
      }),
    },
    ingestion: {
      doclingConcurrency: readIntWithFallback(source, "PAPERTEAM_DOCLING_CONCURRENCY", {
        default: DEFAULT_DOCLING_CONCURRENCY,
        min: CONCURRENCY_MIN,
        max: CONCURRENCY_MAX,
      }),
      doclingTimeoutMs: readTimeoutMs(source, "PAPERTEAM_DOCLING_TIMEOUT_MS", {
        default: DOCLING_DEFAULT_LIMITS.timeoutMs,
        min: 10_000,
        max: 14_400_000,
      }),
      doclingIdleTimeoutMs: readTimeoutMs(source, "PAPERTEAM_DOCLING_IDLE_TIMEOUT_MS", {
        default: DOCLING_DEFAULT_LIMITS.idleTimeoutMs,
        min: 10_000,
        max: 3_600_000,
      }),
      doclingWarmupTimeoutMs: readTimeoutMs(source, "PAPERTEAM_DOCLING_WARMUP_TIMEOUT_MS", {
        default: DOCLING_DEFAULT_LIMITS.warmupTimeoutMs,
        min: 10_000,
        max: 14_400_000,
      }),
      doclingModelPreflight: readBool(source, "PAPERTEAM_DOCLING_MODEL_PREFLIGHT", true),
    },
  };
}

/** retrieval chunk 配置：三个 token 预算档（合法域与 chunking.validateChunkOptions 同口径） */
function readRetrievalConfig(source: Record<string, string | undefined>): RetrievalConfig {
  const targetTokens = readInt(source, "PAPERTEAM_RETRIEVAL_CHUNK_TARGET_TOKENS", {
    default: 400,
    min: 100,
    max: 2000,
  });
  const maxTokens = readInt(source, "PAPERTEAM_RETRIEVAL_CHUNK_MAX_TOKENS", {
    default: 600,
    min: 200,
    max: 4000,
  });
  const overlapTokens = readInt(source, "PAPERTEAM_RETRIEVAL_CHUNK_OVERLAP_TOKENS", {
    default: 60,
    min: 0,
    max: 500,
  });
  if (maxTokens < targetTokens) {
    throw new ConfigError(
      `PAPERTEAM_RETRIEVAL_CHUNK_MAX_TOKENS（${maxTokens}）不得小于 PAPERTEAM_RETRIEVAL_CHUNK_TARGET_TOKENS（${targetTokens}）`,
    );
  }
  if (overlapTokens >= targetTokens) {
    throw new ConfigError(
      `PAPERTEAM_RETRIEVAL_CHUNK_OVERLAP_TOKENS（${overlapTokens}）必须小于 PAPERTEAM_RETRIEVAL_CHUNK_TARGET_TOKENS（${targetTokens}）`,
    );
  }
  return { chunkTargetTokens: targetTokens, chunkMaxTokens: maxTokens, chunkOverlapTokens: overlapTokens };
}

function readNodeEnv(source: Record<string, string | undefined>): NodeEnv {
  const raw = (source["NODE_ENV"] ?? "development").trim();
  const match = NODE_ENVS.find((candidate) => candidate === raw);
  if (!match) {
    throw new ConfigError(
      `NODE_ENV 只能是 ${NODE_ENVS.join(" / ")}，当前为 "${raw}"`,
    );
  }
  return match;
}

function readPort(source: Record<string, string | undefined>): number {
  const raw = source["PAPERTEAM_PORT"];
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError(
      `PAPERTEAM_PORT 必须是 1-65535 的整数，当前为 "${raw.trim()}"`,
    );
  }
  return port;
}

/** 监听地址（缺省回环；0.0.0.0 / :: / 主机名 / IP 均可，拒绝空白与路径字符） */
function readHost(source: Record<string, string | undefined>): string {
  const raw = source["PAPERTEAM_HOST"];
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_HOST;
  }
  const host = raw.trim();
  if (!HOST_PATTERN.test(host)) {
    throw new ConfigError(
      `PAPERTEAM_HOST 只能是 IP / IPv6 / 主机名（如 127.0.0.1、0.0.0.0、::1），当前为 "${host}"`,
    );
  }
  return host;
}

/** 通用整型超时配置读取（缺省 / 越界报错） */
function readTimeoutMs(
  source: Record<string, string | undefined>,
  key: string,
  bounds: { default: number; min: number; max: number },
): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") {
    return bounds.default;
  }
  const ms = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(ms) || ms < bounds.min || ms > bounds.max) {
    throw new ConfigError(
      `${key} 必须是 ${bounds.min}-${bounds.max} 的整数（毫秒），当前为 "${raw.trim()}"`,
    );
  }
  return ms;
}

/** 可选整型超时配置读取（缺省/空 = 不配置 = 不限；设置了则校验范围） */
function readOptionalTimeoutMs(
  source: Record<string, string | undefined>,
  key: string,
  bounds: { min: number; max: number },
): number | undefined {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const ms = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(ms) || ms < bounds.min || ms > bounds.max) {
    throw new ConfigError(
      `${key} 必须是 ${bounds.min}-${bounds.max} 的整数（毫秒），当前为 "${raw.trim()}"`,
    );
  }
  return ms;
}

/** 读取 agent id 配置（缺省用默认值；非法字符报错） */
function readAgentId(
  source: Record<string, string | undefined>,
  key: string,
  fallback: string,
): string {
  const raw = (source[key] ?? "").trim();
  if (raw === "") {
    return fallback;
  }
  if (!AGENT_ID_PATTERN.test(raw)) {
    throw new ConfigError(
      `${key} 只能包含字母、数字、下划线或连字符（长度 1-64），当前为 "${raw}"`,
    );
  }
  return raw;
}

/** 通用整型配置读取（缺省 / 越界报错） */
function readInt(
  source: Record<string, string | undefined>,
  key: string,
  bounds: { default: number; min: number; max: number },
): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") {
    return bounds.default;
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    throw new ConfigError(
      `${key} 必须是 ${bounds.min}-${bounds.max} 的整数，当前为 "${raw.trim()}"`,
    );
  }
  return value;
}

/**
 * 宽松整型配置读取（性能调优项专用）：非法值静默回退默认值。
 * 与 readInt 的区别：readInt 报错（正确性约束），这里不报（调优项不阻断启动）。
 */
function readIntWithFallback(
  source: Record<string, string | undefined>,
  key: string,
  bounds: { default: number; min: number; max: number },
): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") {
    return bounds.default;
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    return bounds.default;
  }
  return value;
}

/** 布尔配置读取（true/false，缺省用 default） */
function readBool(
  source: Record<string, string | undefined>,
  key: string,
  defaultValue: boolean,
): boolean {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") {
    return true;
  }
  if (trimmed === "false" || trimmed === "0" || trimmed === "no") {
    return false;
  }
  throw new ConfigError(`${key} 只能是 true/false，当前为 "${raw.trim()}"`);
}

function readProjectsRoot(source: Record<string, string | undefined>): string {
  const key = "PROJECTS_ROOT";
  const raw = (source[key] ?? "").trim() || DEFAULT_PROJECTS_ROOT;
  // 相对路径基于进程工作目录解析为绝对路径，路径管理集中在服务端
  return resolve(process.cwd(), raw);
}

/** PAPERTEAM_RESEARCH_PROXY_URL：格式即校验（协议 / 端口 / 无 userinfo），存规范化 URL */
function readResearchConfig(source: Record<string, string | undefined>): ResearchNetworkConfig {
  const raw = readOptionalValue(source, "PAPERTEAM_RESEARCH_PROXY_URL");
  if (raw === undefined) {
    return {};
  }
  try {
    return { proxyUrl: formatResearchProxyUrl(parseResearchProxyUrl(raw)) };
  } catch (error) {
    if (error instanceof ResearchProxyConfigError) {
      throw new ConfigError(`PAPERTEAM_RESEARCH_PROXY_URL 无效：${error.message}`);
    }
    throw error;
  }
}

function readOptionalValue(
  source: Record<string, string | undefined>,
  key: string,
): string | undefined {
  const raw = (source[key] ?? "").trim();
  return raw === "" ? undefined : raw;
}

/** M14.9.1：Reviewer 输入模式（实验开关；未知值拒绝启动，不静默回退） */
function readClaimAuditMode(source: Record<string, string | undefined>): ClaimAuditMode {
  const raw = readOptionalValue(source, "PAPERTEAM_REVIEW_CLAIM_AUDIT");
  if (raw === undefined) return "auto";
  const mode = parseClaimAuditMode(raw);
  if (mode === undefined) {
    throw new ConfigError(`PAPERTEAM_REVIEW_CLAIM_AUDIT 只能是 ${CLAIM_AUDIT_MODES.join(" / ")}："${raw}"`);
  }
  return mode;
}

function readReviewUnitContextPolicy(source: Record<string, string | undefined>): ReviewUnitContextPolicy {
  const raw = readOptionalValue(source, "PAPERTEAM_REVIEW_UNIT_CONTEXT");
  if (raw !== undefined) {
    const policy = parseReviewUnitContextPolicy(raw);
    if (policy === undefined) {
      throw new ConfigError(`PAPERTEAM_REVIEW_UNIT_CONTEXT 只能是 ${REVIEW_UNIT_CONTEXT_POLICIES.join(" / ")}："${raw}"`);
    }
    return policy;
  }
  return readBool(source, "PAPERTEAM_REVIEW_UNIT_ISOLATION", false) ? "isolated_snapshot" : "shared_session";
}

function readReviewInputMode(source: Record<string, string | undefined>): "production" | "metadata_blind" {
  const value = readOptionalValue(source, "PAPERTEAM_REVIEW_INPUT_MODE") ?? "production";
  if (value !== "production" && value !== "metadata_blind") {
    throw new ConfigError(`PAPERTEAM_REVIEW_INPUT_MODE 只能是 production 或 metadata_blind："${value}"`);
  }
  return value;
}

/** M14.9.1 C1：任务级预算账本（路径未设 = 不启用；路径必须是绝对路径） */
function readGlobalBudget(source: Record<string, string | undefined>): Pick<WorkflowConfig, "globalBudget"> {
  const ledgerPath = readOptionalValue(source, "PAPERTEAM_GLOBAL_BUDGET_LEDGER");
  if (ledgerPath === undefined) return {};
  if (!isAbsolute(ledgerPath)) {
    throw new ConfigError(`PAPERTEAM_GLOBAL_BUDGET_LEDGER 必须是绝对路径："${ledgerPath}"`);
  }
  const maxCalls = readInt(source, "PAPERTEAM_GLOBAL_MAX_MODEL_CALLS", { default: 0, min: 0, max: 1_000_000 });
  const maxTokens = readInt(source, "PAPERTEAM_GLOBAL_MAX_TOKENS", { default: 0, min: 0, max: 2_000_000_000 });
  if (maxCalls === 0 && maxTokens === 0) {
    throw new ConfigError("PAPERTEAM_GLOBAL_BUDGET_LEDGER 已设置，但 PAPERTEAM_GLOBAL_MAX_MODEL_CALLS / PAPERTEAM_GLOBAL_MAX_TOKENS 均为 0（任务级账本必须至少有一个上限）");
  }
  return {
    globalBudget: {
      ledgerPath: resolve(ledgerPath),
      maxCalls,
      maxTokens,
      outputReserveTokens: readInt(source, "PAPERTEAM_GLOBAL_OUTPUT_RESERVE_TOKENS", { default: 16_000, min: 0, max: 1_000_000 }),
    },
  };
}
