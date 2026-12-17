/**
 * ScholarlyResolver：文献真实性核验（确定性，无 LLM）。
 *
 * 原则：
 * - LLM 不负责决定「文献是否真实存在」——全部由外部学术库回答；
 * - NOT_FOUND ≠ 检索失败：网络/5xx/超时 → error（最终 UNRESOLVED），
 *   只有「检索成功但多源均无匹配」才是 NOT_FOUND；
 * - probable fabrication 需要强证据（≥2 个来源的权威 not_found + 有可查字段）；
 * - DOI exact match 优先级最高；
 * - 所有 canonical record 保留 provenance（provider/recordId/doi/retrievedAt）。
 * - 身份先于相似（v5）：显式标识（DOI / arXiv id）先行核查；标题检索到的候选若不携带
 *   同一标识，标题再相似也不能覆盖它；显式标识未经任何权威源确认时不判 NOT_FOUND；
 *   dataset 记录不能满足论文引用。
 *
 * Provider 顺序：crossref → openalex → semantic-scholar → arxiv
 * （借鉴 paper-search-mcp 的 provider 集，PaperTeam 自建轻量 connector，
 *  不引入其 Python MCP server——部署成本与 Windows 可靠性不划算）。
 */

import type {
  CanonicalPaperRecord,
  CanonicalRecordType,
  CitationFieldMismatch,
  ReferenceKind,
  ScholarlyProvider as ScholarlyProviderName,
  TitleLanguageFinding,
} from "./integrity.js";
import { compareFieldsDetailed, identityRelation, sameWork, scoreCandidate, typeConsistent } from "./candidateScoring.js";
import { TITLE_STRONG_THRESHOLD } from "./candidateScoring.js";
import { REFERENCE_NORMALIZATION_VERSION, titleQueryVariants, titleSimilarity } from "./referenceText.js";
import { arxivIdFromDoi, normalizeArxivId } from "../sources/identity.js";
import { fingerprintJson } from "../util/hash.js";
import { assessQueryQuality, describeExplicitIdentifier } from "./lookupCoverage.js";
import { ProviderCooldownRegistry, ScholarlyHttpClient, ScholarlyHttpError, type ScholarlyHttpClientOptions, type ScholarlyHttpTelemetry } from "./scholarlyHttp.js";

export { compareFields } from "./candidateScoring.js";
export { arxivIdFromDoi } from "../sources/identity.js";

// ---- 查询与结果 ----

export interface ScholarlyQuery {
  title?: string;
  /** 检索用标题备选形态（断词位置保留连字符等）；只在主标题之后尝试 */
  titleAlternatives?: string[];
  authors?: string[];
  year?: number;
  /** 条目的在线发表年份（刊期年份与在线年份的 online-first 差异合法） */
  onlineYear?: number;
  /** 条目可接受的年份集合（版本感知比对时与 year / onlineYear 一并考虑） */
  acceptableYears?: number[];
  doi?: string;
  arxivId?: string;
  /** 条目类型：dataset 引用允许匹配 dataset 记录；缺省按论文引用（dataset 记录被拒绝） */
  referenceKind?: ReferenceKind;
}

/** 瞬时失败的机器可读分类（M13.6）：限流 ≠ 超时 ≠ 不存在，供上层决定重试资格 */
export type LookupErrorKind = "rate_limited" | "timeout" | "aborted" | "network_error" | "server_error" | "http_error";

/**
 * 被身份 / 类型规则拒绝的搜索候选（v5）：标题本可接受、但不是条目所指的作品。
 * 进入 not_found 结果与 lookupCoverage.note——「有个标题几乎一样的 dataset」是用户
 * 需要知道的事实，不能折叠成一句「无匹配」。
 */
export interface RejectedCandidate {
  provider: ScholarlyProviderName;
  reasons: Array<"identity" | "type">;
  title?: string;
  doi?: string;
  arxivId?: string;
  recordType?: CanonicalRecordType;
  titleSimilarity: number;
}

export type LookupOutcome =
  | { kind: "match"; record: CanonicalPaperRecord; notes?: string[]; titleLanguage?: TitleLanguageFinding }
  | { kind: "mismatch"; record: CanonicalPaperRecord; mismatches: CitationFieldMismatch[]; notes?: string[]; titleLanguage?: TitleLanguageFinding }
  | { kind: "ambiguous"; candidates: CanonicalPaperRecord[] }
  | { kind: "not_found"; rejected?: RejectedCandidate[] }
  | { kind: "error"; note: string; errorKind?: LookupErrorKind; retryAfterMs?: number };

export interface ProviderContext {
  /** 共享 HTTP 执行器（M13.6：重试 / 退避 / 冷却 / 取消一体；provider 不自带重试层） */
  http: ScholarlyHttpClient;
  contactEmail?: string;
  /** 本次 resolve 的取消信号（等待与请求全程可取消） */
  signal?: AbortSignal;
  /**
   * 当前来源的 query plan 里显式标识的核查状态（resolver 维护，provider 只读）：
   * "not_found" = DOI / arXiv id 步骤已在该来源确认不存在（404 / 空结果）。只有此时，
   * 标题检索到的、未携带该标识的候选才允许按标题规则命中（DOI 抄错 → doi mismatch
   * 的既有防线）；标识尚未核查时，标题相似不能覆盖它。
   */
  identifierStatus?: "unchecked" | "not_found";
}

export interface ScholarlyProvider {
  readonly name: ScholarlyProviderName;
  /**
   * 该来源能否按 arXiv id 查询（v5）。内置 Crossref / OpenAlex 不能——arXiv id 步骤不发给它们
   * （发了只会得到「无可查字段」，不该记成查询失败而拉低检索覆盖）。缺省按名字推断：
   * crossref / openalex → 不能，其余 → 能；自定义 provider 可显式声明。
   */
  readonly supportsArxivId?: boolean;
  lookup(query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome>;
}

// ---- 共用 HTTP ----

/**
 * ScholarlyHttpError → LookupOutcome.error（保留机器可读分类与建议等待；
 * note 保留 `http-404` 字样——runPlan 的标识步骤 404 回退标题检索依赖它）。
 */
function httpFailure(providerLabel: string, error: ScholarlyHttpError): LookupOutcome {
  const detail =
    error.kind === "rate_limited"
      ? `429 限流${error.retryAfterMs !== undefined ? `（${Math.ceil(error.retryAfterMs / 1000)}s 后可重试）` : ""}`
      : error.status !== undefined
        ? `http-${error.status}`
        : error.message.replace(/^\[.*?\]\s*/, "");
  return {
    kind: "error",
    note: `${providerLabel} 查询失败：${detail}`,
    ...(error.kind === "rate_limited" || error.kind === "timeout" || error.kind === "network_error" || error.kind === "server_error"
      ? { errorKind: error.kind }
      : {}),
    ...(error.retryAfterMs !== undefined && error.retryAfterMs > 0 ? { retryAfterMs: error.retryAfterMs } : {}),
  };
}

/** provider 共用请求头（Crossref 礼仪：mailto 进 User-Agent / X-User-Agent） */
function scholarlyHeaders(ctx: ProviderContext, userAgent: string): Record<string, string> {
  return {
    "User-Agent": userAgent,
    Accept: "application/json",
    ...(ctx.contactEmail ? { "X-User-Agent": `mailto:${ctx.contactEmail}` } : {}),
  };
}

function toHttpError(error: unknown): ScholarlyHttpError {
  return error instanceof ScholarlyHttpError
    ? error
    : new ScholarlyHttpError("network_error", "", error instanceof Error ? error.message : String(error));
}

/** 搜索候选条数：标题比对严格，多取两条只提升召回不放宽判定 */
const SEARCH_ROWS = 5;

function record(base: Omit<CanonicalPaperRecord, "retrievedAt">, now: string): CanonicalPaperRecord {
  return { ...base, retrievedAt: now };
}

/** OpenAlex type → 记录类型（未知 / 兜底类型不臆断） */
const OPENALEX_RECORD_TYPES: Record<string, CanonicalRecordType | undefined> = {
  article: "article",
  "book-chapter": "article",
  book: "article",
  "book-part": "article",
  "book-section": "article",
  dissertation: "article",
  report: "article",
  "proceedings-article": "article",
  "reference-entry": "article",
  standard: "article",
  letter: "article",
  dataset: "dataset",
  preprint: "preprint",
  paratext: "other",
  "peer-review": "other",
  grant: "other",
  "journal-issue": "other",
  retraction: "other",
  erratum: "other",
  component: "other",
};

/** Crossref type（+ subtype）→ 记录类型 */
function crossrefRecordType(type: string | undefined, subtype: string | undefined): CanonicalRecordType | undefined {
  switch (type) {
    case "dataset":
      return "dataset";
    case "posted-content":
      return subtype === undefined || subtype === "preprint" ? "preprint" : "other";
    case "journal-article":
    case "proceedings-article":
    case "book-chapter":
    case "book":
    case "monograph":
    case "book-part":
    case "reference-entry":
    case "report":
    case "standard":
      return "article";
    case "peer-review":
    case "grant":
    case "journal-issue":
    case "component":
    case "retraction":
      return "other";
    default:
      return undefined;
  }
}

/** 从可能含 arXiv 链接的 URL 提取 arXiv id（OpenAlex landing_page_url 等） */
function arxivIdFromUrl(url: unknown): string | undefined {
  if (typeof url !== "string") {
    return undefined;
  }
  const match = /arxiv\.org\/(?:abs|pdf)\/([a-z][a-z.-]*\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i.exec(url);
  return match === null ? undefined : normalizeArxivId(match[1]!);
}

/** arXiv id：条目显式给出、DOI 是 arXiv DOI、或链接指向 arxiv.org */
function arxivIdOf(doi: string | undefined, ...urls: unknown[]): string | undefined {
  if (doi !== undefined && arxivIdFromDoi(doi) !== undefined) {
    return arxivIdFromDoi(doi);
  }
  for (const url of urls) {
    const fromUrl = arxivIdFromUrl(url);
    if (fromUrl !== undefined) {
      return fromUrl;
    }
  }
  return undefined;
}

// ---- Crossref ----

export class CrossrefProvider implements ScholarlyProvider {
  readonly name = "crossref" as const;
  /** Crossref 不支持按 arXiv id 查询：arXiv id 步骤不发给它 */
  readonly supportsArxivId = false as const;

  async lookup(query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome> {
    if (query.doi === undefined && query.title === undefined) {
      return { kind: "error", note: "缺少 DOI 与标题，无法查询" };
    }
    const url =
      query.doi !== undefined
        ? `https://api.crossref.org/works/${encodeURIComponent(query.doi)}`
        : `https://api.crossref.org/works?rows=${SEARCH_ROWS}&query.bibliographic=${encodeURIComponent(query.title ?? "")}`;
    let body: unknown;
    try {
      body = await ctx.http.fetchJson(this.name, url, {
        signal: ctx.signal,
        headers: scholarlyHeaders(ctx, "PaperTeam/0.1 (scholarly verification; mailto:support@paperteam.local)"),
      });
    } catch (error) {
      return httpFailure("crossref", toHttpError(error));
    }
    const items = extractCrossrefItems(body, query.doi !== undefined);
    const now = new Date().toISOString();
    const candidates = items.map((item) => crossrefToRecord(item, now)).filter(hasTitle);
    return pickFromSearch(query, candidates, { identifierChecked: ctx.identifierStatus === "not_found" });
  }
}

function extractCrossrefItems(body: unknown, byDoi: boolean): Array<Record<string, unknown>> {
  if (typeof body !== "object" || body === null) {
    return [];
  }
  const message = (body as Record<string, unknown>)["message"];
  if (byDoi) {
    return typeof message === "object" && message !== null ? [message as Record<string, unknown>] : [];
  }
  const items = (message as Record<string, unknown> | undefined)?.["items"];
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>).slice(0, SEARCH_ROWS) : [];
}

/** Crossref 日期字段（issued / published-online / published-print）→ 年份 */
function crossrefYear(item: Record<string, unknown>, field: string): number | undefined {
  const parts = item[field];
  if (typeof parts !== "object" || parts === null) {
    return undefined;
  }
  const dateParts = (parts as Record<string, unknown>)["date-parts"];
  if (!Array.isArray(dateParts) || !Array.isArray(dateParts[0])) {
    return undefined;
  }
  const year = Number(dateParts[0][0] ?? NaN);
  return Number.isInteger(year) ? year : undefined;
}

function crossrefToRecord(item: Record<string, unknown>, now: string): CanonicalPaperRecord {
  // Crossref 把 "Main: Subtitle" 拆成 title + subtitle 两个字段；拼回完整标题再比对
  const mainTitle = firstString(item["title"]);
  const subtitle = firstString(item["subtitle"]);
  const title =
    mainTitle !== undefined && subtitle !== undefined && subtitle !== "" && !mainTitle.toLowerCase().includes(subtitle.toLowerCase())
      ? `${mainTitle}: ${subtitle}`
      : mainTitle;
  const authors = Array.isArray(item["author"])
    ? (item["author"] as Array<Record<string, unknown>>).map(
        (author) =>
          [author["given"], author["family"]].filter((part) => typeof part === "string").join(" ").trim(),
      )
    : undefined;
  const year = crossrefYear(item, "issued") ?? crossrefYear(item, "published-print") ?? crossrefYear(item, "published-online");
  const onlineYear = crossrefYear(item, "published-online");
  const doi = typeof item["DOI"] === "string" ? (item["DOI"] as string).toLowerCase() : undefined;
  const recordType = crossrefRecordType(
    typeof item["type"] === "string" ? (item["type"] as string) : undefined,
    typeof item["subtype"] === "string" ? (item["subtype"] as string) : undefined,
  );
  const arxivId = arxivIdOf(doi);
  // v6：原文题名（original-title / original-language-title）——著录题名是译名时，
  // 条目所写的原文题名靠它对照（与著录题名相同的不重复记）
  const titleAliases = crossrefTitleAliases(item, title);
  return record(
    {
      provider: "crossref",
      recordId: typeof item["DOI"] === "string" ? (item["DOI"] as string).toLowerCase() : "",
      ...(title !== undefined && title !== "" ? { title } : {}),
      ...(titleAliases !== undefined ? { titleAliases } : {}),
      ...(authors !== undefined && authors.length > 0 ? { authors } : {}),
      ...(year !== undefined ? { year } : {}),
      ...(onlineYear !== undefined && onlineYear !== year ? { onlineYear } : {}),
      ...(recordType !== undefined ? { recordType } : {}),
      ...(doi !== undefined ? { doi } : {}),
      ...(arxivId !== undefined ? { arxivId } : {}),
      // Crossref 的 container-title 是字符串数组（旧代码按 string 读 → venue 恒缺）
      ...(firstString(item["container-title"]) !== undefined && firstString(item["container-title"]) !== ""
        ? { venue: firstString(item["container-title"])! }
        : {}),
      ...(typeof item["URL"] === "string" ? { url: item["URL"] as string } : {}),
      ...(typeof item["abstract"] === "string" ? { abstract: stripXml(item["abstract"] as string) } : {}),
    },
    now,
  );
}

/**
 * Crossref 的原文题名：original-title（字符串数组）与 original-language-title（字符串）。
 * 去空、去重；与著录题名一致的不算原文题名（有的提交把同一题名两个都填）。
 */
function crossrefTitleAliases(item: Record<string, unknown>, title: string | undefined): string[] | undefined {
  const raw: unknown[] = [
    ...(Array.isArray(item["original-title"]) ? item["original-title"] : []),
    item["original-language-title"],
  ];
  const aliases: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") {
      continue;
    }
    const alias = value.trim();
    if (alias === "" || aliases.includes(alias) || titleSimilarity(alias, title ?? "") >= TITLE_STRONG_THRESHOLD) {
      continue;
    }
    aliases.push(alias);
  }
  return aliases.length > 0 ? aliases : undefined;
}

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? (value[0] as string) : undefined;
  }
  return typeof value === "string" ? value : undefined;
}

function stripXml(text: string): string {
  return text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function hasTitle(candidate: CanonicalPaperRecord): boolean {
  return candidate.title !== undefined && candidate.title.trim() !== "";
}

// ---- OpenAlex ----

export class OpenAlexProvider implements ScholarlyProvider {
  readonly name = "openalex" as const;
  /** OpenAlex 不支持按 arXiv id 查询：arXiv id 步骤不发给它 */
  readonly supportsArxivId = false as const;

  async lookup(query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome> {
    if (query.doi === undefined && query.title === undefined) {
      return { kind: "error", note: "缺少 DOI 与标题，无法查询" };
    }
    const url =
      query.doi !== undefined
        ? `https://api.openalex.org/works/https://doi.org/${query.doi}`
        : `https://api.openalex.org/works?search=${encodeURIComponent(query.title ?? "")}&per-page=${SEARCH_ROWS}`;
    let body: unknown;
    try {
      body = await ctx.http.fetchJson(this.name, url, {
        signal: ctx.signal,
        headers: scholarlyHeaders(ctx, "PaperTeam/0.1 (scholarly verification)"),
      });
    } catch (error) {
      return httpFailure("openalex", toHttpError(error));
    }
    const now = new Date().toISOString();
    const record = body as Record<string, unknown>;
    const items: Array<Record<string, unknown>> = Array.isArray(record["results"])
      ? (record["results"] as Array<Record<string, unknown>>).slice(0, SEARCH_ROWS)
      : typeof record["id"] === "string"
        ? [record]
        : [];
    const candidates = items
      .map((item) => openalexToRecord(item, now))
      .filter(hasTitle);
    return pickFromSearch(query, candidates, { identifierChecked: ctx.identifierStatus === "not_found" });
  }
}

function openalexToRecord(item: Record<string, unknown>, now: string): CanonicalPaperRecord {
  const doiRaw = typeof item["doi"] === "string" ? (item["doi"] as string) : undefined;
  const doi = doiRaw?.replace(/^https?:\/\/doi\.org\//i, "").toLowerCase();
  const authors = Array.isArray(item["authorships"])
    ? (item["authorships"] as Array<Record<string, unknown>>).map(
        (authorship) => {
          const author = authorship["author"] as Record<string, unknown> | undefined;
          return typeof author?.["display_name"] === "string" ? (author["display_name"] as string) : "";
        },
      )
    : undefined;
  // M13.6 字段修复：OpenAlex works 的标题字段是 display_name（旧字段 title
  // 已弃用且普遍为 null——真实 Run 26/31 未能核验的主因之一）；venue 走
  // primary_location.source（host_venue 已弃用，保留兜底）。
  const titleRaw =
    (typeof item["display_name"] === "string" && item["display_name"] !== "" ? item["display_name"] as string : undefined) ??
    (typeof item["title"] === "string" && item["title"] !== "" ? item["title"] as string : undefined);
  const primaryLocation = item["primary_location"];
  const location = typeof primaryLocation === "object" && primaryLocation !== null ? (primaryLocation as Record<string, unknown>) : undefined;
  const venue = location?.["source"];
  const venueName =
    typeof venue === "object" && venue !== null && typeof (venue as Record<string, unknown>)["display_name"] === "string"
      ? ((venue as Record<string, unknown>)["display_name"] as string)
      : typeof item["host_venue"] === "object" && item["host_venue"] !== null
        ? String((item["host_venue"] as Record<string, unknown>)["display_name"] ?? "")
        : "";
  const recordType =
    typeof item["type"] === "string" ? OPENALEX_RECORD_TYPES[item["type"]] : undefined;
  // arXiv 身份：DOI 是 arXiv DOI，或落地页指向 arxiv.org（标题检索到的 arXiv 版本也要能携带显式标识）
  const landingUrls = Array.isArray(item["locations"])
    ? (item["locations"] as Array<Record<string, unknown>>).map((location) => location["landing_page_url"])
    : [];
  const arxivId = arxivIdOf(doi, location?.["landing_page_url"], ...landingUrls);
  return record(
    {
      provider: "openalex",
      recordId: typeof item["id"] === "string" ? (item["id"] as string).replace("https://openalex.org/", "") : "",
      ...(titleRaw !== undefined ? { title: titleRaw } : {}),
      ...(authors !== undefined && authors.filter((a) => a !== "").length > 0
        ? { authors: authors.filter((a) => a !== "") }
        : {}),
      ...(typeof item["publication_year"] === "number" ? { year: item["publication_year"] as number } : {}),
      ...(recordType !== undefined ? { recordType } : {}),
      ...(venueName !== "" ? { venue: venueName } : {}),
      ...(doi !== undefined && doi !== "" ? { doi } : {}),
      ...(arxivId !== undefined ? { arxivId } : {}),
      ...(doiRaw !== undefined ? { url: `https://doi.org/${doi}` } : {}),
      ...(item["abstract_inverted_index"] != null &&
      typeof item["abstract_inverted_index"] === "object"
        ? { abstract: rebuildAbstract(item["abstract_inverted_index"] as Record<string, number[]>) }
        : {}),
    },
    now,
  );
}

/** OpenAlex inverted index → 顺序摘要（null 安全：无摘要的记录该字段为 null；
 * M6.3 AcademicSearchProvider 复用同一重建逻辑，不另写一份） */
export function rebuildAbstract(index: Record<string, number[]>): string {
  if (typeof index !== "object" || index === null) {
    return "";
  }
  const slots: Array<{ word: string; position: number }> = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions ?? []) {
      slots.push({ word, position });
    }
  }
  return slots
    .sort((a, b) => a.position - b.position)
    .map((slot) => slot.word)
    .join(" ")
    .slice(0, 3000);
}

// ---- Semantic Scholar ----

export class SemanticScholarProvider implements ScholarlyProvider {
  readonly name = "semantic-scholar" as const;

  async lookup(query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome> {
    if (query.doi === undefined && query.title === undefined && query.arxivId === undefined) {
      return { kind: "error", note: "缺少 DOI、arXiv id 与标题，无法查询" };
    }
    const fields = "title,authors,year,venue,externalIds,abstract,publicationTypes";
    // 实体查询：DOI → paper/DOI:…；arXiv id → paper/ARXIV:…（S2 以 arXiv id 为一等公民索引）
    const entityId =
      query.doi !== undefined
        ? `DOI:${encodeURIComponent(query.doi)}`
        : query.arxivId !== undefined
          ? `ARXIV:${encodeURIComponent(query.arxivId)}`
          : undefined;
    const url =
      entityId !== undefined
        ? `https://api.semanticscholar.org/graph/v1/paper/${entityId}?fields=${fields}`
        : `https://api.semanticscholar.org/graph/v1/paper/search?limit=${SEARCH_ROWS}&fields=${fields}&query=${encodeURIComponent(query.title ?? "")}`;
    let body: unknown;
    try {
      body = await ctx.http.fetchJson(this.name, url, {
        signal: ctx.signal,
        headers: scholarlyHeaders(ctx, "PaperTeam/0.1 (scholarly verification)"),
      });
    } catch (error) {
      return httpFailure("semantic-scholar", toHttpError(error));
    }
    const recordBody = body as Record<string, unknown>;
    const items: Array<Record<string, unknown>> = Array.isArray(recordBody["data"])
      ? (recordBody["data"] as Array<Record<string, unknown>>).slice(0, SEARCH_ROWS)
      : recordBody["paperId"] !== undefined
        ? [recordBody]
        : [];
    const now = new Date().toISOString();
    const candidates = items
      .map((item) => s2ToRecord(item, now))
      .filter(hasTitle);
    return pickFromSearch(query, candidates, { identifierChecked: ctx.identifierStatus === "not_found" });
  }
}

/** S2 publicationTypes → 记录类型（没有可识别类型时不臆断） */
function s2RecordType(publicationTypes: unknown): CanonicalRecordType | undefined {
  if (!Array.isArray(publicationTypes)) {
    return undefined;
  }
  const types = publicationTypes.filter((value): value is string => typeof value === "string");
  if (types.includes("Dataset")) {
    return "dataset";
  }
  if (types.includes("Preprint")) {
    return "preprint";
  }
  if (types.some((type) => ["JournalArticle", "Conference", "Review", "Book", "BookSection", "Letter", "Editorial"].includes(type))) {
    return "article";
  }
  return undefined;
}

function s2ToRecord(item: Record<string, unknown>, now: string): CanonicalPaperRecord {
  const external = (item["externalIds"] ?? {}) as Record<string, unknown>;
  const doi = typeof external["DOI"] === "string" ? (external["DOI"] as string).toLowerCase() : undefined;
  const externalArxiv = typeof external["ArXiv"] === "string" ? normalizeArxivId(external["ArXiv"]) : undefined;
  const arxivId = externalArxiv ?? arxivIdOf(doi);
  const recordType = s2RecordType(item["publicationTypes"]);
  return record(
    {
      provider: "semantic-scholar",
      recordId: typeof item["paperId"] === "string" ? (item["paperId"] as string) : "",
      ...(typeof item["title"] === "string" ? { title: item["title"] as string } : {}),
      ...(Array.isArray(item["authors"])
        ? {
            authors: (item["authors"] as Array<Record<string, unknown>>)
              .map((author) => String(author["name"] ?? ""))
              .filter((name) => name !== ""),
          }
        : {}),
      ...(typeof item["year"] === "number" ? { year: item["year"] as number } : {}),
      ...(recordType !== undefined ? { recordType } : {}),
      ...(typeof item["venue"] === "string" && item["venue"] !== "" ? { venue: item["venue"] as string } : {}),
      ...(doi !== undefined ? { doi } : {}),
      ...(arxivId !== undefined ? { arxivId } : {}),
      ...(typeof item["abstract"] === "string" ? { abstract: item["abstract"] as string } : {}),
    },
    now,
  );
}

// ---- arXiv ----

export class ArxivLookupProvider implements ScholarlyProvider {
  readonly name = "arxiv" as const;

  async lookup(query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome> {
    // 条目给了 arXiv id，或 DOI 是 arXiv DOI（10.48550/arxiv.*）时按 id 查；否则按标题
    const arxivId = query.arxivId ?? (query.doi !== undefined ? arxivIdFromDoi(query.doi) : undefined);
    if (arxivId === undefined && query.title === undefined) {
      return { kind: "error", note: "缺少 arXiv id 与标题，无法查询" };
    }
    const term = arxivId !== undefined ? `id:${arxivId}` : `ti:"${query.title}"`;
    const url = `https://export.arxiv.org/api/query?max_results=${SEARCH_ROWS}&search_query=${encodeURIComponent(term)}`;
    let xml: string;
    try {
      xml = await ctx.http.fetchText(this.name, url, {
        signal: ctx.signal,
        headers: { "User-Agent": "PaperTeam/0.1 (scholarly verification)" },
      });
    } catch (error) {
      return httpFailure("arxiv", toHttpError(error));
    }
    const now = new Date().toISOString();
    const candidates: CanonicalPaperRecord[] = [];
    for (const block of [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1] ?? "")) {
      const title = decodeXml(/<title>([\s\S]*?)<\/title>/.exec(block)?.[1] ?? "");
      const idMatch = /<id>https?:\/\/arxiv\.org\/abs\/([^<\s]+)<\/id>/.exec(block);
      const summary = decodeXml(/<summary>([\s\S]*?)<\/summary>/.exec(block)?.[1] ?? "");
      if (title === "") {
        continue;
      }
      // 年份来自 feed 本身（<published>，回退 <updated>），不回显查询年份
      const year = feedYear(/<published>([\s\S]*?)<\/published>/.exec(block)?.[1]) ?? feedYear(/<updated>([\s\S]*?)<\/updated>/.exec(block)?.[1]);
      const authors = [...block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g)]
        .map((match) => decodeXml(match[1] ?? ""))
        .filter((name) => name !== "");
      const doiRaw = decodeXml(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/.exec(block)?.[1] ?? "");
      const doi = doiRaw === "" ? undefined : doiRaw.toLowerCase();
      const journalRef = decodeXml(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/.exec(block)?.[1] ?? "");
      const recordId = idMatch?.[1] ?? "";
      const recordArxivId = recordId !== "" ? normalizeArxivId(recordId) : undefined;
      candidates.push(
        record(
          {
            provider: "arxiv",
            recordId,
            title,
            ...(recordArxivId !== undefined ? { arxivId: recordArxivId } : {}),
            ...(authors.length > 0 ? { authors } : {}),
            ...(year !== undefined ? { year } : {}),
            ...(doi !== undefined ? { doi } : {}),
            ...(journalRef !== "" ? { venue: journalRef } : {}),
            ...(summary !== "" ? { abstract: summary.slice(0, 3000) } : {}),
            recordType: "preprint",
          },
          now,
        ),
      );
    }
    return pickFromSearch(query, candidates, { identifierChecked: ctx.identifierStatus === "not_found" });
  }
}

/** Atom 日期（2026-10-29T… / 2019-04-03T09:32:12Z）→ 年份 */
function feedYear(value: string | undefined): number | undefined {
  const match = value === undefined ? null : /^\s*(\d{4})/.exec(value);
  if (match === null) {
    return undefined;
  }
  const year = Number.parseInt(match[1] ?? "", 10);
  return Number.isInteger(year) ? year : undefined;
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- 候选裁决（搜索路径共享）----

export interface PickFromSearchOptions {
  /**
   * 查询的显式标识已在当前来源确认不存在（DOI 404 / arXiv id 空结果）：此后标题检索
   * 到的、未携带该标识的候选可以按标题规则命中（DOI 抄错 → 退回标题并记 doi mismatch）。
   */
  identifierChecked?: boolean;
}

/**
 * 搜索候选裁决（确定性打分，见 candidateScoring.ts）：
 * 1. DOI 精确命中优先；
 * 2. 标题 strong / medium tier 之外的候选一律拒绝（不硬凑相近结果）；
 * 3. 身份与类型闸门（v5）：标题本可接受的候选，若不携带查询的显式标识（且该标识尚未
 *    在本来源确认不存在）、或是 dataset 记录而条目是论文引用 → 拒绝并记录；
 * 4. 接受的候选按 年份精确 > 第一作者 > 正式 DOI 排序；
 * 5. 剩余多条若互为同一作品的多版本（预印本 / 正式发表 / 多库收录）→ 取代表记录；
 * 6. 真正不同的作品并存 → ambiguous，不猜。
 */
export function pickFromSearch(query: ScholarlyQuery, candidates: CanonicalPaperRecord[], options: PickFromSearchOptions = {}): LookupOutcome {
  if (candidates.length === 0) {
    return { kind: "not_found" };
  }
  const rejected: RejectedCandidate[] = [];
  const acceptedNotes = new Map<CanonicalPaperRecord, string>();
  const eligible: ReturnType<typeof scoreCandidate>[] = [];
  for (const candidate of candidates) {
    const score = scoreCandidate(query, candidate);
    if (score.tier === "reject") {
      continue; // 标题 / 标识规则本就不接受——不算「被拒的候选」
    }
    const reasons: RejectedCandidate["reasons"] = [];
    // DOI 实体查询（条目写的就是这个 DOI）：标识本身已解析，类型闸门不拦（如实报告字段差异）
    if (!score.doiExact && !typeConsistent(query, candidate)) {
      reasons.push("type");
    }
    const relation = identityRelation(query, candidate);
    if ((relation === "conflict" || relation === "absent") && !options.identifierChecked) {
      reasons.push("identity");
    } else if (relation === "conflict" || relation === "absent") {
      acceptedNotes.set(
        candidate,
        relation === "conflict"
          ? `${explicitIdentifierLabel(query)} 在本来源未能解析，按标题命中；候选携带的标识与条目不一致（已记差异）`
          : `${explicitIdentifierLabel(query)} 在本来源未能解析，按标题命中；候选未携带该标识，无法核对`,
      );
    }
    if (reasons.length > 0) {
      rejected.push({
        provider: candidate.provider as ScholarlyProviderName,
        reasons,
        ...(candidate.title !== undefined ? { title: candidate.title } : {}),
        ...(candidate.doi !== undefined ? { doi: candidate.doi } : {}),
        ...(candidate.arxivId !== undefined ? { arxivId: candidate.arxivId } : {}),
        ...(candidate.recordType !== undefined ? { recordType: candidate.recordType } : {}),
        titleSimilarity: score.titleSimilarity,
      });
      continue;
    }
    eligible.push(score);
  }
  const notFoundWithRejections = (): LookupOutcome => (rejected.length > 0 ? { kind: "not_found", rejected } : { kind: "not_found" });
  if (eligible.length === 0) {
    // 搜索结果都与草稿标题不符 / 身份或类型不符 → 该来源没有此文
    return notFoundWithRejections();
  }
  const byDoi = eligible.find((entry) => entry.tier === "doi");
  if (byDoi !== undefined) {
    return verdictFor(query, byDoi.candidate, notesFor(acceptedNotes, byDoi.candidate));
  }
  const accepted = eligible
    .filter((entry) => entry.tier === "strong" || entry.tier === "medium")
    .sort((a, b) => b.rank - a.rank);
  if (accepted.length === 0) {
    return notFoundWithRejections();
  }
  const best = accepted[0]!;
  const rivals = accepted.slice(1).filter((entry) => !sameWork(best.candidate, entry.candidate));
  if (rivals.length > 0) {
    return { kind: "ambiguous", candidates: [best, ...rivals].slice(0, 3).map((entry) => entry.candidate) };
  }
  return verdictFor(query, best.candidate, notesFor(acceptedNotes, best.candidate));
}

function explicitIdentifierLabel(query: ScholarlyQuery): string {
  return describeExplicitIdentifier(query) ?? "显式标识";
}

function notesFor(notes: Map<CanonicalPaperRecord, string>, candidate: CanonicalPaperRecord): string[] {
  const note = notes.get(candidate);
  return note === undefined ? [] : [note];
}

function verdictFor(query: ScholarlyQuery, chosen: CanonicalPaperRecord, extraNotes: string[] = []): LookupOutcome {
  const { mismatches, notes, titleLanguage } = compareFieldsDetailed(query, chosen);
  const allNotes = [...notes, ...extraNotes];
  const language = titleLanguage !== undefined ? { titleLanguage } : {};
  return mismatches.length > 0
    ? { kind: "mismatch", record: chosen, mismatches, ...(allNotes.length > 0 ? { notes: allNotes } : {}), ...language }
    : { kind: "match", record: chosen, ...(allNotes.length > 0 ? { notes: allNotes } : {}), ...language };
}

// ---- Query plan ----

export interface QueryStep {
  kind: "doi" | "title" | "arxiv";
  /** 诊断标签（进入 attempt note） */
  label: string;
  query: ScholarlyQuery;
}

/** 单条文献的 query plan 上限（每 provider）：DOI + arXiv id + 最多 3 个标题 variant + 最多 2 个备选标题 */
const MAX_TITLE_VARIANTS = 3;
const MAX_TITLE_ALTERNATIVES = 2;

/**
 * 有界 query plan（显式标识先行）：
 *   1. DOI（有则先精确查；404/error 或未命中再退回标题——DOI 抄错不该让真实文献 NOT_FOUND）；
 *   2. arXiv id（有则查；此前它排在「有标题就不查」的分支里——显式标识被标题检索的
 *      近似结果覆盖是真实 run 的误判来源）；
 *   3. 标题 variants（referenceText.titleQueryVariants：断词拼合 > 保留连字符 > 原文），
 *      再接条目给出的备选标题；每一步都带原始 authors/year/onlineYear/arxivId 供候选打分。
 */
export function buildQueryPlan(query: ScholarlyQuery): QueryStep[] {
  const steps: QueryStep[] = [];
  const shared = {
    ...(query.authors !== undefined ? { authors: query.authors } : {}),
    ...(query.year !== undefined ? { year: query.year } : {}),
    ...(query.onlineYear !== undefined ? { onlineYear: query.onlineYear } : {}),
    ...(query.acceptableYears !== undefined ? { acceptableYears: query.acceptableYears } : {}),
    ...(query.arxivId !== undefined ? { arxivId: query.arxivId } : {}),
    ...(query.referenceKind !== undefined ? { referenceKind: query.referenceKind } : {}),
  };
  if (query.doi !== undefined) {
    steps.push({
      kind: "doi",
      label: `doi:${query.doi}`,
      query: { doi: query.doi, ...shared, ...(query.title !== undefined ? { title: query.title } : {}) },
    });
  }
  if (query.arxivId !== undefined) {
    steps.push({ kind: "arxiv", label: `arxiv:${query.arxivId}`, query: { arxivId: query.arxivId, ...shared } });
  }
  if (query.title !== undefined) {
    const variants = titleQueryVariants(query.title).slice(0, MAX_TITLE_VARIANTS);
    for (const [index, variant] of variants.entries()) {
      steps.push({
        kind: "title",
        label: variants.length > 1 ? `title#${index + 1}:${variant}` : `title:${variant}`,
        query: { title: variant, ...shared },
      });
    }
    const seen = new Set([query.title, ...variants]);
    for (const [index, alternative] of (query.titleAlternatives ?? []).slice(0, MAX_TITLE_ALTERNATIVES).entries()) {
      if (alternative.trim() === "" || seen.has(alternative)) {
        continue;
      }
      seen.add(alternative);
      steps.push({
        kind: "title",
        label: `title-alt#${index + 1}:${alternative}`,
        query: { title: alternative, ...shared },
      });
    }
  }
  return steps;
}

/**
 * 某来源能否执行某个步骤（不能执行的步骤不发给它——crossref / OpenAlex 无法按 arXiv id
 * 查询，arXiv 只在 DOI 是 arXiv DOI 时才能按 DOI 查）。arXiv id 步骤按 provider 声明的
 * supportsArxivId 判断，未声明按名字推断（crossref / openalex 不能，其余能）。
 */
export function stepAppliesTo(
  provider: ScholarlyProviderName | Pick<ScholarlyProvider, "name" | "supportsArxivId">,
  step: QueryStep,
): boolean {
  const name = typeof provider === "string" ? provider : provider.name;
  switch (step.kind) {
    case "title":
      return true;
    case "arxiv":
      if (typeof provider !== "string" && provider.supportsArxivId !== undefined) {
        return provider.supportsArxivId;
      }
      return name !== "crossref" && name !== "openalex";
    case "doi":
      return name !== "arxiv" || arxivIdFromDoi(step.query.doi ?? "") !== undefined;
  }
}

/**
 * 核验算法版本：归一化 / 打分 / query plan / 核验分派（software 路径、PROVIDER_ERROR
 * 语义）任一变化就递增，纳入 metadata 记录与 cache fingerprint——旧 NOT_FOUND 结果
 * 自动失效，无需用户删 workspace。
 *   v3：+ software kind 核验（SoftwareReferenceResolver）+ PROVIDER_ERROR 结论分离
 *   v4（M9.7.4）：+ DOI-only query 的 arXiv 权威源交叉验证（arXiv DOI 错配
 *       match → mismatch/unresolved）+ compareFields 的 arXiv DOI↔ID 交叉校验
 *   v5：身份先行——query plan 的 arXiv id 步骤先于标题；候选身份 / 类型闸门；记录类型；
 *       版本感知年份比较（onlineYear / 预印本↔正式发表）；检索覆盖 lookupCoverage；
 *       查询不充分 / 显式标识未确认不判 NOT_FOUND
 *   v6：题名的语言维度——Crossref 原文题名进记录别名（候选打分认原文题名）；DOI / arXiv id
 *       命中且题名语种不同时按原文题名核验，没有原文题名标「题名语言差异（待核验）」
 */
export const METADATA_VERIFICATION_VERSION = `v6.n${REFERENCE_NORMALIZATION_VERSION}`;

// ---- Resolver（编排 + 缓存 + 语义裁决）----

export interface ScholarlyResolverOptions extends ScholarlyHttpClientOptions {
  providers?: ScholarlyProvider[];
  /** CrossRef 礼仪邮箱（User-Agent / X-User-Agent） */
  contactEmail?: string;
  /** 相邻 provider 调用之间的礼貌间隔（默认 0；live 用 100ms） */
  politenessDelayMs?: number;
  log?: (message: string) => void;
}

/** 一次核验的检索覆盖事实（供 CitationIntegrityService 组装 lookupCoverage） */
export interface ResolverLookupSummary {
  /** 回答「无匹配」的来源 */
  notFound: string[];
  /** 出错 / 超时 / 限流而未能回答的来源 */
  errored: string[];
  /** 返回了候选但被身份 / 类型规则拒绝的来源 */
  rejected: string[];
  rejectedDetail: RejectedCandidate[];
  /** 查询的显式标识是否被某个权威源实际核查过（确认不存在或已解析） */
  identifierChecked: boolean;
  /** 查询携带的显式标识（"DOI:…" / "arXiv:…"） */
  explicitIdentifier?: string;
  /** 查询本身不充分的原因（标题过短 / 像出版项 / 无可查字段） */
  degradedReason?: string;
}

/** Resolver 级裁决结果（供 CitationIntegrityService 组装 record） */
export interface ResolverVerdict {
  outcome: "match" | "mismatch" | "ambiguous" | "not_found" | "unresolved";
  canonical?: CanonicalPaperRecord;
  mismatches?: CitationFieldMismatch[];
  titleLanguage?: TitleLanguageFinding;
  candidates?: CanonicalPaperRecord[];
  attempts: Array<{ provider: string; outcome: string; note?: string; errorKind?: LookupErrorKind; retryAfterMs?: number }>;
  cacheHits: number;
  /** 检索覆盖事实（v5 起增量字段） */
  lookup?: ResolverLookupSummary;
}

export class ScholarlyResolver {
  private readonly providers: ScholarlyProvider[];
  private readonly http: ScholarlyHttpClient;
  private readonly contactEmail?: string;
  private readonly delayMs: number;
  private readonly log: (message: string) => void;
  /** 查询级缓存（key = provider+query 指纹；瞬时失败不进缓存，见 lookupCached） */
  private readonly cache = new Map<string, LookupOutcome>();
  readonly cacheSize = 200;

  /** telemetry（外部读取；回答“这次核验花了多少外部调用”） */
  telemetry = { providerCalls: 0, cacheHits: 0, retries: 0 };
  /** 按 provider 的调用画像（性能诊断用；随 providerCalls 同步累积） */
  readonly byProvider = new Map<
    ScholarlyProviderName,
    { calls: number; notFound: number; errors: number; cacheHits: number; totalMs: number; rateLimited: number }
  >();

  private providerStat(name: ScholarlyProviderName) {
    let stat = this.byProvider.get(name);
    if (stat === undefined) {
      stat = { calls: 0, notFound: 0, errors: 0, cacheHits: 0, totalMs: 0, rateLimited: 0 };
      this.byProvider.set(name, stat);
    }
    return stat;
  }

  constructor(options: ScholarlyResolverOptions = {}) {
    this.providers = options.providers ?? [
      new CrossrefProvider(),
      new OpenAlexProvider(),
      new SemanticScholarProvider(),
      new ArxivLookupProvider(),
    ];
    const { providers: _providers, politenessDelayMs: _delay, log, ...httpOptions } = options;
    // 共享 HTTP 执行器：重试 / Retry-After / 退避 / provider 冷却 / 取消都在
    // 这一层（M13.6 前是固定 300ms 重试一次 + error 也进缓存）
    this.http = new ScholarlyHttpClient({ ...httpOptions, log: log ?? (() => {}) });
    this.contactEmail = options.contactEmail;
    this.delayMs = options.politenessDelayMs ?? 0;
    this.log = log ?? (() => {});
  }

  /** resolver 的 HTTP 冷却状态（CitationIntegrityService 的恢复 pass 读取） */
  get cooldowns(): ProviderCooldownRegistry {
    return this.http.cooldowns;
  }

  /** HTTP 层遥测（429 次数 / 冷却短路 / 等待累计；报告与日志用） */
  get httpTelemetry(): ScholarlyHttpTelemetry {
    return this.http.telemetry;
  }

  private contextFor(signal: AbortSignal | undefined): ProviderContext {
    return {
      http: this.http,
      ...(this.contactEmail !== undefined ? { contactEmail: this.contactEmail } : {}),
      ...(signal !== undefined ? { signal } : {}),
      identifierStatus: "unchecked",
    };
  }

  /** 礼貌间隔（可取消：aborted 时立即结束等待并按 error 返回） */
  private async politeDelay(signal: AbortSignal | undefined): Promise<void> {
    if (this.delayMs <= 0 || signal?.aborted) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        signal!.removeEventListener("abort", onAbort);
        reject(new ScholarlyHttpError("aborted", "", "礼貌间隔中被取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      void timer;
    });
  }

  /**
   * 多源顺序核验：match/mismatch 即定；≥2 来源权威 not_found → not_found；否则 unresolved。
   *
   * 每个 provider 走一条有界 query plan（见 buildQueryPlan）：显式标识精确查询 →
   * 标题 query variants（断词拼合 / 保留连字符 / 原文 / 备选）。某一步 not_found 才试
   * 下一步；error 立即停止该 provider（限流时不再加压），不把失败折叠成 not_found。
   * 字段比对始终以原始 reference 字段为准（variant 只用于检索）。
   *
   * v5 不判 NOT_FOUND 的两种情形：查询本身不充分（标题过短 / 像出版项）；查询带显式
   * 标识但没有任何权威源核查过它（arXiv API / S2 都失败）——标题检索的无匹配说明
   * 不了标识是否存在。两者都返回 unresolved 并在 lookup 里说明。
   *
   * M13.6：options.signal 全程生效（请求与等待都可取消）；provider 冷却期内的
   * 查询被冷却闸门短路（rate_limited error，不发网络请求）。
   */
  async resolve(query: ScholarlyQuery, options: { signal?: AbortSignal } = {}): Promise<ResolverVerdict> {
    const attempts: ResolverVerdict["attempts"] = [];
    let notFoundCount = 0;
    let firstAmbiguous: CanonicalPaperRecord[] | undefined;
    const ctx = this.contextFor(options.signal);
    const quality = assessQueryQuality(query);
    const summary: ResolverLookupSummary = {
      notFound: [],
      errored: [],
      rejected: [],
      rejectedDetail: [],
      identifierChecked: false,
      ...(describeExplicitIdentifier(query) !== undefined ? { explicitIdentifier: describeExplicitIdentifier(query) } : {}),
    };
    const withLookup = (verdict: Omit<ResolverVerdict, "lookup">): ResolverVerdict => ({
      ...verdict,
      lookup: { ...summary, rejectedDetail: [...summary.rejectedDetail], ...(quality.degraded ? { degradedReason: quality.reason } : {}) },
    });

    const plan = buildQueryPlan(query);
    if (plan.length === 0) {
      return withLookup({
        outcome: "unresolved",
        attempts: [{ provider: "none", outcome: "error", note: "无可查字段（无标题/DOI/arXiv）" }],
        cacheHits: 0,
      });
    }

    for (const provider of this.providers) {
      const steps = plan.filter((step) => stepAppliesTo(provider, step));
      if (steps.length === 0) {
        continue; // 该来源无法回答此类查询（如 crossref 对 arXiv id）：不计入覆盖
      }
      await this.politeDelay(options.signal).catch(() => {});
      if (options.signal?.aborted) {
        return withLookup({ outcome: "unresolved", attempts, cacheHits: this.telemetry.cacheHits });
      }
      const run = await this.runPlan(provider, steps, ctx);
      if (run.identifierAnswered) {
        summary.identifierChecked = true;
      }
      if (run.rejected.length > 0) {
        summary.rejected.push(provider.name);
        summary.rejectedDetail.push(...run.rejected);
      }
      const outcome = run.outcome;
      switch (outcome.kind) {
        case "match":
        case "mismatch": {
          // variant 命中后按原始字段重新比对（variant 标题只服务检索）
          const { mismatches, titleLanguage } = compareFieldsDetailed(query, outcome.record);
          const language = titleLanguage !== undefined ? { titleLanguage } : {};
          const note =
            outcome.notes !== undefined && outcome.notes.length > 0
              ? `${run.note}；${outcome.notes.join("；")}`
              : run.note;
          attempts.push({ provider: provider.name, outcome: mismatches.length > 0 ? "mismatch" : "match", note });
          // M9.7.4 DOI-only 身份交叉验证：query 无 title 参照时，provider 对
          // 查询 DOI 的回显不构成身份证明（OpenAlex 对 arXiv DOI 索引错配的
          // 真实案例）。arXiv DOI 用 arXiv 官方 API 的权威 title 交叉比对：
          // 不一致 → mismatch；权威源不可确认 → unresolved（保守：宁可
          // unresolved，不给 wrong match）。
          if (mismatches.length === 0 && query.title === undefined && query.doi !== undefined) {
            const cross = await this.crossCheckArxivDoi(query.doi, outcome.record, ctx);
            if (cross !== undefined) {
              attempts.push({ provider: "arxiv-authority", outcome: cross.kind === "match" ? "match" : cross.kind, note: cross.note });
              if (cross.kind === "mismatch") {
                return withLookup({
                  outcome: "mismatch",
                  canonical: outcome.record,
                  mismatches: cross.mismatches,
                  attempts,
                  cacheHits: this.telemetry.cacheHits,
                });
              }
              if (cross.kind === "unresolved") {
                return withLookup({ outcome: "unresolved", attempts, cacheHits: this.telemetry.cacheHits });
              }
            }
          }
          return withLookup({
            outcome: mismatches.length > 0 ? "mismatch" : "match",
            canonical: outcome.record,
            ...(mismatches.length > 0 ? { mismatches } : {}),
            ...language,
            attempts,
            cacheHits: this.telemetry.cacheHits,
          });
        }
        case "ambiguous":
          attempts.push({ provider: provider.name, outcome: "ambiguous", note: run.note });
          firstAmbiguous ??= outcome.candidates;
          break;
        case "not_found":
          attempts.push({ provider: provider.name, outcome: "not_found", note: run.note });
          notFoundCount += 1;
          summary.notFound.push(provider.name);
          break;
        case "error":
          attempts.push({
            provider: provider.name,
            outcome: "error",
            note: outcome.note,
            ...(outcome.errorKind !== undefined ? { errorKind: outcome.errorKind } : {}),
            ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
          });
          summary.errored.push(provider.name);
          break;
      }
    }

    if (notFoundCount >= 2) {
      if (quality.degraded) {
        // 查询本身不充分：多源「无匹配」不构成证据
        return withLookup({ outcome: "unresolved", attempts, cacheHits: this.telemetry.cacheHits });
      }
      if (!summary.identifierChecked && (query.doi !== undefined || query.arxivId !== undefined)) {
        // 显式标识未经任何权威源核查（权威源出错 / 不适用）：标题检索的无匹配说明不了它
        return withLookup({ outcome: "unresolved", attempts, cacheHits: this.telemetry.cacheHits });
      }
      return withLookup({ outcome: "not_found", attempts, cacheHits: this.telemetry.cacheHits });
    }
    if (firstAmbiguous !== undefined) {
      return withLookup({ outcome: "ambiguous", candidates: firstAmbiguous, attempts, cacheHits: this.telemetry.cacheHits });
    }
    return withLookup({ outcome: "unresolved", attempts, cacheHits: this.telemetry.cacheHits });
  }

  /**
   * M9.7.4 arXiv DOI 身份交叉验证（DOI-only query 的 match 前置防线）：
   * 从 DOI 提取 arXiv ID → arXiv 官方 API 按 id 查权威记录 → title 相似度
   * 比对。返回 undefined 表示该 DOI 不是 arXiv DOI（无独立权威源，不强行
   * 验证——普通 DOI 的实体查询错配风险不在本防线范围，如实记录边界）。
   */
  private async crossCheckArxivDoi(
    doi: string,
    candidate: CanonicalPaperRecord,
    ctx: ProviderContext,
  ): Promise<
    | { kind: "match"; note: string }
    | { kind: "mismatch"; note: string; mismatches: CitationFieldMismatch[] }
    | { kind: "unresolved"; note: string }
    | undefined
  > {
    const arxivId = arxivIdFromDoi(doi);
    if (arxivId === undefined) {
      return undefined;
    }
    const arxiv = this.providers.find((provider) => provider.name === "arxiv");
    if (arxiv === undefined) {
      return { kind: "unresolved", note: `arXiv DOI（${doi}）无权威源可交叉验证（未配置 arxiv provider）` };
    }
    const outcome = await this.lookupCached(arxiv, { arxivId }, ctx);
    if (outcome.kind !== "match" && outcome.kind !== "mismatch") {
      return { kind: "unresolved", note: `arXiv 权威源无法确认 arxiv:${arxivId}（${outcome.kind}）` };
    }
    const authority = outcome.record;
    if (
      authority.title !== undefined &&
      candidate.title !== undefined &&
      titleSimilarity(authority.title, candidate.title) < TITLE_STRONG_THRESHOLD
    ) {
      return {
        kind: "mismatch",
        note: `arXiv 权威标题与 provider 返回不符（expected="${authority.title.slice(0, 80)}" actual="${candidate.title.slice(0, 80)}"）`,
        mismatches: [
          { field: "title", expected: authority.title, actual: candidate.title },
          { field: "doi", expected: doi, actual: candidate.doi ?? doi },
        ],
      };
    }
    return { kind: "match", note: `arXiv 权威源交叉验证一致（arxiv:${arxivId}）` };
  }

  /** 逐步执行 query plan：not_found 继续；match/mismatch/ambiguous/error 停止 */
  private async runPlan(
    provider: ScholarlyProvider,
    plan: QueryStep[],
    ctx: ProviderContext,
  ): Promise<{ outcome: LookupOutcome; note: string; identifierAnswered: boolean; rejected: RejectedCandidate[] }> {
    let last: LookupOutcome = { kind: "not_found" };
    const tried: string[] = [];
    const rejected: RejectedCandidate[] = [];
    let identifierAnswered = false;
    ctx.identifierStatus = "unchecked";
    for (const [index, step] of plan.entries()) {
      if (this.delayMs > 0 && index > 0) {
        await this.politeDelay(ctx.signal).catch(() => {});
      }
      last = await this.lookupCached(provider, step.query, ctx);
      tried.push(step.label);
      const identifierStep = step.kind === "doi" || step.kind === "arxiv";
      if (last.kind === "not_found") {
        if (last.rejected !== undefined) {
          rejected.push(...last.rejected);
        }
        if (identifierStep) {
          // 权威源对该标识给出空结果：标识已核查（此后标题候选可按标题规则命中）
          identifierAnswered = true;
          ctx.identifierStatus = "not_found";
          tried[tried.length - 1] = `${step.label}(未收录)`;
        }
        continue;
      }
      // 标识在该库查不到（404）不等于文献不存在：退回标题检索；其它 error（限流/超时）停止
      if (identifierStep && last.kind === "error" && /http-404/.test(last.note)) {
        identifierAnswered = true;
        ctx.identifierStatus = "not_found";
        if (index < plan.length - 1) {
          tried[tried.length - 1] = `${step.label}(404)`;
          continue;
        }
      }
      break;
    }
    return { outcome: last, note: `查询：${tried.join(" → ")}`, identifierAnswered, rejected };
  }

  /**
   * 查询级缓存（key = provider+query 指纹）。
   *
   * M13.6 纪律：瞬时失败（429/超时/网络/5xx）**不进缓存**——限流形成的错误
   * 结果不能长期复用；provider 冷却期内的重复查询由冷却闸门短路（不发网络
   * 请求）。重试与退避由共享 ScholarlyHttpClient 统一执行（本层不再叠加
   * 第二套 300ms 重试——避免重试叠加）。
   */
  private async lookupCached(provider: ScholarlyProvider, query: ScholarlyQuery, ctx: ProviderContext): Promise<LookupOutcome> {
    const key = `${provider.name}:${fingerprintJson(query)}`;
    const stat = this.providerStat(provider.name);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.telemetry.cacheHits += 1;
      stat.cacheHits += 1;
      return cached;
    }
    // 冷却闸门：provider 冷却期内直接返回可恢复的 rate_limited（无网络请求）
    const cooling = this.http.cooldowns.remaining(provider.name);
    if (cooling > 0) {
      this.telemetry.providerCalls += 1;
      stat.calls += 1;
      stat.rateLimited += 1;
      return {
        kind: "error",
        note: `${provider.name} 查询失败：429 限流（冷却中，${Math.ceil(cooling / 1000)}s 后自动恢复）`,
        errorKind: "rate_limited",
        retryAfterMs: cooling,
      };
    }
    this.telemetry.providerCalls += 1;
    stat.calls += 1;
    const startedAt = Date.now();
    const outcome = await provider.lookup(query, ctx);
    stat.totalMs += Date.now() - startedAt;
    if (outcome.kind === "not_found") {
      stat.notFound += 1;
    } else if (outcome.kind === "error") {
      stat.errors += 1;
      if (outcome.errorKind === "rate_limited") {
        stat.rateLimited += 1;
        this.log(`[scholarly] ${provider.name} 限流：${outcome.note}`);
      }
      return outcome; // 瞬时失败不缓存（冷却结束后可重试）
    }
    if (this.cache.size >= this.cacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, outcome);
    return outcome;
  }

  /** 受控检索（search_papers 工具 / semantic 证据用）：跨 crossref+openalex */
  async search(keywords: string, limit = 5): Promise<CanonicalPaperRecord[]> {
    const results: CanonicalPaperRecord[] = [];
    const ctx = this.contextFor(undefined);
    for (const provider of this.providers.filter((p) => p.name === "crossref" || p.name === "openalex")) {
      const outcome = await this.lookupCached(provider, { title: keywords }, ctx);
      if (outcome.kind === "match") {
        results.push(outcome.record);
      } else if (outcome.kind === "ambiguous") {
        results.push(...outcome.candidates);
      }
    }
    return results.slice(0, limit);
  }
}
