/**
 * 状态 / 标签注册表：全应用唯一的"后端枚举 → 中文标签 + 语义色"映射。
 * 项目 / Run / 引用真实性 / 语义 verdict / 解析质量 / Stage / Finding 都从这里取，
 * 页面不再各自维护映射；未知值原样展示、中性色，不虚构。
 */

export type StatusTone = "neutral" | "ok" | "info" | "warn" | "danger" | "accent";

export interface StatusStyle {
  label: string;
  tone: StatusTone;
}

export const PROJECT_STATUS_STYLES: Record<string, StatusStyle> = {
  created: { label: "已创建", tone: "ok" },
  generated: { label: "已生成", tone: "ok" },
  failed: { label: "失败", tone: "danger" },
};

export const RUN_STATUS_STYLES: Record<string, StatusStyle> = {
  pending: { label: "排队中", tone: "neutral" },
  running: { label: "运行中", tone: "info" },
  awaiting_input: { label: "等待确认", tone: "warn" },
  completed: { label: "已完成", tone: "ok" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
};

/** 目标可行性等级（research.feasibility / assessment.target / HITL payload 携带） */
export const FEASIBILITY_LEVEL_STYLES: Record<string, StatusStyle> = {
  HIGH: { label: "高", tone: "ok" },
  MEDIUM: { label: "中", tone: "info" },
  LOW: { label: "低", tone: "warn" },
  INSUFFICIENT: { label: "证据不足", tone: "danger" },
};

/** 引用真实性（外部权威源确定性核验：学术库 + 软件官方仓库） */
export const METADATA_STATUS_STYLES: Record<string, StatusStyle> = {
  VERIFIED: { label: "已验证", tone: "ok" },
  METADATA_MISMATCH: { label: "元数据不一致", tone: "warn" },
  AMBIGUOUS: { label: "待确认", tone: "neutral" },
  NOT_FOUND: { label: "未找到", tone: "danger" },
  PROVIDER_ERROR: { label: "核验暂未完成", tone: "warn" },
  UNRESOLVED: { label: "核验暂未完成", tone: "warn" },
};

/**
 * 引用真实性状态文案（逐条记录）。记录带检索覆盖信息（v5）时按后端结论点明依据：
 *   经完整查询无匹配（各来源都回答了）/ 无匹配（部分来源未回答）/
 *   未核验（查询不充分）/ 未核验（检索不完整）；
 * 旧记录（无 lookupCoverage）保持原标签。前端只消费后端结论，不对任何文献做特判。
 * 与后端 ReviewReportExporter 的 citationStatusLabel 保持一致。
 */
/** 题名语言维度在记录上的最小视图（与后端 citation/titleLanguage.ts 同一判断、同一文案） */
interface TitleLanguageRecordView {
  mismatches?: ReadonlyArray<{ field?: string; expected?: string; kind?: string }>;
  titleLanguage?: { kind: string };
}

/** 记录的差异是否「只有题名语言差异（待核验）」；旧记录（差异项没有 kind）恒为 false */
export function isTitleLanguagePendingOnly(record: TitleLanguageRecordView): boolean {
  const mismatches = record.mismatches ?? [];
  return mismatches.length > 0 && mismatches.every((mismatch) => mismatch.kind === "cross_language_unconfirmed");
}

/**
 * 题名语言维度的说明文案（与后端 Markdown 报告 / 审稿上下文同文）：
 *   待核验：语种不同且权威源没有原文题名——不是已核验，也不构成引用错误；
 *   已按原文题名核验：语种不同，但权威源的原文题名与引用题名一致。
 * 与题名语言无关的记录 → undefined。
 */
export function titleLanguageNote(record: TitleLanguageRecordView): string | undefined {
  const pending = record.mismatches?.find((mismatch) => mismatch.kind === "cross_language_unconfirmed");
  if (pending !== undefined) {
    const cited = /\p{Script=Han}/u.test(pending.expected ?? "") ? "中文" : "外文";
    return `题名语言差异（待核验）：文中为${cited}题名，权威源记录为${cited === "中文" ? "外文" : "中文"}题名，未给出原文题名，无法确认两者等价；待人工核验，不构成引用错误`;
  }
  if (record.titleLanguage?.kind === "bilingual_verified") {
    return "题名语种不同，按权威源给出的原文题名核验一致";
  }
  return undefined;
}

/**
 * 「待视觉核查」的卡片标签（与后端 Markdown 报告 review/findingEpistemic.ts 同一口径）：
 * 这条意见判断的是版式 / 公式 / 图表的呈现效果，依据只有 PDF 文本层——审稿没有看渲染后的页面，
 * 结论未经确认。依据里的两种来源各自点明（解析器的上下标标记 / 公式的线性转写）。
 * 没有标记的 finding → 空数组。
 */
export function visualCheckLabels(finding: { visualCheckPending?: boolean; visualCheckBasis?: readonly string[] }): string[] {
  if (finding.visualCheckPending !== true) {
    return [];
  }
  const labels = ["待视觉核查（未确认：依据只有 PDF 文本层，需对照页面目视核查）"];
  const basis = finding.visualCheckBasis ?? [];
  if (basis.includes("parser-script-notation")) {
    labels.push("文本里的 ^{…} / _{…} 是解析器给上下标加的标记，不应直接当成论文里印着 LaTeX 源码");
  } else if (basis.includes("math-linearized")) {
    labels.push("公式在文本层是线性转写的，文本层里的错位不一定是论文的问题");
  }
  return labels;
}

/**
 * 「审稿方声明局部无法验证」的卡片标签（与后端 review/findingEpistemic.ts 同一口径）：
 * 审稿指令要求——判断所需的材料不在审稿上下文里时不得写成已确认的缺陷，必须以疑问形式提出并标注。
 * 这条意见未经核验，请对照原文核对；与原文定位状态无关（引文能定位，结论本身仍可能未经核验）。
 * 没有标记的 finding → 空数组。
 */
export function selfDeclaredLabels(finding: { selfDeclaredUnverifiable?: boolean }): string[] {
  return finding.selfDeclaredUnverifiable === true ? ["审稿方声明局部无法验证（待核对：材料不在审稿上下文里，以疑问形式提出，未经核验）"] : [];
}

export function metadataStatusText(
  record: { status: string; lookupCoverage?: { outcome?: string }; mismatches?: ReadonlyArray<{ kind?: string }> },
): string {
  // 差异只有题名语言差异（语种不同且无原文题名可比）→ 不写成「元数据不一致」
  if (record.status === "METADATA_MISMATCH" && isTitleLanguagePendingOnly(record)) {
    return "题名语言差异（待核验）";
  }
  const base = METADATA_STATUS_STYLES[record.status]?.label ?? record.status;
  const outcome = record.lookupCoverage?.outcome;
  if (outcome === undefined) {
    return base;
  }
  if (record.status === "NOT_FOUND") {
    if (outcome === "complete_no_match") {
      return "经完整查询无匹配";
    }
    return outcome === "no_answer" || outcome === "query_degraded" ? "未核验（检索不完整）" : "无匹配（部分来源未回答）";
  }
  if (record.status === "UNRESOLVED") {
    return outcome === "query_degraded" ? "未核验（查询不充分）" : "未核验（检索不完整）";
  }
  if (record.status === "PROVIDER_ERROR") {
    return "未核验（检索不完整）";
  }
  return base;
}

/**
 * (atomic claim, citation group) 语义核验 verdict（v4）。
 * INSUFFICIENT_EVIDENCE 视觉等级刻意弱于 UNSUPPORTED/CONTRADICTED（中性色）：
 * 它只表示自动核验无法判断，不是论文问题。
 */
export const SEMANTIC_VERDICT_STYLES: Record<string, StatusStyle> = {
  SUPPORTED: { label: "支持", tone: "ok" },
  PARTIALLY_SUPPORTED: { label: "部分支持", tone: "warn" },
  UNSUPPORTED: { label: "不支持", tone: "danger" },
  CONTRADICTED: { label: "存在矛盾", tone: "danger" },
  INSUFFICIENT_EVIDENCE: { label: "无法自动判断", tone: "neutral" },
  SKIPPED: { label: "跳过", tone: "neutral" },
  NO_CONTRADICTION_DETECTED: { label: "未发现明显矛盾", tone: "ok" },
};

/** 引用语义核验模式（off = 不执行；真实性核验不受影响，始终执行） */
export const CITATION_SEMANTIC_MODE_OPTIONS: ReadonlyArray<{
  value: "off" | "contradiction_only" | "full";
  label: string;
  help: string;
}> = [
  {
    value: "off",
    label: "关闭（推荐）",
    help: "仅核验参考文献真实性和元数据，不判断引用内容是否支持正文。",
  },
  {
    value: "contradiction_only",
    label: "仅检查明显冲突",
    help: "仅检查引用来源是否与正文论断存在明显矛盾。",
  },
  {
    value: "full",
    label: "完整核验",
    help: "逐条判断引用是否支持正文论断，耗时更长。",
  },
];

/** 语言润色策略（M5.4；只对 Improvement / Idea-to-Paper 生效，Quick Review 始终只读） */
export const STYLE_POLICY_OPTIONS: ReadonlyArray<{
  value: "suggest_only" | "apply_once";
  label: string;
  help: string;
}> = [
  {
    value: "suggest_only",
    label: "仅展示建议（默认）",
    help: "Style Reviewer 只给出语言风格建议，minor 级别的风格问题不进入自动修订。",
  },
  {
    value: "apply_once",
    label: "应用语言润色（一轮）",
    help: "Quality Gate 通过后询问一次：你勾选的 style 建议由 Writer 做 style-only 修订（不改数字 / 引用 / 公式 / 术语 / 结论），经确定性 invariant 检查后形成新修订并重新审稿与门禁。",
  },
];

/** 语义核验模式 → 简短状态文案（Review 报告 / 运行中的克制展示） */
export const CITATION_SEMANTIC_MODE_LABELS: Record<string, string> = {
  off: "引用语义核验未开启",
  contradiction_only: "引用语义核验：仅检查明显冲突",
  full: "引用语义核验：完整核验",
};

/** 证据不足 / 跳过的结构化原因（与后端 InsufficientReasonCode 对应） */
export const REASON_CODE_LABELS: Record<string, string> = {
  NO_EVIDENCE: "只获取到书目 metadata，没有摘要/正文等可判证据",
  ABSTRACT_ONLY: "仅有摘要（或仓库描述）级证据，论断超出其支持范围",
  FULLTEXT_UNAVAILABLE: "全文无法获取",
  PROVIDER_ERROR: "模型/检索 provider 查询失败",
  REFERENCE_UNVERIFIED: "文献真实性未确立，语义核验跳过",
  LOW_RELEVANCE: "现有证据与论断相关性不足",
  UNQUOTED_CONTRADICTION: "判矛盾但引不出逐字反向引文，矛盾结论不可采信",
  CITATION_BINDING_UNRESOLVED: "引用标记与论断的对应关系无法确定，未作语义判断",
  OWN_EXPERIMENT_RESOURCE_CITATION: "资源出处引用：本文实验设定由本研究自证，不需要被引文献证明",
};

/** 引用条目类型 */
export const REFERENCE_KIND_LABELS: Record<string, string> = {
  scholarly_paper: "学术论文",
  software: "软件",
  dataset: "数据集",
  documentation: "文档",
  web_resource: "网络资源",
  unknown: "未知类型",
};

// ---- Quality Gate（ruleId 集中注册；判定永远来自 Backend，这里只做展示映射） ----

/** gate 规则的展示与导航属性；target = 失败时可跳转的处理入口（按稳定 ruleId 派生，不解析 reason 文本） */
export interface GateRuleStyle {
  label: string;
  /** 该规则检查什么（一句话；FAIL 时帮助用户理解为什么这是 blocker） */
  description: string;
  /** blocker 的处理入口（缺省 = 留在门禁面板，看同轮审稿上下文 / 继续修订流程） */
  target?: { tab: "citations" | "evidence" | "overview"; evidenceAttention?: boolean };
}

export const GATE_RULE_STYLES: Record<string, GateRuleStyle> = {
  // 基础 9 条（quality/gates.ts；两条 workflow 与手动 API 都会产出）
  hallucinated_citations_zero: {
    label: "无虚构引用",
    description: "参考文献在公开学术库中不应被多源判定为查无此文。",
    target: { tab: "citations" },
  },
  citation_structure_valid: {
    label: "引用结构完整",
    description: "正文 \\cite 与参考文献一一对应，无缺失 / 重复 / 坏引用。",
    target: { tab: "citations" },
  },
  no_contradictory_evidence: {
    label: "无矛盾证据",
    description: "证据库中不存在与论文论断相矛盾的已核验证据。",
    target: { tab: "evidence", evidenceAttention: true },
  },
  unsupported_critical_claims_zero: {
    label: "关键论断有支撑",
    description: "事实审稿不应发现无支撑或被反驳的关键论断。",
  },
  blocking_issues_zero: {
    label: "无阻断性问题",
    description: "审稿意见中不应存在标记为阻断（blocking）的问题。",
  },
  open_critical_major_zero: {
    label: "严重与主要问题清零",
    description: "未解决的 critical / major 审稿问题应为 0。",
  },
  academic_score_threshold: {
    label: "学术评分达标",
    description: "学术审稿总分需达到当前目标的最低分（阈值见门禁设置）。",
  },
  style_risk_threshold: {
    label: "文风风险可控",
    description: "文风风险分不应超过当前目标的上限（阈值见门禁设置）。",
  },
  target_feasibility: {
    label: "目标可行性达标",
    description: "研究目标相对当前证据基础的可行性不应为低或证据不足。",
    target: { tab: "overview" },
  },
  // Citation Integrity 组（仅当 gate 输入包含引用完整性统计时出现；当前 workflow 不注入）
  citation_fabrication_zero: {
    label: "无疑似捏造引用",
    description: "多个学术库一致查无此文的引用应为 0（需人工确认后修复）。",
    target: { tab: "citations" },
  },
  citation_not_found_obligatory_zero: {
    label: "必需引用可查证",
    description: "支撑关键论断的引用不应处于「学术库未找到」状态。",
    target: { tab: "citations" },
  },
  citation_metadata_mismatch_critical_zero: {
    label: "关键元数据一致",
    description: "标题 / DOI 级别与学术库不符的引用应为 0。",
    target: { tab: "citations" },
  },
  citation_unsupported_critical_zero: {
    label: "关键论断引用有支撑",
    description: "语义核验判为不支持 / 矛盾的关键论断引用应为 0。",
    target: { tab: "citations" },
  },
  citation_semantic_verification_off: {
    label: "引用语义核验未开启",
    description: "本轮未开启引用语义核验，语义类规则不参与判定（不是失败）。",
    target: { tab: "citations" },
  },
  citation_insufficient_evidence_review: {
    label: "证据不足人工复核",
    description: "自动核验无法判断的引用需要人工复核，但不阻断进入 Final。",
    target: { tab: "citations" },
  },
  // Citation Preservation（M5.6：修订不得无依据丢失上一修订中的既有引用；确定性比较修订快照）
  citation_keys_preserved: {
    label: "引用保持",
    description: "相对上一修订，正文实际引用的 key 不应在没有修订计划依据的情况下消失（全部删光为硬失败）。",
    target: { tab: "citations" },
  },
  citation_preservation_not_applicable: {
    label: "引用保持不可比较",
    description: "首轮 / 无前序修订 / 用户恢复历史修订时无法比较引用变化，本规则不参与判定（不是通过）。",
    target: { tab: "citations" },
  },
  // M14.9.5.4：作者实验数据对论文论断的确定性复算（预先登记的协议 / 过滤 / 计算）
  experiment_claims_recomputed: {
    label: "实验论断复算",
    description: "预先登记的论文数值论断按作者实验数据（哈希绑定）确定性复算；矛盾阻止 Final，无法复算记为未评估（不是已核验）。",
  },
  patch_validation_publishable: {
    label: "修订补丁可发布",
    description: "本轮修订补丁全部通过范围 / 事实 / 引用核验，且无未归因违规。",
  },
  // M14.9.5.2：长文档单元审稿的跨单元 / 跨章核对执行情况（informational，恒不参与判定）
  review_unit_context_reported: {
    label: "跨单元核对执行情况",
    description: "长文档逐单元审稿时，被引的其他单元表 / 图 / 公式是否随单元送审；未附上的对象列为 NOT_EVALUATED（未核对，不是一致）。",
  },
  review_cross_chapter_reported: {
    label: "跨章一致性审查执行情况",
    description: "跨章一致性审查是否实际执行；失败时跨章核对为 NOT_EVALUATED，没有跨章问题不代表没有冲突。",
  },
  // M17.1：默认学术风格与过度防御性表达审查（建议性维度，不参与科学正确性判定）
  academic_style_audit_reported: {
    label: "学术风格审查覆盖",
    description: "默认审查模板化套话、无信息防御性限定、重复自谦与贡献弱化；只报告覆盖与处置情况，风格问题不阻止 Final。部分 / 失败时显示为未评估（未审单元的风格问题未知）。这不是 AI 生成检测。",
  },
  // M15.6：跨节数值一致性（摘要 / 结论 ↔ 结果表；确定性零模型检查）
  cross_section_numeric_consistency: {
    label: "跨节数值一致",
    description: "摘要 / 结论中的关键数值与结果表格的对应关系经确定性核验；矛盾（如摘要数值与表格不符）阻止 Final，绑定不唯一 / 聚合口径等无法判定的情形如实记为未评估（不是一致）。",
  },
  // M16 后续：审稿意见的确定性证书核验
  review_findings_certified: {
    label: "审稿意见证书核验",
    description: "审稿人指出的数值问题经确定性复算（正文数值 ↔ 唯一绑定的表格单元格；倍数论断 ↔ 所引表格全部比值候选）。证书成立且来源为作者源稿 → 已核验缺陷（阻止 Final）；只在转写稿上成立 → 需对照原件；没有被证实的矛盾不等于没有问题。",
  },
};

/**
 * 语义为「不参与判定 / 人工复核」的规则（后端恒 passed:true）：展示为中性
 * 「未参与」而不是绿色「通过」，避免把「没检查」误读成「检查了且没问题」。
 * INSUFFICIENT_EVIDENCE ≠ 论文错误，刻意不用 danger 色。
 */
export const GATE_RULES_NEUTRAL: ReadonlySet<string> = new Set([
  "citation_semantic_verification_off",
  "citation_insufficient_evidence_review",
  "citation_preservation_not_applicable",
  "fact_preservation_not_applicable",
  "review_unit_context_reported",
  "review_cross_chapter_reported",
  "academic_style_audit_reported",
]);

/**
 * M14.9.5.4：规则执行状态的展示（后端给出 status 时优先使用；NOT_EVALUATED 永远不是绿色「通过」）。
 * required 的 NOT_EVALUATED 会阻止 Final（passed=false），展示为警示而不是红色「违规」。
 */
export const GATE_RULE_STATUS_STYLES: Record<string, StatusStyle> = {
  PASS: { label: "通过", tone: "ok" },
  FAIL: { label: "未通过", tone: "danger" },
  NOT_EVALUATED: { label: "未评估", tone: "warn" },
  NOT_EVALUATED_REQUIRED: { label: "未评估（必需）", tone: "warn" },
  NOT_APPLICABLE: { label: "不适用", tone: "neutral" },
  INFO: { label: "仅呈现", tone: "neutral" },
  // M15.7：未校准分数阈值（academicScore≥80 / styleRisk≤35）Advisory 化——阈值未经独立校准，
  // 不再单独否决（Legacy FAIL 保留为历史对照，见规则 advisory 载荷）；呈现为信息而非通过/违规
  ADVISORY: { label: "建议参考（未校准）", tone: "info" },
};

/** gate 整体结论（PASS 只表示允许进入 Final，不是「论文完美」） */
export const GATE_OUTCOME_STYLES: Record<string, StatusStyle> = {
  passed: { label: "通过", tone: "ok" },
  failed: { label: "未通过", tone: "danger" },
};

/** 证据等级 */
export const EVIDENCE_LEVEL_LABELS: Record<string, string> = {
  abstract: "摘要",
  metadata: "书目元数据",
  snippet: "检索片段",
  web: "网页",
  fulltext: "全文",
  repository: "官方仓库",
  official_docs: "官方文档",
};

export const EXTRACTION_QUALITY_STYLES: Record<string, StatusStyle> = {
  good: { label: "良好", tone: "ok" },
  partial: { label: "部分", tone: "warn" },
  poor: { label: "较差", tone: "danger" },
};

export const SKILL_STATUS_STYLES: Record<string, StatusStyle> = {
  installed: { label: "已安装", tone: "ok" },
  disabled: { label: "已停用", tone: "warn" },
};

/** Evidence 核验状态（EvidenceStore VerificationStatus；与 Citation 的核验状态是两套语义） */
export const EVIDENCE_VERIFICATION_STYLES: Record<string, StatusStyle> = {
  unverified: { label: "待核验", tone: "neutral" },
  verified: { label: "已核验", tone: "ok" },
  plausible: { label: "大体可信", tone: "info" },
  mismatch: { label: "与来源不符", tone: "danger" },
  unverifiable: { label: "无法核验", tone: "warn" },
  not_found: { label: "未找到来源", tone: "danger" },
};

/** 证据支撑强度（contradictory 是 Quality Gate 的 no_contradictory_evidence 依据） */
export const SUPPORT_STRENGTH_STYLES: Record<string, StatusStyle> = {
  direct: { label: "直接支撑", tone: "ok" },
  partial: { label: "部分支撑", tone: "info" },
  indirect: { label: "间接相关", tone: "neutral" },
  contradictory: { label: "与论断矛盾", tone: "danger" },
};

/** 证据核验深度 */
export const VERIFICATION_LEVEL_LABELS: Record<string, string> = {
  metadata: "书目信息",
  abstract: "摘要级",
  fulltext: "全文级",
  user_confirmed: "人工确认",
};

/** Review finding 严重度（tone 用于旧式 status 药丸；卡片 / 统计块用 severity 自己的语义色类） */
export const SEVERITY_STYLES: Record<string, StatusStyle> = {
  critical: { label: "严重", tone: "danger" },
  major: { label: "主要", tone: "warn" },
  minor: { label: "次要", tone: "info" },
  info: { label: "提示", tone: "neutral" },
};

export const SEVERITY_ORDER = ["critical", "major", "minor", "info"] as const;

export const FINDING_CATEGORY_LABELS: Record<string, string> = {
  fact: "事实",
  academic: "学术",
  style: "表达",
  citation: "引用",
  consistency: "一致性",
};

/** Workflow stage → 用户可读名称（未知 stage 原样显示；与 backend definitions.ts 的 stage id 对齐） */
export const STAGE_LABELS: Record<string, string> = {
  // M14.2 thesis_from_papers
  "thesis.ingest": "研究输入登记核验",
  "thesis.contributions": "提取研究贡献",
  "hitl.scope_and_version": "等待确认范围与贡献",
  "hitl.fact_conflicts": "等待裁决事实冲突",
  "thesis.storyline": "规划主线与大纲",
  "thesis.evidence_supply": "定向文献补证",
  "hitl.author_decision": "等待缺材料决定",
  // existing_paper_review
  "paper.ensure": "解析论文结构",
  "citation.extract": "提取引用",
  "citation.metadata": "核验引用真实性",
  "citation.claims": "核验论断与引用一致性",
  "review.sections": "分章节审阅",
  "review.aggregate": "生成 Review 报告",
  // M12 A9 目标参照系（idea_to_paper / existing_paper_improvement 共用；未配置 target 时为显式 no-op）
  "target.benchmark": "目标期刊文献基准",
  "target.profile": "目标期刊实证画像",
  "target.readiness": "目标就绪度判定",
  // idea_to_paper
  "research.idea": "调研",
  "evidence.ground": "证据核验",
  "research.feasibility": "可行性评估",
  "hitl.feasibility_confirm": "等待确认可行性",
  "outline.plan": "规划大纲",
  "hitl.outline_confirm": "等待确认大纲",
  "hitl.evidence_supply": "等待证据供给决策",
  "writing.sections": "分节写作",
  // 共享后段（idea_to_paper / existing_paper_improvement）
  "citation.verify": "引用核验",
  "review.run": "三路审阅",
  "quality.gate": "Quality Gate",
  "revision.plan": "生成修订计划",
  "revision.revise": "修订",
  "revision.apply": "应用改进计划",
  "revision.validate": "修订复核",
  "hitl.revision_validation": "等待修订复核决策",
  "revision.restore_facts": "确定性事实恢复",
  "revision.repair_latex": "修复编译错误",
  "hitl.revision_stalled": "等待修订决策",
  "hitl.revision_overflow": "等待修订决策",
  "hitl.style_polish": "等待语言润色决策",
  "revision.style_polish": "语言润色",
  "build.draft": "构建论文",
  "build.final": "生成 Final",
  // existing_paper_improvement
  "import.parse": "校验项目结构",
  "import.baseline_build": "基线编译",
  "import.understand": "论文理解",
  "assessment.target": "目标评估",
  "plan.improvement": "制定改进计划",
  "hitl.plan_confirm": "等待确认改进计划",
  // topic_survey（M11.1.4：内部 stage key 技术命名，展示层用友好名称）
  "research.plan": "规划综述研究",
  "hitl.research_plan": "等待确认研究计划",
  "survey.search": "检索文献",
  "hitl.literature_selection": "等待确认文献集合",
  "survey.fulltext": "准备全文",
  "survey.matrix": "理解文献（综述矩阵）",
  "hitl.matrix_confirm": "等待确认综述矩阵",
  "survey.synthesis": "跨论文综合",
  "survey.outline": "规划综述大纲",
};

export const COMPLETION_LABELS: Record<string, string> = {
  final: "最终稿",
  draft: "草稿",
  review: "Review 报告",
  survey: "综述大纲",
};

/**
 * 修订迭代收敛结论（iteration-history outcome；确定性判定，无 LLM）。
 * PASS / IMPROVED = 继续推进；CONVERGED（连续无实质改善）/ REGRESSION（退化）
 * = 转 HITL；MAX 迭代由 overflow HITL 承载（不在 outcome 枚举中）。
 */
export const ITERATION_OUTCOME_STYLES: Record<string, StatusStyle> = {
  PASS: { label: "已通过", tone: "ok" },
  IMPROVED: { label: "有实质改善", tone: "info" },
  CONVERGED: { label: "不再收敛", tone: "warn" },
  REGRESSION: { label: "出现退化", tone: "danger" },
};

/**
 * M11.3 产品终态语义（stalled/overflow HITL 的 failureClass + run 完成的
 * qualityStatus 同一注册表）：QUALITY_NOT_REACHED / NO_PROGRESS /
 * AUTHOR_DECISION_REQUIRED 是诚实终态（amber，不是红色系统崩溃）；
 * 只有 SYSTEM_FAILED 用 danger。
 */
export const TERMINAL_STATUS_STYLES: Record<string, StatusStyle> = {
  PASS: { label: "完整性与已证实缺陷检查通过", tone: "ok" },
  REVISION_TASK_COMPLETE: { label: "返修任务完成", tone: "ok" },
  QUALITY_NOT_REACHED: { label: "质量未达标（Draft 可用）", tone: "warn" },
  NO_PROGRESS: { label: "自动修订已达收敛上限", tone: "warn" },
  AUTHOR_DECISION_REQUIRED: { label: "需要作者裁决", tone: "accent" },
  SYSTEM_FAILED: { label: "系统级失败（守卫未满足）", tone: "danger" },
};

/**
 * M11.4 分层终态徽章（existing-paper 改进 run 的 completion 携带；旧 run 无 = 单层语义）：
 * 返修任务层回答「审稿意见是否全部闭环且修订安全」；全稿层回答「是否还有已证实 / 未核验的阻断项」。
 * M15 长程：全稿层不宣称「可投稿」——目标期刊水平未经独立校准（L4 UNVALIDATED）。
 */
export const REVISION_TASK_VERDICT_STYLES: Record<string, StatusStyle> = {
  PASS: { label: "返修任务完成", tone: "ok" },
  FAIL: { label: "返修任务未通过", tone: "danger" },
  AUTHOR_DECISION_REQUIRED: { label: "返修需作者裁决", tone: "accent" },
};

export const PUBLICATION_READINESS_STYLES: Record<string, StatusStyle> = {
  READY: { label: "无阻断项（不代表可投稿）", tone: "ok" },
  NOT_READY: { label: "存在阻断项", tone: "warn" },
  AUTHOR_DECISION_REQUIRED: { label: "全稿层需作者裁决", tone: "accent" },
};

/** TERMINAL_STATUS_STYLES 的用户可读说明（与后端 classifyTerminalStatus 同口径） */
export const TERMINAL_STATUS_HINTS: Record<string, string> = {
  PASS: "完整性与已证实缺陷检查通过，论文已冻结（不代表达到任何期刊水平或可投稿）。",
  REVISION_TASK_COMPLETE:
    "返修任务完成：外审意见全部闭环、修订引入违规为零；全稿层结论见下方分层判定（剩余为全稿质量 / 基线继承风险），修订稿以 Draft 形式提供。",
  QUALITY_NOT_REACHED: "论文已生成，但自动质量验收未达到目标；Draft 可用，剩余问题见质量报告。",
  NO_PROGRESS: "自动修订已达到收敛上限，继续自动修改预计收益有限；当前稿可作为 Draft 使用。",
  AUTHOR_DECISION_REQUIRED: "自动修订已停止：剩余问题需要作者提供研究判断或额外数据（语言模型改稿无法解决）。",
  SYSTEM_FAILED: "事实 / 引用守卫未满足（冻结产物不安全）——系统级失败，需要排查修订链。",
};

/** 修订来源（ManuscriptVersionDTO.source）的中文标签：用户看到的是业务动作，不是工程标识 */
export const REVISION_SOURCE_LABELS: Record<string, string> = {
  baseline: "初始基线",
  "outline.plan": "大纲定稿",
  "writing.sections": "初稿写作",
  "review.snapshot": "审稿快照",
  "revision.revise": "审稿修订",
  "revision.apply": "应用改进计划",
  "revision.repair_latex": "编译修复",
  "revision.style_polish": "语言润色",
  "revision.restore": "版本恢复",
};

/** 版本比较的章节状态标签（确定性 diff 结果） */
export const COMPARE_STATUS_STYLES: Record<string, StatusStyle> = {
  unchanged: { label: "未变化", tone: "neutral" },
  modified: { label: "已修改", tone: "info" },
  added: { label: "新增", tone: "ok" },
  removed: { label: "已移除", tone: "warn" },
};

export function stageLabel(stageId: string | undefined): string | undefined {
  return stageId === undefined ? undefined : (STAGE_LABELS[stageId] ?? stageId);
}

/**
 * 各 WorkflowKind 的 stage 顺序模板（时间线展示用）。
 * 与 backend definitions.ts 的 plan() 顺序一致；hitl = 等待用户输入的节点；
 * conditional = 按运行条件可能跳过 / 重复（展示为「按需」）。
 * 集中在这里维护，组件不得各自散落 switch。
 */
export interface StageSequenceEntry {
  stageId: string;
  hitl?: boolean;
  conditional?: boolean;
}

export const WORKFLOW_STAGE_SEQUENCES: Record<string, readonly StageSequenceEntry[]> = {
  existing_paper_review: [
    { stageId: "paper.ensure" },
    { stageId: "citation.extract" },
    { stageId: "citation.metadata" },
    { stageId: "citation.claims", conditional: true },
    { stageId: "review.sections" },
    { stageId: "review.aggregate" },
  ],
  idea_to_paper: [
    // M12 A9：target 三 stage 先行（条件 no-op，但确实计入 completedStages——
    // 不列出会让「阶段进度」与 API 的 completedStages 对不上）
    { stageId: "target.benchmark", conditional: true },
    { stageId: "target.profile", conditional: true },
    { stageId: "target.readiness", conditional: true },
    { stageId: "research.idea" },
    { stageId: "evidence.ground" },
    { stageId: "research.feasibility" },
    { stageId: "hitl.feasibility_confirm", hitl: true },
    { stageId: "outline.plan" },
    { stageId: "hitl.outline_confirm", hitl: true },
    { stageId: "hitl.evidence_supply", hitl: true, conditional: true },
    { stageId: "writing.sections" },
    { stageId: "citation.verify" },
    { stageId: "review.run" },
    { stageId: "quality.gate" },
    { stageId: "revision.plan", conditional: true },
    { stageId: "revision.revise", conditional: true },
    { stageId: "hitl.revision_stalled", hitl: true, conditional: true },
    { stageId: "hitl.revision_overflow", hitl: true, conditional: true },
    { stageId: "hitl.style_polish", hitl: true, conditional: true },
    { stageId: "revision.style_polish", conditional: true },
    { stageId: "build.draft", conditional: true },
    { stageId: "revision.repair_latex", conditional: true },
    { stageId: "build.final", conditional: true },
  ],
  topic_survey: [
    { stageId: "research.plan" },
    { stageId: "hitl.research_plan", hitl: true },
    { stageId: "survey.search" },
    { stageId: "hitl.literature_selection", hitl: true },
    { stageId: "survey.fulltext" },
    { stageId: "survey.matrix" },
    { stageId: "hitl.matrix_confirm", hitl: true },
    { stageId: "survey.synthesis" },
    { stageId: "survey.outline" },
    { stageId: "hitl.outline_confirm", hitl: true },
    // M11.2 写作链（与 idea_to_paper 共享后段同 id）
    { stageId: "writing.sections" },
    { stageId: "citation.verify" },
    { stageId: "review.run" },
    { stageId: "quality.gate" },
    { stageId: "revision.plan", conditional: true },
    { stageId: "revision.revise", conditional: true },
    { stageId: "revision.validate", conditional: true },
    { stageId: "hitl.revision_validation", hitl: true, conditional: true },
    { stageId: "hitl.revision_stalled", hitl: true, conditional: true },
    { stageId: "hitl.revision_overflow", hitl: true, conditional: true },
    { stageId: "build.draft", conditional: true },
    { stageId: "revision.repair_latex", conditional: true },
    { stageId: "build.final", conditional: true },
  ],
  thesis_from_papers: [
    // M14.2：研究成果输入集 → 学位论文（前段 + 共享后段，同 id 复用）
    { stageId: "thesis.ingest" },
    { stageId: "thesis.contributions" },
    { stageId: "hitl.scope_and_version", hitl: true },
    { stageId: "hitl.fact_conflicts", hitl: true, conditional: true },
    { stageId: "thesis.storyline" },
    { stageId: "hitl.outline_confirm", hitl: true },
    { stageId: "thesis.evidence_supply" },
    { stageId: "hitl.author_decision", hitl: true, conditional: true },
    { stageId: "writing.sections" },
    { stageId: "citation.verify" },
    { stageId: "review.run" },
    { stageId: "quality.gate" },
    { stageId: "revision.plan", conditional: true },
    { stageId: "revision.revise", conditional: true },
    { stageId: "revision.validate", conditional: true },
    { stageId: "hitl.revision_validation", hitl: true, conditional: true },
    { stageId: "hitl.revision_stalled", hitl: true, conditional: true },
    { stageId: "hitl.revision_overflow", hitl: true, conditional: true },
    { stageId: "build.draft", conditional: true },
    { stageId: "revision.repair_latex", conditional: true },
    { stageId: "build.final", conditional: true },
  ],
  existing_paper_improvement: [
    { stageId: "import.parse" },
    { stageId: "import.baseline_build" },
    { stageId: "import.understand" },
    { stageId: "target.benchmark", conditional: true },
    { stageId: "target.profile", conditional: true },
    { stageId: "target.readiness", conditional: true },
    { stageId: "citation.verify" },
    { stageId: "review.run" },
    { stageId: "assessment.target" },
    { stageId: "plan.improvement" },
    { stageId: "hitl.plan_confirm", hitl: true },
    { stageId: "revision.apply" },
    { stageId: "quality.gate" },
    { stageId: "revision.plan", conditional: true },
    { stageId: "revision.revise", conditional: true },
    { stageId: "hitl.revision_stalled", hitl: true, conditional: true },
    { stageId: "hitl.revision_overflow", hitl: true, conditional: true },
    { stageId: "hitl.style_polish", hitl: true, conditional: true },
    { stageId: "revision.style_polish", conditional: true },
    { stageId: "build.draft", conditional: true },
    { stageId: "revision.repair_latex", conditional: true },
    { stageId: "build.final", conditional: true },
  ],
};

/** existing_paper_review：citationSemanticMode=off 时真实跳过 citation.claims（与后端 plan 一致） */
export function stageSequenceFor(kind: string | undefined, citationSemanticMode?: string): readonly StageSequenceEntry[] {
  const sequence = WORKFLOW_STAGE_SEQUENCES[kind ?? "idea_to_paper"] ?? [];
  if (kind === "existing_paper_review" && citationSemanticMode === "off") {
    return sequence.filter((entry) => entry.stageId !== "citation.claims");
  }
  return sequence;
}

/** 未知状态兜底：原样展示、中性色 */
export function statusStyleOf(
  registry: Record<string, StatusStyle>,
  key: string | undefined,
  fallbackLabel?: string,
): StatusStyle {
  if (key === undefined) {
    return { label: fallbackLabel ?? "—", tone: "neutral" };
  }
  return registry[key] ?? { label: key, tone: "neutral" };
}
