/**
 * 检索覆盖（lookupCoverage，v5）：一次 metadata 核验背后的检索到底做得多完整。
 *
 * 三种事实必须与「经完整查询无匹配」区分开，不能都显示成同一句「未找到」：
 *   query_degraded    查询本身不充分（可查字段太少 / 标题像出版项）——无匹配不构成证据，
 *                     结论降为 UNRESOLVED；
 *   partial_no_match  有来源回答无匹配，但另有来源出错 / 超时 / 限流；
 *   no_answer         没有任何来源给出结论。
 * 本模块只有纯函数：查询质量评估 + 覆盖事实 → 结构化记录与人读 note。来源名单必须
 * 逐个点名（哪些回答了无匹配、哪些没能回答），不替用户下「文献不存在」的结论。
 */

import type { CitationLookupCoverage, CitationLookupCoverageOutcome, ScholarlyProvider } from "./integrity.js";
import type { RejectedCandidate, ResolverLookupSummary, ScholarlyQuery } from "./scholarly.js";

/** 学术库来源的人读名称（进入报告与界面的 note） */
export const PROVIDER_DISPLAY_NAMES: Record<ScholarlyProvider, string> = {
  crossref: "Crossref",
  openalex: "OpenAlex",
  "semantic-scholar": "Semantic Scholar",
  arxiv: "arXiv",
};

export function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY_NAMES[provider as ScholarlyProvider] ?? provider;
}

function joinNames(providers: readonly string[]): string {
  return providers.map((provider) => providerDisplayName(provider)).join("、");
}

export interface QueryQuality {
  degraded: boolean;
  /** 降级原因（进入 lookupCoverage.note 与记录 error） */
  reason?: string;
}

/** 卷(期):页 —— 刊名 + 卷期页码被误当标题的最强信号 */
const VOLUME_ISSUE_PAGES = /\b\d+\s*\(\d+\s*[-–]?\s*\d*\)\s*[:：]\s*\d/;
const VOLUME_NO_PAGES = /\b(?:vol|no|pp|pages)\.?\s*\d+/i;
const JOURNALISH = /学报|journal|transactions|proceedings|conference|期刊|会议论文集/i;
const PAGES_PATTERN = /\bpp?\.\s*\d+|\bpages\s+\d+/i;

/**
 * 查询是否充分到足以支撑「无匹配」结论。显式标识（DOI / arXiv id）在手时查询总是
 * 充分的——它本身就是权威源可回答的问题；否则看标题：过短（拉丁 ≤1 词 / 汉字 ≤3 字）
 * 或形似出版项（刊名 + 卷期页码）的标题检索不到东西说明不了任何事。
 */
export function assessQueryQuality(query: ScholarlyQuery): QueryQuality {
  const title = (query.title ?? "").trim();
  if (query.doi !== undefined || query.arxivId !== undefined) {
    return { degraded: false };
  }
  if (title === "") {
    return { degraded: true, reason: "无可查字段（无标题 / DOI / arXiv id）" };
  }
  if (!/\p{L}/u.test(title)) {
    return { degraded: true, reason: `标题不含文字（「${title.slice(0, 60)}」）` };
  }
  const hanCount = (title.match(/\p{Script=Han}/gu) ?? []).length;
  const latinWords = (title.match(/[\p{Script=Latin}][\p{Script=Latin}\p{N}'’\-]*/gu) ?? []).length;
  if (hanCount === 0 && latinWords <= 1) {
    return { degraded: true, reason: `标题过短（「${title.slice(0, 60)}」）` };
  }
  if (hanCount > 0 && hanCount <= 3 && latinWords === 0) {
    return { degraded: true, reason: `标题过短（「${title}」）` };
  }
  if (
    VOLUME_ISSUE_PAGES.test(title) ||
    VOLUME_NO_PAGES.test(title) ||
    (JOURNALISH.test(title) && PAGES_PATTERN.test(title))
  ) {
    return { degraded: true, reason: `标题疑似出版项（刊名 / 卷期页码）而非题名：「${title.slice(0, 80)}」` };
  }
  return { degraded: false };
}

/** 查询携带的显式标识的人读形态（"DOI:10.x" / "arXiv:1904.01975"） */
export function describeExplicitIdentifier(query: ScholarlyQuery): string | undefined {
  if (query.arxivId !== undefined) {
    return `arXiv:${query.arxivId}`;
  }
  return query.doi !== undefined ? `DOI:${query.doi}` : undefined;
}

function describeRejections(rejected: readonly RejectedCandidate[]): string {
  return rejected
    .map((candidate) => {
      const reasons = candidate.reasons
        .map((reason) =>
          reason === "type"
            ? `类型不符（${candidate.recordType === "dataset" ? "数据集" : (candidate.recordType ?? "非论文记录")}）`
            : "标识不一致",
        )
        .join(" + ");
      const identity = candidate.doi ?? (candidate.arxivId !== undefined ? `arXiv:${candidate.arxivId}` : undefined);
      return `${providerDisplayName(candidate.provider)} 检索到标题相近但${reasons}的候选${identity !== undefined ? `（${identity}）` : ""}已拒绝`;
    })
    .join("；");
}

/**
 * 覆盖事实 → 结构化记录。degradedReason 非空表示查询本身不充分：无论各来源怎么回答，
 * 结论都是 query_degraded（无匹配不构成证据）。
 */
export function buildLookupCoverage(summary: ResolverLookupSummary): CitationLookupCoverage {
  const notFound = [...new Set(summary.notFound)];
  const errored = [...new Set(summary.errored)];
  const rejected = [...new Set(summary.rejected)];
  const rejectedProviders = rejected.length > 0 ? rejected.length : undefined;
  const identifierNote =
    summary.explicitIdentifier !== undefined && !summary.identifierChecked
      ? `显式标识 ${summary.explicitIdentifier} 未获任何权威源确认`
      : undefined;
  const rejectionNote = summary.rejectedDetail.length > 0 ? describeRejections(summary.rejectedDetail) : undefined;

  let outcome: CitationLookupCoverageOutcome;
  let note: string;
  if (summary.degradedReason !== undefined) {
    outcome = "query_degraded";
    const parts = [`查询不充分（${summary.degradedReason}）`];
    if (notFound.length > 0) {
      parts.push(`${joinNames(notFound)} 的无匹配不构成证据`);
    }
    if (errored.length > 0) {
      parts.push(`${joinNames(errored)} 查询失败`);
    }
    note = parts.join("；");
  } else if (notFound.length === 0) {
    outcome = "no_answer";
    note =
      errored.length > 0
        ? `${joinNames(errored)} 查询失败 / 超时，没有任何来源给出结论`
        : "没有任何来源能回答此类查询";
  } else if (errored.length === 0) {
    outcome = "complete_no_match";
    note = `${joinNames(notFound)} 均已完成检索并回答无匹配`;
  } else {
    outcome = "partial_no_match";
    note = `${joinNames(notFound)} 回答无匹配；${joinNames(errored)} 查询失败 / 超时（检索不完整，不构成查无此文的完整证据）`;
  }
  const trailing = [identifierNote, rejectionNote].filter((part): part is string => part !== undefined);
  if (trailing.length > 0) {
    note = `${note}；${trailing.join("；")}`;
  }
  return {
    outcome,
    notFoundProviders: notFound.length,
    erroredProviders: errored.length,
    ...(rejectedProviders !== undefined ? { rejectedProviders } : {}),
    note: `${note}。`,
  };
}
