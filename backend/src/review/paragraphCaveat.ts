/**
 * M17.1C：段落级「同一命题的重复限定」治理（纯函数内核；IO / 模型调用 / 提交边界在 workflow 的 revision.style_audit_apply）。
 *
 * 问题（M17.1B 实测漏检的主要形态）：同一自然段内，针对同一命题 / 同一证据范围的限定被重复表述两三次。单句锚点通道
 * 结构上无法安全合并跨句语义，简单关键词删除既无效又危险。
 *
 * 本通道只做一件事：在**同一个自然段**内，保留一处完整限定（逐字不动），删去其余逐字定位的重复片段（只允许补标点或
 * 极少量连接词）。它不是「去掉所有限定」：
 *   - 模型（提案调用）只能**提议**：必须给出共同命题、保留句、删除片段（均须在段内逐字唯一定位）与完整改后段落；
 *     并把段内每处限定标成 DUPLICATED_CAVEAT_SAME_CLAIM 或 NECESSARY_DISTINCT_LIMITATION。
 *   - 确定性守卫（checkParagraphCaveatMerge）对**整段**复用单句通道的全部锚内规则（数值 / 引用 / LaTeX / 公式 / 行内数学 /
 *     标识符 / 强断言 / 因果 / 泛化 / 方向 / 来源归属 / 数量词 / 派生），只把三条「计数不得减少」规则（限定词 / 否定 /
 *     对冲——合法去重必然减少计数）替换为更严格的结构规则：段内区间约束（删除片段之外逐字保留）、保留句必须承载限定且
 *     极性一致、删除片段不得含有改后段落中不存在的内容（新内容上限 + 范围短语保留）、衔接悬空（指代 / 转折连接词的前文被删）、
 *     标点衔接与长度。
 *   - 独立 sealed 语义复核（只可否决）：逐个删除片段列出信息单元及其在改后段落中的位置；lostInformation 非空、CHANGED、
 *     UNSURE、AWKWARD、缺失、调用失败——一律保留原文。
 * 跨段 / 跨章节：结构上禁止（候选单位 = 单个自然段；改后段落不得含空行）。
 *
 * 状态：PROPOSED（提案已解析，尚未终判，只出现在 history）→ AUTO_FIXED / KEPT / REJECTED / NEEDS_AUTHOR / SKIPPED_BUDGET /
 * NOT_DISPATCHED。产品缺省关闭（PAPERTEAM_STYLE_PARAGRAPH_CAVEAT=off）；不进入科学 Quality Gate。
 */

import { createHash } from "node:crypto";

import { StructuredOutputError } from "../agents/outputParsing.js";
import { checkClaimStrengthEscalation } from "../quality/claimStrength.js";
import { academicStyleRewriteContract, describeEditContractVerdict, validateCandidateEdit } from "../quality/editContract.js";
import { detectClauseConclusionFlips } from "../quality/factPreservation.js";
import {
  HEDGE_TERMS,
  LIMITATION_TERMS,
  checkStyleRewrite,
  compactWhitespace,
  countTerms,
  isChineseText,
  locateStyleQuote,
  stripBoilerplate,
  styleProse,
  type StyleRewriteViolation,
} from "./academicStyleAudit.js";

export const PARAGRAPH_CAVEAT_POLICY_VERSION = "paragraph-caveat/v1" as const;
/** 每个合并提案最多删除的重复片段数 */
export const PARAGRAPH_CAVEAT_MAX_REMOVALS = 3;
/** 每次提案调用最多放入的段落数 */
export const PARAGRAPH_CAVEAT_BATCH = 3;
/** 删除片段允许出现的、在改后段落中找不到的内容 2 字片段上限（超过 = 可能是独立信息） */
export const PARAGRAPH_CAVEAT_NOVEL_BIGRAM_MAX = 1;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// ---------------------------------------------------------------------------
// 词表
// ---------------------------------------------------------------------------

/** 限定标记：分句含任一 → 视为承载限定（预筛与「保留句 / 删除片段必须是限定」两处共用） */
export const CAVEAT_MARKERS: readonly string[] = [
  ...LIMITATION_TERMS,
  "不可直接", "不能直接", "不宜", "外推", "推广到", "适用范围", "超出", "不足以支持", "尚不能", "尚不足", "无法判断", "无法确定",
  "并不一致", "不一致", "只能", "范围内", "限于", "受限", "未必", "并非", "不意味着", "前提", "而言",
];

/**
 * 限定的「元词汇」：描述限定本身的评价性词（判断 / 结论 / 证据 / 支持 / 排序…）。计算删除片段的新内容时剥离，
 * 它们不是对象 / 条件 / 数据集 / 时间等范围信息。注意：场景、平台、数据集名等**范围词不在此表**。
 */
const CAVEAT_VOCABULARY: readonly string[] = [
  "判断", "结论", "范围", "证据", "支持", "超出", "现有", "目前", "当前", "尚", "仍", "无法", "不能", "直接", "比较", "排序",
  "优劣", "性能", "差异", "可比", "适用", "外推", "推广", "成立", "限于", "局限", "限定", "限制", "有待", "进一步", "验证", "核验",
  "据此", "所能", "能否", "是否", "上述", "这一", "此类", "因此", "由此", "结果", "表明", "说明", "意味着", "得出", "给出", "作出",
  "做出", "确定", "确认", "定论", "情况", "层面", "程度", "方面", "相应", "同样", "均", "都", "并", "也", "且", "而", "则",
  "材料", "二者", "两者", "之间", "任何", "所有", "全部",
];

/** 单字虚词（新内容计算时作为分隔） */
const FUNCTION_CHAR_CLASS = "的地得了着过是在和与及其也就都而并对把被将从向于以为由这那该此其个之所因";
const FUNCTION_SPLIT = new RegExp(`[${FUNCTION_CHAR_CLASS}]`, "g");

/** 删除片段之后紧跟这些开头 → 指代 / 转折失去前文（衔接悬空） */
const REFERENTIAL_OPENERS = /^(?:因此|由此|因而|所以|故而|故|这|该|此|上述|然而|但是|但|不过|同时|此外|另外|其|二者|两者|对此|据此|相应地|进而|从而)/;

/** 删除处允许补入的极少量连接成分（不得引入新信息；因果连接词由整段因果守卫拦截） */
const SLOT_ALLOWED = /^[\s，。；、：,.;:！？!?且并也同时]*$/;
const SLOT_MAX_CORE = 4;

const CLAUSE_PUNCT_CHARS = "，。；、：,;:！？!?";
const TERMINATOR_CHARS = "。！？!?";
/** 分句切分不以顿号为界（顿号连接的是并列成分，不是独立分句） */
const CLAUSE_SPLIT_CHARS = "，。；：,;:！？!?";

// ---------------------------------------------------------------------------
// 段落 / 分句切分
// ---------------------------------------------------------------------------

export interface ParagraphSpan {
  start: number;
  end: number;
  text: string;
}

/** 以空行分段；返回各段在原文中的 [start, end)（不含首尾空白） */
export function splitParagraphSpans(content: string): ParagraphSpan[] {
  const spans: ParagraphSpan[] = [];
  const separator = /\n[ \t]*\n/g;
  let cursor = 0;
  const push = (from: number, to: number): void => {
    const raw = content.slice(from, to);
    let lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    // 段首紧贴的章节 / 标签命令不属于自然段正文（模型不需要、也不得改写它们）
    for (;;) {
      const heading = /^\\(?:sub)*section\*?\{[^{}\n]*\}[ \t]*\n?\s*|^\\label\{[^{}\n]*\}[ \t]*\n?\s*/.exec(raw.slice(lead));
      if (heading === null || heading[0].length === 0) break;
      lead += heading[0].length;
    }
    const start = from + lead;
    const end = to - trail;
    if (end > start) spans.push({ start, end, text: content.slice(start, end) });
  };
  for (const match of content.matchAll(separator)) {
    push(cursor, match.index ?? 0);
    cursor = (match.index ?? 0) + match[0].length;
  }
  push(cursor, content.length);
  return spans;
}

/** 分句（以分句标点为界；保留原文偏移） */
export function splitClauses(text: string): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (CLAUSE_SPLIT_CHARS.includes(text[index]!)) {
      if (index > start) out.push({ start, end: index, text: text.slice(start, index) });
      start = index + 1;
    }
  }
  if (start < text.length) out.push({ start, end: text.length, text: text.slice(start) });
  return out.filter((clause) => compactWhitespace(styleProse(clause.text)).length >= 4);
}

const hasMarker = (text: string): boolean => {
  const prose = styleProse(text);
  return CAVEAT_MARKERS.some((marker) => prose.includes(marker));
};

/** 内容 2 字片段（剥离限定标记 / 元词汇 / 对冲 / 样板 / 虚词；只取 CJK 连续段） */
export function contentBigrams(text: string): Set<string> {
  let prose = stripBoilerplate(styleProse(text));
  for (const term of [...CAVEAT_MARKERS, ...CAVEAT_VOCABULARY, ...HEDGE_TERMS].sort((a, b) => b.length - a.length)) {
    prose = prose.split(term).join(" ");
  }
  prose = prose.replace(FUNCTION_SPLIT, " ");
  const grams = new Set<string>();
  for (const run of prose.match(/[一-鿿]{2,}/g) ?? []) {
    const chars = [...run];
    for (let index = 0; index + 2 <= chars.length; index += 1) grams.add(chars.slice(index, index + 2).join(""));
  }
  return grams;
}

/** 文本中出现的全部 CJK 2 字片段（用于判断删除内容是否仍存在于改后段落） */
function presentBigrams(text: string): Set<string> {
  const grams = new Set<string>();
  for (const run of styleProse(text).match(/[一-鿿]{2,}/g) ?? []) {
    const chars = [...run];
    for (let index = 0; index + 2 <= chars.length; index += 1) grams.add(chars.slice(index, index + 2).join(""));
  }
  return grams;
}

// ---------------------------------------------------------------------------
// 零模型预筛：只有可能存在「同一命题的重复限定」的段落才会花一次（批量）提案调用
// ---------------------------------------------------------------------------

export interface ParagraphCaveatSignal {
  /** 承载限定标记的分句数 */
  caveatClauses: number;
  /** 共享内容锚（去元词汇后的 2 字片段）的限定分句对 */
  sharedPairs: Array<{ a: string; b: string; anchors: string[] }>;
}

export function scanParagraphCaveatSignal(paragraph: string): ParagraphCaveatSignal | null {
  if (/\n[ \t]*\n/.test(paragraph)) return null;
  if (/\\begin\{/.test(paragraph)) return null;
  const cjk = (styleProse(paragraph).match(/[一-鿿]/g) ?? []).length;
  if (cjk < 60 || !isChineseText(paragraph)) return null;
  const caveats = splitClauses(paragraph).filter((clause) => hasMarker(clause.text));
  if (caveats.length < 2) return null;
  const grams = caveats.map((clause) => contentBigrams(clause.text));
  const sharedPairs: ParagraphCaveatSignal["sharedPairs"] = [];
  for (let i = 0; i < caveats.length; i += 1) {
    for (let j = i + 1; j < caveats.length; j += 1) {
      const anchors = [...grams[i]!].filter((gram) => grams[j]!.has(gram));
      if (anchors.length > 0) sharedPairs.push({ a: caveats[i]!.text.trim(), b: caveats[j]!.text.trim(), anchors: anchors.slice(0, 6) });
    }
  }
  // 同一命题的重复限定常是换说法的复述（「不足以支持排序」/「优劣无法判断」），未必共享内容锚：≥3 个限定分句也进入候选
  return sharedPairs.length > 0 || caveats.length >= 3 ? { caveatClauses: caveats.length, sharedPairs } : null;
}

// ---------------------------------------------------------------------------
// 提案 prompt + 严格解析
// ---------------------------------------------------------------------------

export type CaveatKind = "DUPLICATED_CAVEAT_SAME_CLAIM" | "NECESSARY_DISTINCT_LIMITATION";
const CAVEAT_KINDS: readonly CaveatKind[] = ["DUPLICATED_CAVEAT_SAME_CLAIM", "NECESSARY_DISTINCT_LIMITATION"];

export interface ParagraphCaveatProposalInput {
  label: string;
  heading: string;
  text: string;
  signal: ParagraphCaveatSignal;
}

export interface ParagraphCaveatMergeProposal {
  claim: string;
  retainQuote: string;
  removeQuotes: string[];
  reason: string;
  after: string;
}

export interface ParsedParagraphCaveatProposal {
  caveats: Array<{ quote: string; claim: string; kind: CaveatKind }>;
  merge: ParagraphCaveatMergeProposal | null;
  /** 解析时丢弃 merge 的原因（结构违约）；不影响 caveats */
  mergeRejected?: string;
}

export function buildParagraphCaveatProposalPrompt(params: { paragraphs: readonly ParagraphCaveatProposalInput[]; paperTitle?: string }): string {
  return [
    "你是中文学术写作编辑。任务：检查下面每个**自然段**内是否存在「针对同一命题、同一证据范围的限定被重复表述」，并在确有重复时提出一个最小合并方案。",
    "目标不是删除学术谨慎：必要的限定、负结果、证据范围、统计假设、方法边界与未证实事项必须保留；只去掉对**同一命题**的重复免责声明。",
    ...(params.paperTitle !== undefined ? [`论文题目：${params.paperTitle}`] : []),
    "",
    "第一步：列出段内每处限定（逐字摘录），并标注：",
    "- DUPLICATED_CAVEAT_SAME_CLAIM：与段内另一处限定针对同一命题、同一对象与同一条件，删去后不丢失任何对象、条件、数据集、指标、时间范围、来源或结论；",
    "- NECESSARY_DISTINCT_LIMITATION：措辞相似但对象 / 实验条件 / 数据集 / 指标 / 时间范围 / 结论不同；或属于负结果、未做统计检验、外部有效性、单一来源、样本规模、假设条件、来源归属、比较、否定、相关≠因果等独立信息。",
    "第二步：只有存在 DUPLICATED_CAVEAT_SAME_CLAIM 时才给出 merge（每段至多一个）；否则 merge 为 null。拿不准就给 null。",
    "",
    "merge 纪律（违反任一条都会被系统拒绝，原文不变）：",
    "1. retainQuote：段内逐字摘录、保留不动的那一处限定；removeQuotes：段内逐字摘录、要删除的重复片段（1–3 个，可以是整句或分句，不得与 retainQuote 重叠）；",
    "   **方向**：被删片段的每一个信息单元（对象、条件、场景、基准、数据、时间、来源、理由）都必须已经出现在 retainQuote 或段内保留的其他文字里——逐项核对。两处各有对方没有的信息时（例如一处多了「相同场景下」「共同基准」），删去信息更少的那一处、保留信息更多的那一处；做不到就给 null；",
    "   不得删除列举具体研究对象、方法、数据集或主题的片段；被删片段若与「因… / 由于… / 虽然…」等从句同属一句，不要只删主句留下半句；",
    "2. after：完整的改后段落 = 原段落删去 removeQuotes 后的结果；除删除片段及其相邻的一个标点外，其余文字必须逐字不变；删除处至多补一个标点或「且 / 并 / 也 / 同时」；",
    "3. 不得改动任何数字、单位、百分比、\\cite{…}、\\ref、\\label、公式、$…$ 行内数学、英文标识符（方法 / 数据集 / 配置 / 指标名）、来源归属（「按文献…所述」「据报道」）、比较方向与否定；",
    "4. 不得把相关改成因果、把初步改成证明、把负结果改成正向结果；不得新增任何信息；",
    "5. 被删片段之后若紧跟「因此 / 这 / 该 / 上述 / 然而 / 但」等指代或转折开头的句子，说明它们承接被删内容——这种情况不要合并。",
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    "{",
    '  "paragraphs": [{"label": "P1",',
    '    "caveats": [{"quote": "逐字摘录的限定", "claim": "它限定的命题（一句话）", "kind": "DUPLICATED_CAVEAT_SAME_CLAIM|NECESSARY_DISTINCT_LIMITATION"}],',
    '    "merge": null 或 {"claim": "被重复限定的同一命题", "retainQuote": "…", "removeQuotes": ["…"], "reason": "为什么删去的片段没有新增信息", "after": "完整改后段落"}}]',
    "}",
    "",
    ...params.paragraphs.flatMap((paragraph) => [
      `===== 段落 ${paragraph.label}（章节「${paragraph.heading}」；预筛提示：${paragraph.signal.caveatClauses} 个分句含限定标记——提示不代表一定重复）=====`,
      paragraph.text,
      "",
    ]),
  ].join("\n");
}

const readEnum = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && allowed.includes(value.trim() as T) ? (value.trim() as T) : undefined;

/** 严格解析：paragraphs 缺失 / 非数组 = 结构违约（抛出）；缺失的标签不在结果中（调用方记 NEEDS_AUTHOR） */
export function parseParagraphCaveatProposalOutput(parsed: Record<string, unknown>, labels: readonly string[]): Map<string, ParsedParagraphCaveatProposal> {
  const raw = parsed["paragraphs"];
  if (!Array.isArray(raw)) {
    throw new StructuredOutputError("段落重复限定提案：缺少 paragraphs 数组", raw === undefined ? "missing_field" : "wrong_type", "paragraphs");
  }
  const allowed = new Set(labels);
  const out = new Map<string, ParsedParagraphCaveatProposal>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const label = typeof record["label"] === "string" ? record["label"].trim() : "";
    if (!allowed.has(label) || out.has(label)) continue;
    const caveats = Array.isArray(record["caveats"])
      ? (record["caveats"] as unknown[]).flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const value = entry as Record<string, unknown>;
          const kind = readEnum(value["kind"], CAVEAT_KINDS);
          const quote = typeof value["quote"] === "string" ? value["quote"].trim() : "";
          if (kind === undefined || quote === "") return [];
          return [{ quote: quote.slice(0, 400), claim: typeof value["claim"] === "string" ? value["claim"].trim().slice(0, 200) : "", kind }];
        }).slice(0, 12)
      : [];
    const mergeRaw = record["merge"];
    let merge: ParagraphCaveatMergeProposal | null = null;
    let mergeRejected: string | undefined;
    if (mergeRaw !== null && mergeRaw !== undefined) {
      if (typeof mergeRaw !== "object") {
        mergeRejected = "merge 不是对象";
      } else {
        const value = mergeRaw as Record<string, unknown>;
        const removeQuotes = Array.isArray(value["removeQuotes"]) ? (value["removeQuotes"] as unknown[]).filter((q): q is string => typeof q === "string" && q.trim() !== "").map((q) => q.trim()) : [];
        const retainQuote = typeof value["retainQuote"] === "string" ? value["retainQuote"].trim() : "";
        const after = typeof value["after"] === "string" ? value["after"].trim() : "";
        if (retainQuote === "" || removeQuotes.length === 0 || after === "") {
          mergeRejected = "merge 缺少 retainQuote / removeQuotes / after";
        } else {
          merge = {
            claim: typeof value["claim"] === "string" ? value["claim"].trim().slice(0, 300) : "",
            retainQuote,
            removeQuotes,
            reason: typeof value["reason"] === "string" ? value["reason"].trim().slice(0, 400) : "",
            after,
          };
        }
      }
    }
    out.set(label, { caveats, merge, ...(mergeRejected !== undefined ? { mergeRejected } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 确定性守卫（整段；fail-closed）
// ---------------------------------------------------------------------------

export type ParagraphCaveatRule =
  | StyleRewriteViolation["rule"]
  | "multi_paragraph"
  | "quote_not_unique"
  | "quote_overlap"
  | "too_many_removals"
  | "retain_not_caveat"
  | "remove_not_caveat"
  | "outside_edit"
  | "slot_content"
  | "retain_altered"
  | "polarity_lost"
  | "novel_content"
  | "scope_lost"
  | "dangling_reference"
  | "punctuation"
  | "not_shorter"
  | "over_deletion";

export interface ParagraphCaveatViolation {
  rule: ParagraphCaveatRule;
  detail: string;
}

/** checkStyleRewrite 中「计数不得减少」的三条规则：合法去重必然减少计数，由本模块更严格的结构规则替代 */
const COUNT_RULES_REPLACED = new Set<StyleRewriteViolation["rule"]>(["limitation_removed", "negation_removed", "hedge_removed"]);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 空白容忍的逐字模式 */
const loosePattern = (text: string): string => [...compactWhitespace(text)].map(escapeRegExp).join("\\s*");

/** 范围短语：只认处所 / 依据介词引出的对象（「只 / 仅」后面通常是动词，不作为范围起点） */
const SCOPE_PHRASE = /(?:在|于|针对|基于|面向)([一-鿿A-Za-z0-9]{2,8}?)(?:上|下|中|内|时|期间|条件|场景|数据集?|样本|设置|设定|协议|环境|任务)/g;

export function checkParagraphCaveatMerge(before: string, merge: ParagraphCaveatMergeProposal): ParagraphCaveatViolation[] {
  const violations: ParagraphCaveatViolation[] = [];
  const push = (rule: ParagraphCaveatRule, detail: string): void => {
    violations.push({ rule, detail });
  };
  const after = merge.after;
  if (/\n[ \t]*\n/.test(before) || /\n[ \t]*\n/.test(after)) {
    push("multi_paragraph", "改写跨越段落边界（段落级通道只允许单个自然段内的修改）");
    return violations;
  }
  if (merge.removeQuotes.length > PARAGRAPH_CAVEAT_MAX_REMOVALS) {
    push("too_many_removals", `删除片段 ${merge.removeQuotes.length} 个，超过上限 ${PARAGRAPH_CAVEAT_MAX_REMOVALS}`);
    return violations;
  }
  // 1) 逐字唯一定位 + 不重叠
  const located: Array<{ quote: string; start: number; end: number; retain: boolean }> = [];
  for (const [quote, retain] of [[merge.retainQuote, true] as const, ...merge.removeQuotes.map((q) => [q, false] as const)]) {
    const location = locateStyleQuote(before, quote);
    if (compactWhitespace(quote).length < 6 || location.count !== 1) {
      push("quote_not_unique", `${retain ? "保留句" : "删除片段"}「${quote.slice(0, 40)}」在原段落中${location.count === 0 ? "找不到" : location.count > 1 ? `出现 ${location.count} 次` : "过短"}`);
      continue;
    }
    located.push({ quote, start: location.start, end: location.end, retain });
  }
  if (violations.length > 0) return violations;
  const sorted = [...located].sort((a, b) => a.start - b.start);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.start < sorted[index - 1]!.end) push("quote_overlap", "保留句与删除片段（或删除片段之间）区间重叠");
  }
  if (violations.length > 0) return violations;
  const retain = located.find((entry) => entry.retain)!;
  const removals = located.filter((entry) => !entry.retain).sort((a, b) => a.start - b.start);
  if (!hasMarker(retain.quote)) push("retain_not_caveat", "保留句不承载任何限定标记：合并后段落可能失去该限定");
  for (const removal of removals) {
    if (!hasMarker(removal.quote)) push("remove_not_caveat", `删除片段「${removal.quote.slice(0, 40)}」不是限定（不含限定标记）：本通道只删重复限定`);
  }

  // 2) 段内区间约束：删除片段之外逐字保留（相邻一个分句标点可随片段一并删除）；删除处只允许标点 / 极少量连接成分
  const pieces: string[] = [];
  let cursor = 0;
  for (const removal of removals) {
    pieces.push(before.slice(cursor, removal.start));
    cursor = removal.end;
  }
  pieces.push(before.slice(cursor));
  const piecePattern = (piece: string, index: number): string => {
    let body = piece;
    let lead = "";
    let trail = "";
    // 片段左右各一个分句标点可选（随删除片段一并去掉）
    if (index > 0 && body.length > 0 && CLAUSE_PUNCT_CHARS.includes(body.trimStart()[0] ?? "")) {
      const trimmed = body.trimStart();
      lead = `(?:${escapeRegExp(trimmed[0]!)})?`;
      body = trimmed.slice(1);
    }
    if (index < pieces.length - 1 && body.trimEnd().length > 0 && CLAUSE_PUNCT_CHARS.includes(body.trimEnd().slice(-1))) {
      const trimmed = body.trimEnd();
      trail = `(?:${escapeRegExp(trimmed.slice(-1))})?`;
      body = trimmed.slice(0, -1);
    }
    return `${lead}${body.trim() === "" ? "\\s*" : `\\s*${loosePattern(body)}\\s*`}${trail}`;
  };
  const pattern = new RegExp(`^${pieces.map((piece, index) => piecePattern(piece, index)).join("([\\s\\S]{0,24}?)")}$`);
  const match = pattern.exec(after.trim());
  if (match === null) {
    push("outside_edit", "改后段落在删除片段之外与原文不逐字一致（本通道只允许删除重复限定片段并调整相邻标点）");
  } else {
    for (const slot of match.slice(1)) {
      const value = slot ?? "";
      const core = value.replace(/[\s，。；、：,.;:！？!?]/g, "");
      if (!SLOT_ALLOWED.test(value) || core.length > SLOT_MAX_CORE) push("slot_content", `删除处补入了不允许的内容「${value.slice(0, 24)}」`);
    }
  }
  if (locateStyleQuote(after, retain.quote).count !== 1) push("retain_altered", "保留句在改后段落中未逐字保留");

  // 3) 整段复用单句通道全部锚内规则（只替换三条计数规则）
  const base = checkStyleRewrite(before, after, "uninformative_hedge");
  for (const violation of base.violations) {
    if (COUNT_RULES_REPLACED.has(violation.rule) || violation.rule === "unchanged") continue;
    push(violation.rule, violation.detail);
  }

  // 4) 极性与限定保留：删除片段含否定 / 对冲 → 保留句也必须含（不把否定式限定换成肯定式）
  const negation = (text: string): boolean => /[不未无非没否]/.test(stripBoilerplate(styleProse(text)));
  const hedge = (text: string): boolean => countTerms(stripBoilerplate(styleProse(text)), HEDGE_TERMS).size > 0;
  if (removals.some((removal) => negation(removal.quote)) && !negation(retain.quote)) push("polarity_lost", "删除片段是否定式限定，而保留句不含否定：合并会改变限定极性");
  if (removals.some((removal) => hedge(removal.quote)) && !hedge(retain.quote) && !negation(retain.quote)) push("polarity_lost", "删除片段含不确定性限定，而保留句既无对冲也无否定");

  // 5) 删除片段不得携带改后段落中不存在的内容（新内容上限 + 范围短语保留）
  const afterGrams = presentBigrams(after);
  const afterProse = compactWhitespace(styleProse(after));
  for (const removal of removals) {
    const novel = [...contentBigrams(removal.quote)].filter((gram) => !afterGrams.has(gram));
    if (novel.length > PARAGRAPH_CAVEAT_NOVEL_BIGRAM_MAX) {
      push("novel_content", `删除片段「${removal.quote.slice(0, 40)}」含改后段落中不存在的内容（${novel.slice(0, 8).join("、")}）：可能是独立限定，不合并`);
    }
    for (const scope of styleProse(removal.quote).matchAll(SCOPE_PHRASE)) {
      const object = compactWhitespace(scope[1] ?? "");
      if (object.length >= 2 && !afterProse.includes(object)) push("scope_lost", `删除片段中的范围短语「${scope[0]}」所指对象在改后段落中不存在`);
    }
  }

  // 6) 衔接：删除片段之后紧跟指代 / 转折开头 → 悬空；标点衔接；首尾
  for (const removal of removals) {
    const rest = before.slice(removal.end).replace(/^[\s，。；、：,.;:！？!?]+/, "");
    if (REFERENTIAL_OPENERS.test(rest)) push("dangling_reference", `删除片段之后紧接「${rest.slice(0, 6)}…」，其指代 / 转折承接被删内容`);
  }
  const trimmedAfter = after.trim();
  if (CLAUSE_PUNCT_CHARS.includes(trimmedAfter[0] ?? "")) push("punctuation", "改后段落以标点开头");
  const doubled = new RegExp(`[${CLAUSE_PUNCT_CHARS}]\\s*[${CLAUSE_PUNCT_CHARS}]`, "g");
  if ((after.match(doubled) ?? []).length > (before.match(doubled) ?? []).length) push("punctuation", "删除后出现相邻重复标点");
  if (TERMINATOR_CHARS.includes(before.trim().slice(-1)) && !TERMINATOR_CHARS.includes(trimmedAfter.slice(-1))) push("punctuation", "改后段落未以句末标点收束");
  const beforeLen = compactWhitespace(before).length;
  const afterLen = compactWhitespace(after).length;
  if (afterLen >= beforeLen) push("not_shorter", "改后段落没有变短");
  if (beforeLen - afterLen > Math.round(beforeLen * 0.4)) push("over_deletion", `删除超过段落的 40%（${beforeLen} → ${afterLen} 字）`);
  return violations;
}

// ---------------------------------------------------------------------------
// 语义复核（只可否决；独立 sealed 调用）
// ---------------------------------------------------------------------------

export interface ParagraphCaveatCheckItem {
  id: string;
  before: string;
  after: string;
  claim: string;
  retainQuote: string;
  removeQuotes: string[];
}

export interface ParagraphCaveatSemanticResult {
  verdict: "EQUIVALENT" | "CHANGED" | "UNSURE";
  fluency?: "FLUENT" | "AWKWARD" | "UNSURE";
  lostInformation: string[];
  reason: string;
}

export function buildParagraphCaveatCheckPrompt(items: readonly ParagraphCaveatCheckItem[]): string {
  return [
    "你是严格的学术编辑复核员。下面每一条是对论文某个自然段的「重复限定合并」：删去了段内被认为重复的限定片段，保留了一处完整限定。",
    "只依据给出的原段落与改后段落判断；不要依赖其他材料，不要因为改后更简洁就倾向于通过。",
    "",
    "请对每个被删除的片段，列出它承载的全部信息单元（对象、条件、数据集、指标、时间范围、来源归属、比较、否定、不确定性来源、结论），",
    "并逐一判断该信息单元是否仍以相同强度出现在改后段落中。任何一个信息单元在改后段落中找不到 → 写入 lostInformation。",
    "verdict：",
    "- CHANGED：lostInformation 非空；或论断强度、比较方向、因果 / 相关、来源归属、负结果、适用范围发生任何变化；",
    "- EQUIVALENT：被删片段的每个信息单元都仍在改后段落中，科学命题、证据强度与限制条件完全不变；",
    "- UNSURE：无法确定（会保留原文，不算失败）。",
    "fluency（只看语言）：AWKWARD = 改后段落不通顺、句间衔接断裂（指代 / 转折失去前文、主语残缺或重复、标点错误）；FLUENT = 通顺自然；UNSURE。",
    "只有 verdict=EQUIVALENT、lostInformation 为空且 fluency=FLUENT 的条目会被采用；其余一律保留原文。",
    "",
    "只输出一个 JSON 对象（不要 Markdown 围栏）：",
    '{"checks": [{"id": "条目 id", "verdict": "EQUIVALENT|CHANGED|UNSURE", "fluency": "FLUENT|AWKWARD|UNSURE", "lostInformation": ["丢失的信息单元"], "reason": "一句话理由"}]}',
    "",
    ...items.flatMap((item) => [
      `--- 条目 ${item.id} ---`,
      `声称被重复限定的命题：${item.claim || "（未说明）"}`,
      `保留的限定：${item.retainQuote}`,
      ...item.removeQuotes.map((quote, index) => `被删除片段 ${index + 1}：${quote}`),
      `原段落：${item.before.replace(/\s+/g, " ").trim()}`,
      `改后段落：${item.after.replace(/\s+/g, " ").trim()}`,
      "",
    ]),
  ].join("\n");
}

export function parseParagraphCaveatCheckOutput(parsed: Record<string, unknown>, ids: ReadonlySet<string>): Map<string, ParagraphCaveatSemanticResult> {
  const raw = parsed["checks"];
  if (!Array.isArray(raw)) {
    throw new StructuredOutputError("段落重复限定复核：缺少 checks 数组", raw === undefined ? "missing_field" : "wrong_type", "checks");
  }
  const out = new Map<string, ParagraphCaveatSemanticResult>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"].trim() : "";
    const verdict = readEnum(record["verdict"], ["EQUIVALENT", "CHANGED", "UNSURE"] as const);
    if (!ids.has(id) || verdict === undefined || out.has(id)) continue;
    const fluency = readEnum(record["fluency"], ["FLUENT", "AWKWARD", "UNSURE"] as const);
    const lostInformation = Array.isArray(record["lostInformation"])
      ? (record["lostInformation"] as unknown[]).filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim().slice(0, 160)).slice(0, 8)
      : [];
    out.set(id, { verdict, ...(fluency !== undefined ? { fluency } : {}), lostInformation, reason: typeof record["reason"] === "string" ? record["reason"].trim().slice(0, 240) : "" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 候选 / 记录 / 终判
// ---------------------------------------------------------------------------

export type ParagraphCaveatStatus = "PROPOSED" | "AUTO_FIXED" | "KEPT" | "REJECTED" | "NEEDS_AUTHOR" | "SKIPPED_BUDGET" | "NOT_DISPATCHED";

export interface ParagraphCaveatTarget {
  /** manuscript 相对路径（段落通道只处理章节文件；摘要载体 / 组装根不进入） */
  target: string;
  heading: string;
  content: string;
}

export interface ParagraphCaveatCandidate {
  id: string;
  target: ParagraphCaveatTarget;
  start: number;
  end: number;
  paragraph: string;
  paragraphSha256: string;
  signal: ParagraphCaveatSignal;
}

export interface ParagraphCaveatItem {
  id: string;
  file: string;
  heading: string;
  paragraphSha256: string;
  status: ParagraphCaveatStatus;
  /** 状态经历（PROPOSED 只出现在这里） */
  history: ParagraphCaveatStatus[];
  detail: string;
  /** 段落原文（与 paragraphSha256 对应） */
  before: string;
  after?: string;
  claim?: string;
  retainQuote?: string;
  removeQuotes?: string[];
  caveats?: ParsedParagraphCaveatProposal["caveats"];
  violations?: ParagraphCaveatViolation[];
  semantic?: ParagraphCaveatSemanticResult | { verdict: "UNAVAILABLE"; reason: string };
  editContract?: { ok: boolean; contractId?: string; detail?: string };
  lineage: { policyVersion: typeof PARAGRAPH_CAVEAT_POLICY_VERSION; proposalTaskId?: string; checkTaskId?: string; model?: string; proposalPromptSha256?: string; checkPromptSha256?: string };
}

export function paragraphCaveatId(file: string, paragraph: string): string {
  return `pcv-${sha256(`${file}\u0000${compactWhitespace(paragraph)}`).slice(0, 16)}`;
}

export function paragraphItemOf(candidate: Pick<ParagraphCaveatCandidate, "id" | "target" | "paragraph" | "paragraphSha256">, status: ParagraphCaveatStatus, detail: string, extra: Partial<ParagraphCaveatItem> = {}): ParagraphCaveatItem {
  const history = extra.history ?? [];
  return {
    id: candidate.id,
    file: candidate.target.target,
    heading: candidate.target.heading,
    paragraphSha256: candidate.paragraphSha256,
    before: candidate.paragraph,
    detail,
    lineage: { policyVersion: PARAGRAPH_CAVEAT_POLICY_VERSION },
    ...extra,
    status,
    history: history[history.length - 1] === status ? history : [...history, status],
  };
}

/**
 * 段落候选：目标文件中通过零模型预筛的段落；与单句通道已有候选重叠的段落不进入（单句通道优先，互不竞争同一锚点）。
 * 超出 maxParagraphs 的候选记 NOT_DISPATCHED（不调用模型）。
 */
export function findParagraphCaveatCandidates(input: {
  targets: readonly ParagraphCaveatTarget[];
  /** 单句通道已占用的区间（同一目标内）；与之重叠的段落不进入段落通道 */
  occupied: ReadonlyMap<string, ReadonlyArray<{ start: number; end: number }>>;
  maxParagraphs: number;
}): { candidates: ParagraphCaveatCandidate[]; settled: ParagraphCaveatItem[] } {
  const candidates: ParagraphCaveatCandidate[] = [];
  const settled: ParagraphCaveatItem[] = [];
  for (const target of input.targets) {
    for (const span of splitParagraphSpans(target.content)) {
      const signal = scanParagraphCaveatSignal(span.text);
      if (signal === null) continue;
      const candidate: ParagraphCaveatCandidate = {
        id: paragraphCaveatId(target.target, span.text), target, start: span.start, end: span.end,
        paragraph: span.text, paragraphSha256: sha256(span.text), signal,
      };
      const occupied = (input.occupied.get(target.target) ?? []).some((range) => range.start < span.end && range.end > span.start);
      if (occupied) {
        settled.push(paragraphItemOf(candidate, "NOT_DISPATCHED", "本段已有单句风格修订候选：单句通道优先，段落通道不对同一段落提议（避免两条通道竞争同一锚点）"));
        continue;
      }
      if (candidates.length >= input.maxParagraphs) {
        settled.push(paragraphItemOf(candidate, "NOT_DISPATCHED", `本 run 段落通道候选上限 ${input.maxParagraphs} 已用满：未调用模型，保留原文`));
        continue;
      }
      candidates.push(candidate);
    }
  }
  return { candidates, settled };
}

/** 提案 → 确定性守卫。返回待语义复核的条目（ready）与已终判条目 */
export function screenParagraphCaveatProposals(input: {
  candidates: readonly ParagraphCaveatCandidate[];
  proposals: ReadonlyMap<string, ParsedParagraphCaveatProposal>;
  /** 提案调用不可用（失败 / 预算）时的原因：所有未取得提案的候选记 NEEDS_AUTHOR / SKIPPED_BUDGET */
  unavailable?: { reason: string; status: "NEEDS_AUTHOR" | "SKIPPED_BUDGET" };
  lineage?: (candidateId: string) => Partial<ParagraphCaveatItem["lineage"]>;
}): { ready: Array<{ candidate: ParagraphCaveatCandidate; merge: ParagraphCaveatMergeProposal; item: ParagraphCaveatItem }>; settled: ParagraphCaveatItem[] } {
  const ready: Array<{ candidate: ParagraphCaveatCandidate; merge: ParagraphCaveatMergeProposal; item: ParagraphCaveatItem }> = [];
  const settled: ParagraphCaveatItem[] = [];
  for (const candidate of input.candidates) {
    const lineage = { policyVersion: PARAGRAPH_CAVEAT_POLICY_VERSION, ...(input.lineage?.(candidate.id) ?? {}) } as ParagraphCaveatItem["lineage"];
    const proposal = input.proposals.get(candidate.id);
    if (proposal === undefined) {
      settled.push(paragraphItemOf(candidate, input.unavailable?.status ?? "NEEDS_AUTHOR", input.unavailable?.reason ?? "提案调用未返回该段落：保持原文", { lineage }));
      continue;
    }
    if (proposal.merge === null) {
      settled.push(paragraphItemOf(candidate, "KEPT", proposal.mergeRejected !== undefined
        ? `提案结构违约（${proposal.mergeRejected}）：保持原文`
        : proposal.caveats.some((caveat) => caveat.kind === "DUPLICATED_CAVEAT_SAME_CLAIM")
          ? "审稿人标出疑似重复但未给出合并方案：保持原文"
          : "段内限定均为必要的独立限定（NECESSARY_DISTINCT_LIMITATION）或无重复：保持原文", { caveats: proposal.caveats, lineage }));
      continue;
    }
    const merge = proposal.merge;
    const base = { caveats: proposal.caveats, claim: merge.claim, retainQuote: merge.retainQuote, removeQuotes: merge.removeQuotes, after: merge.after, lineage, history: ["PROPOSED" as const] };
    const violations = checkParagraphCaveatMerge(candidate.paragraph, merge);
    if (violations.length > 0) {
      settled.push(paragraphItemOf(candidate, "REJECTED", `确定性守卫拒绝：${violations.map((violation) => violation.detail).join("；").slice(0, 600)}`, { ...base, violations }));
      continue;
    }
    ready.push({ candidate, merge, item: paragraphItemOf(candidate, "PROPOSED", "提案通过确定性守卫，待语义复核", base) });
  }
  return { ready, settled };
}

export interface ParagraphCaveatWrite {
  target: ParagraphCaveatTarget;
  after: string;
  verdict: ReturnType<typeof validateCandidateEdit>;
  /** 本次写入涉及的段落条目 id */
  itemIds: string[];
}

/**
 * 语义复核之后：只有 EQUIVALENT + lostInformation 空 + FLUENT 才进入写入；同一目标按段落合并，**与单句通道的写入组合后**
 * 对整份目标再校验一次（编辑契约 anchors = 单句锚点 ∪ 段落原文；强度升级；结论翻转）。任一失败 → 该目标全部段落改写不落盘
 * （单句通道的写入由调用方按原样保留）。
 */
export function finalizeParagraphCaveat(input: {
  projectId: string;
  runId: string;
  ready: ReadonlyArray<{ candidate: ParagraphCaveatCandidate; merge: ParagraphCaveatMergeProposal; item: ParagraphCaveatItem }>;
  verdicts: ReadonlyMap<string, ParagraphCaveatSemanticResult> | null;
  semanticUnavailableReason?: string;
  /** 单句通道在同一目标上的待写入结果（after + 锚点）；无则以目标原文为基线 */
  singleWrites?: ReadonlyMap<string, { after: string; anchors: readonly string[] }>;
}): { writes: ParagraphCaveatWrite[]; items: ParagraphCaveatItem[] } {
  const items: ParagraphCaveatItem[] = [];
  const passed: Array<(typeof input.ready)[number]> = [];
  for (const entry of input.ready) {
    const verdict = input.verdicts?.get(entry.candidate.id);
    if (verdict === undefined) {
      const reason = input.semanticUnavailableReason ?? "复核未返回该条目";
      items.push({ ...entry.item, status: "NEEDS_AUTHOR", history: [...entry.item.history, "NEEDS_AUTHOR"], detail: `语义复核不可用（${reason}）：无法确认未丢失信息，保持原文、交作者决定`, semantic: { verdict: "UNAVAILABLE", reason } });
      continue;
    }
    const reject = (status: ParagraphCaveatStatus, detail: string): void => {
      items.push({ ...entry.item, status, history: [...entry.item.history, status], detail, semantic: verdict });
    };
    if (verdict.verdict === "CHANGED") reject("REJECTED", `语义复核判定合并改变了信息：${verdict.lostInformation.join("；") || verdict.reason}——保持原文`);
    else if (verdict.verdict === "UNSURE") reject("NEEDS_AUTHOR", `语义复核无法确定等价：${verdict.reason}——保持原文、交作者决定`);
    else if (verdict.lostInformation.length > 0) reject("REJECTED", `语义复核判 EQUIVALENT 但列出了丢失的信息单元（${verdict.lostInformation.join("；")}）：自相矛盾，按丢失处理，保持原文`);
    else if (verdict.fluency !== "FLUENT") reject("NEEDS_AUTHOR", `语义复核未确认改后段落通顺（fluency=${verdict.fluency ?? "缺失"}）：${verdict.reason}——保持原文、交作者决定`);
    else passed.push(entry);
  }
  const byTarget = new Map<string, Array<(typeof input.ready)[number]>>();
  for (const entry of passed) byTarget.set(entry.candidate.target.target, [...(byTarget.get(entry.candidate.target.target) ?? []), entry]);
  const writes: ParagraphCaveatWrite[] = [];
  for (const [file, group] of byTarget) {
    const target = group[0]!.candidate.target;
    const single = input.singleWrites?.get(file);
    let after = single?.after ?? target.content;
    let failure: string | null = null;
    for (const entry of [...group].sort((a, b) => b.candidate.start - a.candidate.start)) {
      // 段落原文必须在（可能已含单句改写的）当前基线中逐字唯一存在——否则 stale
      const first = after.indexOf(entry.candidate.paragraph);
      if (first === -1 || after.indexOf(entry.candidate.paragraph, first + 1) !== -1 || sha256(entry.candidate.paragraph) !== entry.candidate.paragraphSha256) {
        failure = "段落原文在当前目标中不再逐字唯一存在（已被其他修订改动或重复）";
        break;
      }
      after = `${after.slice(0, first)}${entry.merge.after}${after.slice(first + entry.candidate.paragraph.length)}`;
    }
    let verdict: ReturnType<typeof validateCandidateEdit> | null = null;
    if (failure === null) {
      verdict = validateCandidateEdit({
        target: file,
        baseline: target.content,
        candidate: after,
        contracts: [academicStyleRewriteContract({
          projectId: input.projectId, runId: input.runId, file, carrier: "file", baseContent: target.content,
          anchors: [...(single?.anchors ?? []), ...group.map((entry) => entry.candidate.paragraph)],
        })],
      });
      const escalations = checkClaimStrengthEscalation({ file, before: target.content, after, relatedEvidence: [] });
      const flips = detectClauseConclusionFlips(target.content, after);
      failure = !verdict.ok
        ? `合并后编辑契约拒绝：${describeEditContractVerdict(verdict)}`
        : escalations.length > 0
          ? `合并后检测到论断强度升级：${escalations.map((finding) => finding.after).join("；").slice(0, 200)}`
          : flips.length > 0
            ? `合并后检测到结论 / 比较方向翻转：${flips.map((flip) => `${flip.before} → ${flip.after}`).join("；").slice(0, 200)}`
            : null;
    }
    for (const entry of group) {
      const semantic = input.verdicts!.get(entry.candidate.id)!;
      items.push(failure === null
        ? { ...entry.item, status: "AUTO_FIXED", history: [...entry.item.history, "AUTO_FIXED"], detail: "重复限定已合并落盘：段内区间约束、整段确定性守卫、编辑契约、强度 / 翻转检测与语义复核均通过", semantic, editContract: { ok: true, contractId: verdict?.contractIds[0] ?? "" } }
        : { ...entry.item, status: "REJECTED", history: [...entry.item.history, "REJECTED"], detail: `${failure}（该目标全部段落合并保持原文）`, semantic, editContract: { ok: verdict?.ok ?? false, detail: failure } });
    }
    if (failure === null && verdict !== null) writes.push({ target, after, verdict, itemIds: group.map((entry) => entry.candidate.id) });
  }
  return { writes, items };
}

export function paragraphCaveatCheckItems(ready: ReadonlyArray<{ candidate: ParagraphCaveatCandidate; merge: ParagraphCaveatMergeProposal }>): ParagraphCaveatCheckItem[] {
  return ready.map(({ candidate, merge }) => ({ id: candidate.id, before: candidate.paragraph, after: merge.after, claim: merge.claim, retainQuote: merge.retainQuote, removeQuotes: merge.removeQuotes }));
}

/**
 * 段落通道预算准入（纯函数）：剩余调用必须覆盖 提案批次 + 1 次复核 +（Final 入口）修订后复审。
 * 无调用上限（remainingCalls 未定义）且未耗尽 → 放行。
 */
export function paragraphCaveatAdmission(input: { candidates: number; remainingCalls?: number; exhausted: boolean; entry: "final" | "draft"; reReview: number }): { ok: boolean; required: number; batches: number } {
  const batches = Math.ceil(input.candidates / PARAGRAPH_CAVEAT_BATCH);
  const required = batches + 1 + (input.entry === "final" ? input.reReview : 0);
  const ok = !input.exhausted && (input.remainingCalls === undefined || input.remainingCalls >= required);
  return { ok, required, batches };
}
