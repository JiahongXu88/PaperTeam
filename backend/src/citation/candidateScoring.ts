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
 *
 * 题名的语言维度（v6）：实体身份与题名字段核验分开。DOI / arXiv id 命中的记录，题名与
 * 条目语种不同（含汉字 ↔ 不含汉字）时——权威源给出的原文题名（titleAliases）与条目
 * 题名一致则等价证据成立；没有原文题名则保留题名差异并标为「语言差异（待核验）」，
 * 既不算已核验，也不升级成严重字段错误（见 compareTitle）。不做翻译、不猜测等价性。
 */

import type { CanonicalPaperRecord, CitationFieldMismatch, TitleLanguageFinding } from "./integrity.js";
import { arxivIdFromDoi } from "../sources/identity.js";
import type { ScholarlyQuery } from "./scholarly.js";
import { compactTitle, titleSimilarity } from "./referenceText.js";
import { authorListTruncated, isCrossLanguage, titleScript } from "./titleLanguage.js";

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
  // 题名相似度取「著录题名」与「原文题名」里最高的一个（v6：原文题名是权威源自己给出的等价形态）
  const similarity = bestTitleSimilarity(query.title, candidate);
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
  // 题名形态 = 著录题名 + 原文题名（v6）；任一形态紧凑相等即同一题名
  if (!titleForms(a).some((left) => titleForms(b).some((right) => compactTitle(left) === compactTitle(right)))) {
    return false;
  }
  // v6：两条记录互为对方的原文题名（一条著录译名、一条著录原名）——作者往往分属不同
  // 文字系统，无法按姓氏比对；权威源自己对题名的互认已是同一作品的充分证据
  if (matchingTitleAlias(a.title, b.titleAliases) !== undefined || matchingTitleAlias(b.title, a.titleAliases) !== undefined) {
    return true;
  }
  if (a.authors?.[0] !== undefined && b.authors?.[0] !== undefined) {
    return surnamesShare(a.authors[0], b.authors[0]);
  }
  // 一方无作者信息：标题完全相同且年份不冲突（±1；预印本 ↔ 正式发表按版本对容忍）视为同一作品
  const tolerance = isPreprintRecord(a) !== isPreprintRecord(b) ? PREPRINT_PAIR_YEAR_TOLERANCE : YEAR_TOLERANCE;
  return a.year === undefined || b.year === undefined || Math.abs(a.year - b.year) <= tolerance;
}

/** 记录的题名形态（著录题名 + 原文题名；空串剔除） */
function titleForms(record: CanonicalPaperRecord): string[] {
  return [record.title ?? "", ...(record.titleAliases ?? [])].filter((title) => title.trim() !== "");
}

/** 记录给出的原文题名里与给定题名一致的那个（相似度 ≥ 强阈值）；没有 → undefined */
export function matchingTitleAlias(title: string | undefined, aliases: string[] | undefined): string | undefined {
  if (title === undefined || aliases === undefined) {
    return undefined;
  }
  return aliases.find(
    (alias) => typeof alias === "string" && alias.trim() !== "" && titleSimilarity(title, alias) >= TITLE_STRONG_THRESHOLD,
  );
}

function bestTitleSimilarity(title: string | undefined, candidate: CanonicalPaperRecord): number {
  if (title === undefined) {
    return 0;
  }
  let best = candidate.title !== undefined ? titleSimilarity(title, candidate.title) : 0;
  for (const alias of candidate.titleAliases ?? []) {
    if (typeof alias === "string" && alias.trim() !== "") {
      best = Math.max(best, titleSimilarity(title, alias));
    }
  }
  return best;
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
  /** 题名的语言维度（v6）：只在引用题名与记录题名语种不同、且实体身份已被标识确认时出现 */
  titleLanguage?: TitleLanguageFinding;
}

/**
 * 字段比对（DOI 路径 / 已接受候选）：标题按相似度（语种不同时按原文题名 / 语言差异处理，
 * 见 compareTitle）；年份只在没有任何合理年份关系
 * 成立时才记 mismatch——条目的出版年 / 在线发表年 / 显式可接受年份，对记录的
 * 出版年 / 在线发表年，任一对在容忍范围内即可；预印本 ↔ 正式发表版本对容忍更大
 * 的年份差并给出说明，而不是硬判。
 */
export function compareFieldsDetailed(query: ScholarlyQuery, canonical: CanonicalPaperRecord): FieldComparison {
  const mismatches: CitationFieldMismatch[] = [];
  const notes: string[] = [];
  const title = compareTitle(query, canonical);
  mismatches.push(...title.mismatches);
  notes.push(...title.notes);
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
  return {
    mismatches,
    notes,
    ...(title.titleLanguage !== undefined ? { titleLanguage: title.titleLanguage } : {}),
  };
}

/**
 * 题名比对（v6）。题名与著录题名对不上时：
 *   1. 权威源给出的原文题名与引用题名一致 → 等价证据成立，不记差异；两者语种不同时记
 *      bilingual_verified；
 *   2. 语种不同（含汉字 ↔ 不含汉字）、实体身份已由 DOI / arXiv id 确认、但权威源没有
 *      原文题名 → 没有等价证据：题名差异保留，标为「语言差异（待核验）」。此时作者无法
 *      按姓名比对，只比人数——条目作者未截断（没有「等 / et al.」）且人数不同 → 记 authors
 *      差异（同一 DOI 但作者实质冲突不被吞掉）；
 *   3. 其余情形（同语种写错、原文题名对不上、标识未被携带、dataset 记录不能满足论文引用）
 *      → 一律是实质的题名差异，行为不变。
 */
function compareTitle(
  query: ScholarlyQuery,
  canonical: CanonicalPaperRecord,
): { mismatches: CitationFieldMismatch[]; notes: string[]; titleLanguage?: TitleLanguageFinding } {
  if (query.title === undefined || canonical.title === undefined) {
    return { mismatches: [], notes: [] };
  }
  if (titleSimilarity(query.title, canonical.title) >= TITLE_STRONG_THRESHOLD) {
    return { mismatches: [], notes: [] };
  }
  const crossLanguage = isCrossLanguage(query.title, canonical.title);
  const consistent = typeConsistent(query, canonical);
  const aliases = (canonical.titleAliases ?? []).filter((alias) => alias.trim() !== "");
  const alias = consistent ? matchingTitleAlias(query.title, aliases) : undefined;
  if (alias !== undefined) {
    return crossLanguage
      ? {
          mismatches: [],
          notes: [`题名语种不同；权威源的原文题名与引用题名一致（${alias}）`],
          titleLanguage: {
            kind: "bilingual_verified",
            cited: titleScript(query.title),
            canonical: titleScript(canonical.title),
            aliases: [alias],
          },
        }
      : { mismatches: [], notes: [`引用题名与权威源的原文题名一致（${alias}）`] };
  }
  if (crossLanguage && consistent && identityRelation(query, canonical) === "carried" && aliases.length === 0) {
    const cited = query.title;
    const citedAuthors = (query.authors ?? []).filter((author) => author.trim() !== "");
    const canonicalAuthors = (canonical.authors ?? []).filter((author) => author.trim() !== "");
    return {
      mismatches: [
        {
          field: "title",
          expected: cited,
          actual: canonical.title,
          kind: "cross_language_unconfirmed",
          note: "题名语种不同，权威源未给出原文题名，无法确认两者等价（待人工核验，不构成引用错误）",
        },
        ...(citedAuthors.length > 0 &&
        canonicalAuthors.length > 0 &&
        citedAuthors.length !== canonicalAuthors.length &&
        !authorListTruncated(citedAuthors)
          ? [
              {
                field: "authors" as const,
                expected: citedAuthors.join("，"),
                actual: canonicalAuthors.join("，"),
                note: `作者人数 文中 ${citedAuthors.length} 人，权威源 ${canonicalAuthors.length} 人（语种不同无法按姓名比对，仅比人数）`,
              },
            ]
          : []),
      ],
      notes: [],
      titleLanguage: { kind: "cross_language_unconfirmed", cited: titleScript(cited), canonical: titleScript(canonical.title) },
    };
  }
  if (aliases.length > 0) {
    // 原文题名存在但对不上：实质差异
    return {
      mismatches: [{ field: "title", expected: query.title, actual: canonical.title }],
      notes: ["权威源给出的原文题名与引用题名不一致"],
    };
  }
  return { mismatches: [{ field: "title", expected: query.title, actual: canonical.title }], notes: [] };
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
