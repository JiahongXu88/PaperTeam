/**
 * 审稿意见的认识状态（确定性标注；零模型）。
 *
 * 背景：分章节审阅只看 PDF 的文本层（视觉内容未评估）。公式、表格、算法在文本层是线性转写的：
 * 分式的分子分母分在前后两行、求和号与上下限错位、上下标写成 _{…} / ^{…}（见 paper/layoutText.ts）。
 * 审稿模型据此断言「公式排版错乱 / 损坏」，或把 _{…} / ^{…} 当成论文里的 LaTeX 残留——
 * 这些是对渲染效果的判断，审稿并没有看过渲染后的页面，却在报告里与已确认的问题同样呈现。
 *
 * 这里给这类意见打「待视觉核查」标签（只加标签：severity / category 原样保留，条目不删）。
 * 判定全部是确定性的词面 + 结构信号，不调用模型：
 *   layout-claim            意见断言排版 / 断行 / 缩进 / 换行等版面缺陷，或排版对象（公式 / 表格 /
 *                           图 / 算法）紧邻版面动词（错乱 / 损坏 / 散落 / 粘连 …）
 *   math-linearized         所引文字是线性转写的公式（带解析器的上下标标记）
 *   parser-script-notation  把 _{…} / ^{…} 当成论文里的 LaTeX 残留
 *   self-hedged             审稿方自己说只看到了抽取文字 / 图像本身看不到
 *   figure-appearance       对刻度 / 图例 / 线型等图形外观的判断
 *
 * 不降级的情形（证据在正文文字里，文本层就能确认）：
 *   - 两处定义 / 记号不一致等公式语义问题（没有版面断言）；
 *   - 技术语境里的常见动词（丢失目标 / 拆成子集 / 截断）没有紧邻公式结构词；
 *   - 视觉类目与已确定性核验的 finding（它们本来就看过图 / 机器可复核）。
 *
 * 另一类状态由审稿方自己声明：审稿指令要求「判断所需的材料不在上下文里」时不得写成已确认的
 * 缺陷，必须以疑问形式提出并标注「局部无法验证」（全文级 pass：写「无法核验」/
 * INSUFFICIENT_EVIDENCE）。带这些标注的意见打 selfDeclaredUnverifiable 标签——它和原文定位
 * 状态（grounding.location）是两回事：引文能在原文定位，结论本身仍可能未经核验。
 */

import type { FindingSeverity, FindingVisualCheckSignal, ReviewFinding } from "./finding.js";

type AssessableFinding = Pick<ReviewFinding, "message" | "claimText" | "category" | "verificationStatus">;

export interface FindingVisualCheck {
  /** 触发判定的确定性信号 */
  signals: FindingVisualCheckSignal[];
}

/** 版面缺陷的断言词：在学术意见里几乎只用来描述排版。「残留」只认与排版 / 抽取 / 标记相邻的用法 */
const LAYOUT_CLAIM =
  /排版|版式|断行|换行|空行|缩进|断词|粘连|乱码|转换痕迹|跨页|(?:排版|断词|抽取|转写|上标|下标|页眉|页脚|标记|格式)\s*残留|残留\s*(?:latex|标记|括号|花括号|符号|代码|写法)|typeset|garbled|line[- ]?breaks?|hyphenat|not (?:properly )?rendered|rendering (?:issues?|problems?|artefacts?|artifacts?)/iu;

/** 公式 / 表格 / 图 / 算法等排版对象（「式」前面的字排除掉正式 / 方式 / 形式这类词） */
const STRUCT =
  "(?<![正式形格模仪样版程])式\\s*[（(]?\\s*\\d+\\s*[）)]?|公式|方程|等式|分段函数|大括号|小括号|方括号|括号|求和号?|分式|分子|分母|上下限|上标|下标|矩阵|表格|表\\s*\\d+|图\\s*\\d+|算法\\s*\\d+|伪代码|formula|equation|table\\s*\\d+|figure\\s*\\d+|fig\\.\\s*\\d+|algorithm\\s*\\d+";
/** 只在描述版面时使用的动词 */
const LAYOUT_VERB = "错乱|损坏|散落|错位|挤在一起|粘在一起|连在一起|挤在|粘在|难以辨认|无法辨认";
/** 技术语境里也常见的动词：只在与公式结构词相邻时才算 */
const AMBIGUOUS_VERB = "拆成|拆开|断开|丢失|溢出";
const MATH_STRUCT =
  "(?<![正式形格模仪样版程])式\\s*[（(]?\\s*\\d+\\s*[）)]?|公式|方程|等式|分段函数|大括号|小括号|方括号|求和号?|分式|分子|分母|上下限|上标|下标|矩阵|formula|equation";

const BETWEEN = "[^，。；,;]{0,14}";
/** 排版对象紧邻版面动词（两个方向都算） */
const STRUCT_GARBLED = new RegExp(`(?:${STRUCT})${BETWEEN}(?:${LAYOUT_VERB})|(?:${LAYOUT_VERB})${BETWEEN}(?:${STRUCT})`, "iu");
/** 公式结构词紧邻「拆成 / 断开 / 丢失」：分式被拆、大括号丢失这类 */
const MATH_SPLIT = new RegExp(`(?:${MATH_STRUCT})${BETWEEN}(?:${AMBIGUOUS_VERB})|(?:${AMBIGUOUS_VERB})${BETWEEN}(?:${MATH_STRUCT})`, "iu");

/** 解析器给上下标加的标记（paper/layoutText.ts renderLineText 的产物） */
const SCRIPT_NOTATION = /[_^]\{/u;
/** 把标记说成论文里的 LaTeX 残留 / 写法 / 转换痕迹 */
const LATEX_RESIDUE = /latex[^。]{0,24}(?:残留|写法|形式|转换|痕迹|渲染|正确|原样)|(?:残留|写作|写成|出现)[^。]{0,12}latex/iu;

/** 审稿方自己声明：看到的只是抽取文字 / 图像本身看不到 */
const SELF_HEDGED = /抽取(?:造成的|问题|残留|假象|结果|的(?:结果|产物|文字)|文字)|图像本身|看不到图|从抽取出的|当前文本中|文本层|线性化|转写/u;
/** 图形外观（图片本身不可见，只有图内文字） */
const FIGURE_APPEARANCE = /刻度|图例|坐标轴|横轴|纵轴|图内文字|图中的(?:文字|标注|线)|线条|虚线|实线|箭头/u;

/**
 * 单条意见是否属于「只依据文本层对版式 / 渲染作出的判断」；不属于 → undefined。
 */
export function assessFinding(finding: AssessableFinding): FindingVisualCheck | undefined {
  if (finding.category === "visual" || finding.verificationStatus === "verified_deterministic") {
    return undefined;
  }
  const message = finding.message ?? "";
  const quoted = finding.claimText ?? "";
  const signals: FindingVisualCheckSignal[] = [];
  const layoutClaim = LAYOUT_CLAIM.test(message) || STRUCT_GARBLED.test(message) || MATH_SPLIT.test(message);
  if (layoutClaim) {
    signals.push("layout-claim");
  } else if (SELF_HEDGED.test(message) && FIGURE_APPEARANCE.test(message)) {
    // 图形外观：只在审稿方自己说只看到了抽取文字时才算（图例术语没定义这类由文字就能确认）
    signals.push("self-hedged", "figure-appearance");
  }
  if (SCRIPT_NOTATION.test(quoted) || SCRIPT_NOTATION.test(message)) {
    if (layoutClaim) {
      signals.push("math-linearized");
    }
    if (LATEX_RESIDUE.test(message)) {
      signals.push("parser-script-notation");
    }
  }
  return signals.length > 0 ? { signals } : undefined;
}

/** 打上待视觉核查标签的副本（不改原对象） */
export function withVisualCheck<T extends ReviewFinding>(finding: T, check: FindingVisualCheck): T {
  return { ...finding, visualCheckPending: true, visualCheckBasis: check.signals };
}

/** 审稿指令要求模型显式标注的措辞（SectionReviewService / FullPaperReviewService 的纪律原文） */
const SELF_DECLARED_UNVERIFIABLE = /局部无法验证|无法核验|INSUFFICIENT_EVIDENCE/u;

/** 审稿方自己声明未能核验：只看 message（引文是被评论的论文原文，不算审稿方的声明） */
export function isSelfDeclaredUnverifiable(finding: Pick<ReviewFinding, "message">): boolean {
  return SELF_DECLARED_UNVERIFIABLE.test(finding.message ?? "");
}

/**
 * 逐条标注：属于版式 / 渲染判断的条目返回带 visualCheckPending + 依据的副本，审稿方自己声明
 * 未能核验的条目返回带 selfDeclaredUnverifiable 的副本（两者独立，可同时带）；
 * 都没有命中时条目保持同一对象（输出与输入逐字节一致）；不修改输入。已带对应标记的条目不重算。
 */
export function assessFindings<T extends ReviewFinding>(findings: readonly T[]): T[] {
  return findings.map((finding) => {
    const visualCheck = finding.visualCheckPending === true ? undefined : assessFinding(finding);
    const declared = finding.selfDeclaredUnverifiable !== true && isSelfDeclaredUnverifiable(finding);
    if (visualCheck === undefined && !declared) {
      return finding;
    }
    const flagged = visualCheck === undefined ? finding : withVisualCheck(finding, visualCheck);
    return declared ? { ...flagged, selfDeclaredUnverifiable: true } : flagged;
  });
}

/** 报告里三类未经确认的意见状态各有多少条（从逐条标记统计；严重度是模型自评，原样计数） */
export interface FindingEpistemicSummary {
  /** 待视觉核查：只依据 PDF 文本层对版式 / 公式 / 图表呈现效果的判断 */
  visualCheckPending: number;
  visualCheckPendingBySeverity: Record<FindingSeverity, number>;
  /** 审稿方自己声明局部无法验证 */
  selfDeclaredUnverifiable: number;
  /** 模型填写了证据缺口（缺什么实验 / 对照 / 数据） */
  evidenceGap: number;
}

export function summarizeFindings(
  findings: readonly Pick<ReviewFinding, "severity" | "visualCheckPending" | "selfDeclaredUnverifiable" | "evidenceGap">[],
): FindingEpistemicSummary {
  const visualCheckPendingBySeverity: Record<FindingSeverity, number> = { critical: 0, major: 0, minor: 0, info: 0 };
  let selfDeclaredUnverifiable = 0;
  let evidenceGap = 0;
  for (const finding of findings) {
    if (finding.visualCheckPending === true) {
      visualCheckPendingBySeverity[finding.severity] += 1;
    }
    if (finding.selfDeclaredUnverifiable === true) {
      selfDeclaredUnverifiable += 1;
    }
    if (finding.evidenceGap !== undefined && finding.evidenceGap !== "") {
      evidenceGap += 1;
    }
  }
  const visualCheckPending = (["critical", "major", "minor", "info"] as const).reduce(
    (sum, severity) => sum + visualCheckPendingBySeverity[severity],
    0,
  );
  return { visualCheckPending, visualCheckPendingBySeverity, selfDeclaredUnverifiable, evidenceGap };
}

/**
 * 聚合报告读取时的同一道守卫：守卫上线前落盘的报告（没有标记字段）在 Web / CLI / Markdown
 * 导出里同样带上标签，并补 review.assessment。没有需要标记的条目时返回原对象（磁盘文件从不改写）。
 */
export function guardExistingReview<T extends Record<string, unknown>>(report: T): T {
  const findings = report["findings"];
  if (!Array.isArray(findings)) {
    return report;
  }
  const assessed = assessFindings(findings as ReviewFinding[]);
  const changed = assessed.some((finding, index) => finding !== findings[index]);
  if (!changed) {
    return report;
  }
  const review = report["review"];
  return {
    ...report,
    findings: assessed,
    ...(review !== null && typeof review === "object" && !Array.isArray(review)
      ? { review: { ...(review as Record<string, unknown>), assessment: summarizeFindings(assessed) } }
      : {}),
  };
}

const VISUAL_CHECK_BASE_NOTE =
  "待视觉核查（未经确认）：这条意见判断的是版式 / 公式 / 图表的呈现效果，依据只有 PDF 文本层——审稿没有看渲染后的页面。请对照 PDF 目视核查，不作为已确认的问题。";
const PARSER_NOTATION_NOTE = "文本里的 ^{…} / _{…} 是解析器给上下标加的标记（页面上通常显示为上标 / 下标），不应直接当成论文里印着 LaTeX 源码；以 PDF 页面为准。";
const MATH_LINEARIZED_NOTE = "公式在文本层是线性转写的（分式、求和号与上下标的样子和页面上不同），文本层里的错位不一定是论文的问题；以 PDF 页面为准。";

/** 统一说明文字（Markdown / Web / CLI 共用）；没有标记 → undefined */
export function visualCheckNote(finding: Pick<ReviewFinding, "visualCheckPending" | "visualCheckBasis">): string | undefined {
  if (finding.visualCheckPending !== true) {
    return undefined;
  }
  const basis = finding.visualCheckBasis ?? [];
  const detail = basis.includes("parser-script-notation")
    ? PARSER_NOTATION_NOTE
    : basis.includes("math-linearized")
      ? MATH_LINEARIZED_NOTE
      : "";
  return detail === "" ? VISUAL_CHECK_BASE_NOTE : `${VISUAL_CHECK_BASE_NOTE}${detail}`;
}

/** 简短标签（列表 / 卡片用） */
export const VISUAL_CHECK_SHORT_LABEL = "待视觉核查（未确认）";

/** 审稿方声明局部无法验证：逐条标签的说明（Markdown 报告用） */
export const SELF_DECLARED_NOTE =
  "审稿方声明局部无法验证（待核对）：判断这条意见所需的材料不在审稿上下文里（例如其他章节的正文、未纳入的表格或图、被引文献的实际内容），审稿方以疑问形式提出，未经核验；请对照原文核对，不作为已确认的问题。";
/** 同上，簇成员行 / Web 卡片里的短标签 */
export const SELF_DECLARED_SHORT_LABEL = "审稿方声明局部无法验证（待核对）";
/** 「未解决问题」里这类意见的说明 */
export const SELF_DECLARED_UNRESOLVED_NOTE =
  "材料不在审稿上下文里，以疑问形式提出，未经核验；请对照原文核对，不作为已确认的问题";

const SEVERITY_WORDS: Record<FindingSeverity, string> = { critical: "严重", major: "主要", minor: "次要", info: "提示" };

/**
 * 「结论状态」一行（Markdown 总体摘要用）：三类未经确认的意见状态各多少条，只列非零项；
 * 一条都没有 → undefined（守卫上线前的旧报告没有标记，不输出这一行）。
 */
export function assessmentLine(summary: FindingEpistemicSummary): string | undefined {
  const parts: string[] = [];
  if (summary.visualCheckPending > 0) {
    const bySeverity = (["critical", "major", "minor", "info"] as const)
      .filter((severity) => summary.visualCheckPendingBySeverity[severity] > 0)
      .map((severity) => `${SEVERITY_WORDS[severity]} ${summary.visualCheckPendingBySeverity[severity]}`);
    parts.push(`待视觉核查 ${summary.visualCheckPending} 条（${bySeverity.join(" / ")}；依据只有 PDF 文本层，未经确认）`);
  }
  if (summary.selfDeclaredUnverifiable > 0) {
    parts.push(`审稿方声明局部无法验证 ${summary.selfDeclaredUnverifiable} 条（材料不在审稿上下文里，未经核验）`);
  }
  if (summary.evidenceGap > 0) {
    parts.push(`带证据缺口说明 ${summary.evidenceGap} 条`);
  }
  return parts.length === 0 ? undefined : `- 结论状态：${parts.join(" · ")}`;
}
