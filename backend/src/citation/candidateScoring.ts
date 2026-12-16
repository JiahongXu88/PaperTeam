/**
 * 候选文献确定性打分（无 LLM）。
 *
 * 信号强度（从强到弱）：
 *   DOI 精确相等                                   → 同一作品（字段差异只记 mismatch）
 *   标题 strong（紧凑形式相等 / 相似度 ≥ 0.92）      → 接受；年份/第一作者用于消歧与 mismatch
 *   标题 medium（≥ 0.80）+ 第一作者姓氏一致 + 年份 ±1 → 接受但记 title mismatch
 *   仅关键词相似                                   → 拒绝（不硬凑）
 *
 * 多版本（arXiv 预印本 vs 正式发表）同一作品：标题紧凑形式相等 + 第一作者一致，
 * 不判 ambiguous，按"年份精确 > 第一作者 > 正式 DOI > 有 DOI"选代表记录。
 *
 * 身份先于相似（v5）：查询带显式标识（DOI / arXiv id）时，候选是否携带同一标识是
 * 身份问题，标题相似度不能覆盖它（见 identityRelation）；学术库的 dataset 记录不能
 * satisfy 论文引用（见 typeConsistent）。
 */

import type { CanonicalPaperRecord, CitationFieldMismatch } from "./integrity.js";
import { arxivIdFromDoi } from "../sources/identity.js";
import type { ScholarlyQuery } from "./scholarly.js";
import { compactTitle, titleSimilarity } from "./referenceText.js";

export const TITLE_STRONG_THRESHOLD = 0.92;
export const TITLE_MEDIUM_THRESHOLD = 0.8;
/** 年份容忍：arXiv / 会议 / 期刊再索引常差 1 年 */
export const YEAR_TOLERANCE = 1;
/**
 * 预印本 ↔ 正式发表版本对的年份容忍：arXiv 首版到期刊刊期常隔数年。只在一侧是
 * 预印本、另一侧是正式发表时生效；同类版本（正式 vs 正式、预印本 vs 预印本）仍 ±1。
 */
export const PREPRINT_PAIR_YEAR_TOLERANCE = 5;

export type CandidateTier = "doi" | "strong" | "medium" | "reject";

export interface CandidateScore {
  candidate: CanonicalPaperRecord;
  tier: CandidateTier;
  titleSimilarity: number;
  doiExact: boolean;
  firstAuthorMatch: boolean | undefined;
  authorOverlap: boolean | undefined;
  yearDelta: number | undefined;
  /** 排序用综合分（越大越好；只在同 tier 内比较） */
  rank: number;
}

export function scoreCandidate(query: ScholarlyQuery, candidate: CanonicalPaperRecord): CandidateScore {
  const doiExact =
    query.doi !== undefined && candidate.doi !== undefined && query.doi.toLowerCase() === candidate.doi.toLowerCase();
  // M9.7.4：arXiv ID 精确命中与 DOI 同级（id:X 是 arXiv 官方 API 的实体查询，
  // 候选的 arxivId 由响应 id 提取）——修复「无 title 的 arXiv-only query 全部
  // reject」的潜伏缺陷（M9.7.1 arXiv enrich 未定论的根源之一）。
  // v5：显式标识被携带的任何形态（DOI 相等 / arXiv id 相等 / arXiv id ↔ arXiv DOI
  // 交叉成立）都是身份精确命中——DOI-only 的 arXiv DOI 查询由 arXiv 记录按 id 回答
  const identityCarried = identityRelation(query, candidate) === "carried";
  const similarity =
    query.title !== undefined && candidate.title !== undefined ? titleSimilarity(query.title, candidate.title) : 0;
  const firstAuthorMatch =
    query.authors !== undefined && query.authors.length > 0 && candidate.authors !== undefined && candidate.authors.length > 0
      ? surnamesShare(query.authors[0]!, candidate.authors[0]!)
      : undefined;
  const authorOverlap =
    query.authors !== undefined && query.authors.length > 0 ? authorsOverlap(query.authors, candidate.authors) : undefined;
  const yearDelta =
    query.year !== undefined && candidate.year !== undefined ? Math.abs(query.year - candidate.year) : undefined;

  let tier: CandidateTier = "reject";
  if (doiExact || identityCarried) {
    tier = "doi";
  } else if (query.title === undefined) {
    // 无标题只能靠 DOI / arXiv id 精确命中；搜索候选不可接受
    tier = "reject";
  } else if (similarity >= TITLE_STRONG_THRESHOLD) {
    tier = "strong";
  } else if (
    similarity >= TITLE_MEDIUM_THRESHOLD &&
    firstAuthorMatch === true &&
    yearDelta !== undefined &&
    yearDelta <= YEAR_TOLERANCE
  ) {
    tier = "medium";
  }

  const rank =
    similarity * 100 +
    (yearDelta === 0 ? 30 : yearDelta !== undefined && yearDelta <= YEAR_TOLERANCE ? 15 : 0) +
    (firstAuthorMatch === true ? 20 : authorOverlap === true ? 8 : 0) +
    (candidate.doi !== undefined ? (isPreprintDoi(candidate.doi) ? 3 : 6) : 0);

  return { candidate, tier, titleSimilarity: similarity, doiExact, firstAuthorMatch, authorOverlap, yearDelta, rank };
}

/** 两条候选是否为同一作品的不同版本（预印本 / 正式发表 / 多库收录） */
export function sameWork(a: CanonicalPaperRecord, b: CanonicalPaperRecord): boolean {
  if (a.doi !== undefined && b.doi !== undefined && a.doi.toLowerCase() === b.doi.toLowerCase()) {
    return true;
  }
  if (a.title === undefined || b.title === undefined || compactTitle(a.title) !== compactTitle(b.title)) {
    return false;
  }
  if (a.authors?.[0] !== undefined && b.authors?.[0] !== undefined) {
    return surnamesShare(a.authors[0], b.authors[0]);
  }
  // 一方无作者信息：标题完全相同且年份不冲突（±1；预印本 ↔ 正式发表按版本对容忍）视为同一作品
  const tolerance = isPreprintRecord(a) !== isPreprintRecord(b) ? PREPRINT_PAIR_YEAR_TOLERANCE : YEAR_TOLERANCE;
  return a.year === undefined || b.year === undefined || Math.abs(a.year - b.year) <= tolerance;
}

export function isPreprintDoi(doi: string): boolean {
  return /^10\.48550\//i.test(doi);
}

// ---- 身份 / 类型（v5）----

function normalizeArxivIdForCompare(arxivId: string): string {
  return arxivId.trim().toLowerCase().replace(/v\d+$/, "");
}

/** arXiv id 对应的 arXiv DOI（小写）；非法 id → undefined */
function arxivDoiOf(arxivId: string): string | undefined {
  const normalized = normalizeArxivIdForCompare(arxivId);
  return normalized === "" ? undefined : `10.48550/arxiv.${normalized}`;
}

/**
 * 记录是否为预印本一侧：provider=arXiv、recordType=preprint、或 DOI 是 arXiv DOI。
 * （OpenAlex 收录的 arXiv 版本没有 recordType，但 DOI 是 10.48550/arxiv.*）
 */
export function isPreprintRecord(record: CanonicalPaperRecord): boolean {
  return record.recordType === "preprint" || record.provider === "arxiv" || (record.doi !== undefined && isPreprintDoi(record.doi));
}

/** 条目是否引用的是预印本版本（写了 arXiv id，或 DOI 是 arXiv DOI） */
export function queryCitesPreprint(query: ScholarlyQuery): boolean {
  return query.arxivId !== undefined || (query.doi !== undefined && isPreprintDoi(query.doi));
}

/** 预印本 ↔ 正式发表的版本对（一侧预印本、另一侧正式发表） */
export function isPreprintPair(query: ScholarlyQuery, record: CanonicalPaperRecord): boolean {
  return isPreprintRecord(record) !== queryCitesPreprint(query);
}

/** 年份容忍：版本对放宽，其余 ±1 */
export function yearToleranceFor(query: ScholarlyQuery, record: CanonicalPaperRecord): number {
  return isPreprintPair(query, record) ? PREPRINT_PAIR_YEAR_TOLERANCE : YEAR_TOLERANCE;
}

/** 条目可接受的年份集合：出版年 + 在线发表年 + 显式可接受集（去重） */
export function acceptableYears(query: ScholarlyQuery): number[] {
  const years = [query.year, query.onlineYear, ...(query.acceptableYears ?? [])].filter(
    (year): year is number => typeof year === "number" && Number.isInteger(year),
  );
  return [...new Set(years)];
}

export type IdentityRelation = "none" | "carried" | "conflict" | "absent";

/**
 * 候选相对查询显式标识的身份关系：
 *   none      查询没有显式标识（纯标题检索），不涉及身份
 *   carried   候选携带同一标识（DOI 相等 / arXiv id 相等 / arXiv id ↔ arXiv DOI 交叉成立）
 *   conflict  候选带有同类标识但值不同（ DOI 不同 / arXiv id 不同）
 *   absent    候选没有该类标识
 * 标题相似度不能把 conflict / absent 变成 carried——那由调用方按「该标识是否已在
 * 权威源确认不存在」决定（见 pickFromSearch 的 identifierChecked）。
 */
export function identityRelation(query: ScholarlyQuery, candidate: CanonicalPaperRecord): IdentityRelation {
  if (query.doi === undefined && query.arxivId === undefined) {
    return "none";
  }
  const candidateDoi = candidate.doi?.trim().toLowerCase();
  const candidateArxiv = candidate.arxivId !== undefined ? normalizeArxivIdForCompare(candidate.arxivId) : undefined;
  const relations: IdentityRelation[] = [];
  if (query.doi !== undefined) {
    const queryDoi = query.doi.trim().toLowerCase();
    const queryArxiv = arxivIdFromDoi(queryDoi);
    if (candidateDoi === queryDoi || (queryArxiv !== undefined && candidateArxiv === queryArxiv)) {
      relations.push("carried");
    } else if (candidateDoi !== undefined || (queryArxiv !== undefined && candidateArxiv !== undefined)) {
      relations.push("conflict");
    } else {
      relations.push("absent");
    }
  }
  if (query.arxivId !== undefined) {
    const queryArxiv = normalizeArxivIdForCompare(query.arxivId);
    if (candidateArxiv === queryArxiv || (candidateDoi !== undefined && candidateDoi === arxivDoiOf(queryArxiv))) {
      relations.push("carried");
    } else if (candidateArxiv !== undefined) {
      relations.push("conflict");
    } else {
      relations.push("absent");
    }
  }
  // 任一显式标识被携带即身份成立；否则有冲突记冲突，再否则记缺失
  if (relations.includes("carried")) {
    return "carried";
  }
  return relations.includes("conflict") ? "conflict" : "absent";
}

/**
 * 记录类型是否可用于该条目：dataset 记录不能满足论文引用；数据集引用不设限
 * （数据集记录与描述它的论文都算存在）。
 */
export function typeConsistent(query: ScholarlyQuery, candidate: CanonicalPaperRecord): boolean {
  if (query.referenceKind === "dataset") {
    return true;
  }
  return candidate.recordType !== "dataset";
}

// ---- 字段比对 ----

export interface FieldComparison {
  mismatches: CitationFieldMismatch[];
  /** 不构成 mismatch 但值得说明的事实（版本对年份容忍 / online-first 年份 / 未核对的标识） */
  notes: string[];
}

/**
 * 字段比对（DOI 路径 / 已接受候选）：标题按相似度；年份只在没有任何合理年份关系
 * 成立时才记 mismatch——条目的出版年 / 在线发表年 / 显式可接受年份，对记录的
 * 出版年 / 在线发表年，任一对在容忍范围内即可；预印本 ↔ 正式发表版本对容忍更大
 * 的年份差并给出说明，而不是硬判。
 */
export function compareFieldsDetailed(query: ScholarlyQuery, canonical: CanonicalPaperRecord): FieldComparison {
  const mismatches: CitationFieldMismatch[] = [];
  const notes: string[] = [];
  if (
    query.title !== undefined &&
    canonical.title !== undefined &&
    titleSimilarity(query.title, canonical.title) < TITLE_STRONG_THRESHOLD
  ) {
    mismatches.push({ field: "title", expected: query.title, actual: canonical.title });
  }
  if (query.year !== undefined && canonical.year !== undefined) {
    const acceptable = acceptableYears(query);
    const recordYears = [canonical.year, canonical.onlineYear].filter(
      (year): year is number => typeof year === "number" && Number.isInteger(year),
    );
    const tolerance = yearToleranceFor(query, canonical);
    if (!recordYears.some((recordYear) => acceptable.some((year) => Math.abs(year - recordYear) <= tolerance))) {
      mismatches.push({ field: "year", expected: String(query.year), actual: String(canonical.year) });
    } else if (Math.abs(query.year - canonical.year) > YEAR_TOLERANCE) {
      // 超出常规 ±1 仍被接受：说明是哪种关系成立的（版本对 / online-first）
      if (isPreprintPair(query, canonical)) {
        const recordSide = isPreprintRecord(canonical) ? "预印本" : "正式发表";
        const querySide = queryCitesPreprint(query) ? "预印本" : "正式发表";
        notes.push(`年份差异按${querySide} ↔ ${recordSide}版本对容忍（条目 ${query.year}，记录 ${canonical.year}）`);
      } else {
        notes.push(`年份按 online-first / 刊期差异接受（条目 ${query.year}，在线发表 ${query.onlineYear ?? "—"}，记录 ${canonical.year}）`);
      }
    }
  }
  if (query.doi !== undefined && canonical.doi !== undefined && query.doi.toLowerCase() !== canonical.doi.toLowerCase()) {
    mismatches.push({ field: "doi", expected: query.doi, actual: canonical.doi });
  }
  // M9.7.4 arXiv DOI ↔ arXiv ID 身份交叉校验：10.48550/arxiv.X 唯一确定
  // arXiv ID；candidate 声称的 arXiv ID 与之不一致 = 身份错配（即使 DOI 回显相同）
  const queryArxivFromDoi = query.doi !== undefined ? arxivIdFromDoi(query.doi) : undefined;
  if (
    queryArxivFromDoi !== undefined &&
    canonical.arxivId !== undefined &&
    normalizeArxivIdForCompare(canonical.arxivId) !== queryArxivFromDoi
  ) {
    mismatches.push({ field: "arxivId", expected: queryArxivFromDoi, actual: canonical.arxivId });
  }
  // v5：条目写的 arXiv id 与候选的 arXiv id 都有且不同 → 身份错配（此前不比较）
  if (
    query.arxivId !== undefined &&
    canonical.arxivId !== undefined &&
    queryArxivFromDoi === undefined &&
    normalizeArxivIdForCompare(canonical.arxivId) !== normalizeArxivIdForCompare(query.arxivId)
  ) {
    mismatches.push({ field: "arxivId", expected: query.arxivId, actual: canonical.arxivId });
  }
  return { mismatches, notes };
}

/** 字段比对（只要 mismatches；既有调用方兼容） */
export function compareFields(query: ScholarlyQuery, canonical: CanonicalPaperRecord): CitationFieldMismatch[] {
  return compareFieldsDetailed(query, canonical).mismatches;
}

// ---- 作者比对 ----

/** 姓氏候选：PDF 提取常「姓在前」，学术库多「姓在后」——首/末 token 都可能是姓 */
export function surnameCandidates(name: string): Set<string> {
  const tokens = name
    .normalize("NFKC")
    .replace(/\./g, " ")
    .split(/[\s,]+/)
    .map((token) => token.toLowerCase().replace(/[^\p{L}'-]/gu, ""))
    .filter((token) => token.length > 1);
  if (tokens.length === 0) {
    return new Set();
  }
  return new Set([tokens[0]!, tokens[tokens.length - 1]!]);
}

export function surnamesShare(left: string, right: string): boolean {
  const a = surnameCandidates(left);
  for (const surname of surnameCandidates(right)) {
    if (a.has(surname)) {
      return true;
    }
  }
  return false;
}

export function authorsOverlap(queryAuthors: string[], candidateAuthors?: string[]): boolean {
  if (candidateAuthors === undefined || candidateAuthors.length === 0) {
    return false;
  }
  return queryAuthors.some((queryAuthor) => candidateAuthors.some((candidate) => surnamesShare(queryAuthor, candidate)));
}
