/**
 * Atomic Claim 拆解 + Citation Group 绑定规划（v4 语义核验的前置步骤）。
 *
 * 旧模型把「整个句子」绑定到句中每一条引用（sentence × reference 笛卡尔积），
 * 复合句（如 "RNN、LSTM [13]、GRU [7] 已被确立为 sequence modeling 的 SOTA，
 * 广泛用于 machine translation [35, 2, 5]"）会被逐篇要求支撑全部命题——
 * 明显的错误验证模型。新模型：
 *
 *   Sentence → Atomic Claims（原子论断，可独立判断真假的单一命题）
 *            → 每条原子论断绑定其 citation groups（引用组，共同支撑）
 *            → (atomic claim × citation group) 一条核验记录
 *
 * 拆解分两条路径：
 *   model    结构化模型拆解（bounded：仅复合句触发、批量调用、有版本缓存）；
 *            每句独立容错——解析失败的句子单独走 fallback，不拖垮整批
 *   fallback 确定性兜底：简单句 / 句末标记支撑整句 → 整句作为单条论断绑定该标记；
 *            其余情况（拆解不可用、句内多个引用组、句中标记的复合句）归属不清——
 *            每个引用组保留为一条「未定」论断（带出处整句），不作实质判断
 *
 * 硬纪律：拆解只做「句子 → 命题」的重组，不得引入原文没有的信息；
 * 绑定按标记位置（紧跟子论断的标记支撑该子论断），不猜。
 *
 * v3（绑定正确性）：
 *   - 标记在句子里按位置标注；找不到位置的标记不再被追加到句尾；
 *   - 模型给的绑定按原文位置校验：只保留落在该论断原文片段附近的标记（只剔除、不扩张）；
 *     无法在原句中定位的论断不保留任何绑定；
 *   - 取消「组覆盖兜底」：没有被任何论断绑定的引用组不再被强行补绑给别的论断，
 *     而是保留为「未定」（claimIndex=0），由语义层给出与证据不足相区分的结构化状态。
 */

import { sha256Hex } from "../util/hash.js";
import type { CitationCallout, ClaimBinding, ReferenceEntry } from "./integrity.js";

/** 拆解算法版本（进缓存指纹：规则变化后旧拆解自动失效） */
export const CLAIM_DECOMPOSITION_VERSION = 3;

/** 批量拆解：一次模型调用处理的句子数上限（prompt 体量控制） */
export const DECOMPOSITION_BATCH_SIZE = 8;

/** 单句长度上限（超长截断，防 PDF 解析事故撑爆 prompt） */
const SENTENCE_MAX_CHARS = 800;

/** 原子论断文本长度上限 */
const CLAIM_MAX_CHARS = 400;

/** 位置校验用的字符 n-gram 长度 */
const ANCHOR_NGRAM = 4;

/** 论断的 n-gram 至少这个比例能在原句里找到，才算「来自这句话」 */
const ANCHOR_MIN_COVERAGE = 0.35;

/** 原句骨架里，论断原文片段的首 / 尾必须各有一对相邻的匹配（排除孤立的一次偶然重合） */
const ANCHOR_NEIGHBOR_RADIUS = 12;

/** 标记在论断原文片段之前 / 之后多远以内仍算「紧跟该论断」 */
const ANCHOR_LEAD_SLACK = 3;
const ANCHOR_TAIL_SLACK = 12;

/** 句末标记：标记之后到句末只剩收尾符号 */
const SENTENCE_TAIL = /^[\s。．.，,、；;！!？?）)"」』】]*$/u;
const SENTENCE_TAIL_MAX = 4;

/** 原句骨架里占住标记位置的占位符（一个字符；论断文本里不会出现） */
const MARKER_PLACEHOLDER = "\u0001";

/**
 * 一个句子（可能含多个 citation group）的 callout 集合。
 * 同一句子里每个方括号标记 = 一个 group（[13] / [7] / [35, 2, 5] 三个组）。
 */
export interface SentenceCalloutGroup {
  /** 稳定 key（chunk + 句子位置 / 指纹；持久化缓存 id 用） */
  sentenceKey: string;
  sentence: string;
  chunkId: string;
  sectionId: string;
  page: number;
  /** 句内 citation group（callout 原样），保持出现顺序 */
  groups: CitationCallout[];
}

/** 一条原子论断（拆解产物） */
export interface AtomicClaimDraft {
  /** 句内序号（1 起；0 = 未定论断——引用组归属不清，claimText 是出处整句） */
  claimIndex: number;
  /** 原子论断文本（无引用标记） */
  claimText: string;
  /** 绑定的 citation group（citationId 列表；空 = 该论断不需要引用支撑，如预告性/组织性表述） */
  citationIds: string[];
  /** 模型给的绑定里被原文位置校验剔除的标记 */
  rejectedCitationIds?: string[];
  /** unresolved = 归属不清（拆解规划生成，未确定该引用组支撑哪条论断） */
  binding?: ClaimBinding["method"];
}

/** fallback 计划的绑定方式：sentence = 整句绑定；unresolved = 每个引用组一条未定论断 */
export type FallbackBinding = "sentence" | "unresolved";

/** 一个句子的拆解规划 */
export interface SentenceClaimPlan {
  sentenceKey: string;
  /** model = 结构化拆解；fallback = 确定性兜底 */
  method: "model" | "fallback";
  claims: AtomicClaimDraft[];
  /** 规划时的拆解版本（缓存复用判据） */
  decompositionVersion: number;
  /** fallback 计划的绑定方式（v3 起） */
  fallbackBinding?: FallbackBinding;
}

/** callout 的原始标记文本（v3 起提取器写入；旧记录按 relation labels 重建） */
export function calloutRawText(callout: CitationCallout): string {
  if (callout.rawText !== undefined && callout.rawText !== "") {
    return callout.rawText;
  }
  const labels = callout.references.map((relation) => relation.label).join(", ");
  return callout.style === "numeric" ? `[${labels}]` : `(${labels})`;
}

/**
 * callout 按句子归组。新提取结果带原文位置：同一 chunk 里句子位置相同的 callout 属于
 * 同一句（同一句话重复出现不合并）；旧结果按句子文本归组（同句的标记句子文本相同）。
 */
export function groupCalloutsBySentence(callouts: CitationCallout[]): SentenceCalloutGroup[] {
  const byKey = new Map<string, SentenceCalloutGroup>();
  for (const callout of callouts) {
    const sentence = callout.sentence.replace(/\s+/g, " ").trim();
    if (sentence === "") {
      continue;
    }
    const located = callout.sentenceStart !== undefined && callout.sentenceEnd !== undefined;
    const key = `${callout.chunkId}::${located ? `@${callout.sentenceStart}:${callout.sentenceEnd}` : sentence}`;
    let group = byKey.get(key);
    if (group === undefined) {
      group = {
        sentenceKey: `S${sha256Hex(key).slice(0, 24)}`,
        sentence,
        chunkId: callout.chunkId,
        sectionId: callout.sectionId,
        page: callout.page,
        groups: [],
      };
      byKey.set(key, group);
    }
    if (!group.groups.some((existing) => existing.citationId === callout.citationId)) {
      group.groups.push(callout);
    }
  }
  return [...byKey.values()];
}

interface MarkerSpan {
  start: number;
  end: number;
}

/**
 * 每个标记在组句子里的位置（折叠空白后的下标；找不到位置的标记不出现在结果里）。
 * 新提取结果带 markerOffset，逐一核对；旧结果按出现顺序顺次查找（同一编号重复出现时各就其位）。
 */
function markerPositions(group: SentenceCalloutGroup): Map<string, MarkerSpan> {
  const positions = new Map<string, MarkerSpan>();
  let cursor = 0;
  for (const callout of group.groups) {
    const raw = calloutRawText(callout);
    if (callout.markerOffset !== undefined && group.sentence.startsWith(raw, callout.markerOffset)) {
      positions.set(callout.citationId, { start: callout.markerOffset, end: callout.markerOffset + raw.length });
      continue;
    }
    const at = group.sentence.indexOf(raw, cursor);
    if (at >= 0) {
      positions.set(callout.citationId, { start: at, end: at + raw.length });
      cursor = at + raw.length;
    }
  }
  return positions;
}

/** 组内标记按出现顺序（找不到位置的排在最后） */
function orderedMarkers(group: SentenceCalloutGroup): Array<{ callout: CitationCallout; at?: MarkerSpan }> {
  const positions = markerPositions(group);
  return group.groups
    .map((callout) => ({ callout, at: positions.get(callout.citationId) }))
    .sort((left, right) => (left.at?.start ?? Number.MAX_SAFE_INTEGER) - (right.at?.start ?? Number.MAX_SAFE_INTEGER));
}

/**
 * 是否需要结构化拆解（确定性触发条件，控制模型成本）：
 * 句内有多个 citation group、或句子是复合句（长 / 含从句连接词 / 冒号）。
 * 单 group 的短简单句本身就是原子论断——直接 fallback，零模型调用。
 */
export function needsDecomposition(sentence: string, groupCount: number): boolean {
  if (groupCount >= 2) {
    return true;
  }
  const compact = sentence.replace(/\s+/g, " ").trim();
  if (compact.length >= 160) {
    return true;
  }
  // 复合句信号：分号 / 冒号 / 并列或转折连接词（中英）。
  // 句子按句末标点切分后自带收尾符号：句末的分号 / 句号不是复合句信号（整句只有一个分句）
  const body = compact.replace(/[。！？；;．.!?]+[\s"”’」』）)]*$/u, "").trimEnd();
  return /;\s|:\s|\b(?:and|while|whereas|but|however|moreover)\b\s|，并且|，而|，但|；|：/.test(
    body,
  );
}

/** 引用标记按位置替换为无歧义 token：⟦CT003⟧（模型绑定引用组用）。找不到位置的标记不追加 */
export function tagMarkers(group: SentenceCalloutGroup): string {
  let text = group.sentence;
  let shift = 0;
  for (const { callout, at } of orderedMarkers(group)) {
    if (at === undefined) {
      continue;
    }
    const raw = calloutRawText(callout);
    const start = at.start + shift;
    if (!text.startsWith(raw, start)) {
      continue; // 与前一个标记重叠：不重复替换
    }
    const token = `⟦${callout.citationId}⟧`;
    text = `${text.slice(0, start)}${token}${text.slice(start + raw.length)}`;
    shift += token.length - raw.length;
  }
  return text;
}

/** 清洗论断文本：去 marker token / 数字标记 / 行首 PDF 残留（arXiv 戳、英文章节号），压空白 */
export function cleanClaimText(text: string): string {
  let out = text
    .replace(/⟦[A-Za-z0-9_-]+⟧/g, "")
    .replace(/\[\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\]/g, "")
    // 行首残留：arXiv 水印尾巴（如 "CL] 2 Aug 2023"）与英文章节编号（如 "1 Introduction"）。
    // 编号后面必须是拉丁大写字母——「20 段视频…」这样以数量开头的论断原样保留
    .replace(/^\s*[A-Za-z]{1,4}\]\s*\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}\s+/, "")
    .replace(/^\s*\d{1,2}(?:\.\d{1,2})*\s+(?=[A-Z])/, "")
    .replace(/\s+/g, " ")
    // 去标记后遗留的悬空标点间距（"strong ." → "strong."）
    .replace(/\s+([.,;:!?%)])/g, "$1")
    .replace(/\(\s+/g, "(")
    .trim();
  if (out.length > CLAIM_MAX_CHARS) {
    out = out.slice(0, CLAIM_MAX_CHARS).trim();
  }
  return out;
}

/**
 * 拆解不可用时的确定性绑定方式。
 *   句内只有一个标记，且是简单句，或标记在句末（句末标记支撑整句）→ 整句绑定；
 *   其余 → 归属不清（未定）。
 */
export function fallbackBindingFor(group: SentenceCalloutGroup): FallbackBinding {
  if (group.groups.length !== 1) {
    return "unresolved";
  }
  if (!needsDecomposition(group.sentence, 1)) {
    return "sentence";
  }
  const at = markerPositions(group).get(group.groups[0]!.citationId);
  if (at === undefined) {
    return "unresolved";
  }
  const tail = group.sentence.slice(at.end).trim();
  if (tail.length > SENTENCE_TAIL_MAX || !SENTENCE_TAIL.test(tail)) {
    return "unresolved";
  }
  // 整句超出论断长度上限时会被截断，截掉的尾部可能正是标记所在 → 不假装整句绑定成立
  return cleanClaimText(group.sentence).length >= CLAIM_MAX_CHARS ? "unresolved" : "sentence";
}

/** 确定性兜底规划；绑定方式缺省按 fallbackBindingFor 判定 */
export function fallbackPlan(group: SentenceCalloutGroup, binding: FallbackBinding = fallbackBindingFor(group)): SentenceClaimPlan {
  if (binding === "unresolved") {
    const claimText = cleanClaimText(group.sentence);
    return {
      sentenceKey: group.sentenceKey,
      method: "fallback",
      decompositionVersion: CLAIM_DECOMPOSITION_VERSION,
      fallbackBinding: "unresolved",
      claims: group.groups.map((callout) => ({
        claimIndex: 0,
        claimText,
        citationIds: [callout.citationId],
        binding: "unresolved" as const,
      })),
    };
  }
  return {
    sentenceKey: group.sentenceKey,
    method: "fallback",
    decompositionVersion: CLAIM_DECOMPOSITION_VERSION,
    fallbackBinding: "sentence",
    claims: [
      {
        claimIndex: 1,
        claimText: cleanClaimText(group.sentence),
        citationIds: group.groups.map((callout) => callout.citationId),
      },
    ],
  };
}

/** 批量拆解 prompt（一次调用处理 ≤ DECOMPOSITION_BATCH_SIZE 句） */
export function buildDecompositionPrompt(batch: SentenceCalloutGroup[]): string {
  const sentenceBlocks = batch
    .map((group) => {
      const groupList = group.groups.map((callout) => calloutRawText(callout)).join(" ");
      return `[${group.sentenceKey}]\n标记说明：${groupList}\n句子：${tagMarkers(group).slice(0, SENTENCE_MAX_CHARS)}`
    })
    .join("\n\n");
  return [
    "你是论文论断拆解器。把下面带引用标记（形如 ⟦CT003⟧）的句子拆成原子论断（atomic claims），并标注每条论断由哪些引用标记支撑。",
    "",
    "规则：",
    "1. 每条原子论断 = 一个可独立判断真假的单一命题；复合句（多个主语/多个谓语/多个并列成分）必须拆开；",
    "2. 忠于原文：只重组句内已有信息，不得添加、推断或改写含义；",
    "3. 拆分共享成分时要补全主语/谓语（如 “LSTM 与 GRU 已被确立为 SOTA” 拆成 “LSTM 已被确立为 SOTA” 和 “GRU 已被确立为 SOTA”），使每条论断独立可读；",
    "4. 绑定：引用标记支撑它紧邻（其后或其前）的子论断；一条论断可绑定多个标记。只有标记确实支撑某论断时才绑定——**预告性 / 组织性表述**（如「下文将描述 X」「第 3 节介绍 Y」「如前所述」）是作者对文章结构的自述，不是需要引用支撑的论断，不要为它们绑定标记（markers 留空数组）；",
    "5. 需要引用支撑的论断却没有任何可绑定标记时（标记语义归属不明），markers 也留空数组，不要猜测；",
    "6. 论断文本不包含 ⟦…⟧ 标记和 [数字] 引用编号；",
    "7. 每句最多拆 6 条论断；简单句保持 1 条即可，不要为拆而拆；整句都是预告性 / 组织性表述（没有任何需要引用支撑的命题）时 claims 返回空数组。",
    "",
    "只输出一个 JSON 对象（无围栏）：",
    '{"sentences":[{"id":"S…","claims":[{"text":"原子论断","markers":["CT003"]}]}]}',
    "",
    sentenceBlocks,
  ].join("\n");
}

/** 只留字母、数字与汉字（小写），并保留标记占位符——位置校验用的骨架 */
function anchorSkeleton(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\u0001]+/gu, "");
}

interface SentenceAnchorIndex {
  /** 原句骨架：标记位置换成占位符 */
  skeleton: string;
  /** 每个标记的占位符在骨架里的下标（找不到位置的标记不在其中） */
  markerAt: Map<string, number>;
}

function sentenceAnchorIndex(group: SentenceCalloutGroup): SentenceAnchorIndex {
  const markerAt = new Map<string, number>();
  let skeleton = "";
  let cursor = 0;
  for (const { callout, at } of orderedMarkers(group)) {
    if (at === undefined) {
      continue;
    }
    skeleton += anchorSkeleton(group.sentence.slice(cursor, at.start));
    markerAt.set(callout.citationId, skeleton.length);
    skeleton += MARKER_PLACEHOLDER;
    cursor = at.end;
  }
  skeleton += anchorSkeleton(group.sentence.slice(cursor));
  return { skeleton, markerAt };
}

/**
 * 论断在原句里的原文片段 [start, end)（骨架下标）。
 * 取论断 n-gram 在原句中首、末两个匹配位置；两端都必须有一对相邻的匹配
 * （排除孤立的一次偶然重合）。论断的 n-gram 能在原句里找到的比例太低
 * （模型自行改写）→ 无法定位。
 */
function anchorSpan(claimText: string, index: SentenceAnchorIndex): { start: number; end: number } | null {
  const claim = anchorSkeleton(claimText);
  if (claim.length < ANCHOR_NGRAM) {
    return null;
  }
  const positions: number[] = [];
  let total = 0;
  for (let at = 0; at + ANCHOR_NGRAM <= claim.length; at += 1) {
    total += 1;
    const found = index.skeleton.indexOf(claim.slice(at, at + ANCHOR_NGRAM));
    if (found >= 0) {
      positions.push(found);
    }
  }
  if (positions.length / total < ANCHOR_MIN_COVERAGE) {
    return null;
  }
  positions.sort((left, right) => left - right);
  let start = -1;
  for (let at = 0; at + 1 < positions.length; at += 1) {
    if (positions[at + 1]! - positions[at]! <= ANCHOR_NEIGHBOR_RADIUS) {
      start = positions[at]!;
      break;
    }
  }
  if (start < 0) {
    return null;
  }
  for (let at = positions.length - 1; at > 0; at -= 1) {
    if (positions[at]! - positions[at - 1]! <= ANCHOR_NEIGHBOR_RADIUS) {
      return { start, end: positions[at]! + ANCHOR_NGRAM };
    }
  }
  return null;
}

/**
 * 拆解输出解析：单句解析失败返回 null（该句走 fallback，不拖垮整批）。
 * claims 为空数组 = 模型判定整句没有需要引用支撑的命题（预告性/组织性
 * 表述）——合法结果（该句零记录），不等于解析失败。
 *
 * v3：模型给的 markers 按原文位置校验——只保留落在该论断原文片段附近的标记。
 * 只剔除、不扩张：模型没有绑定的标记不会被加进来（未被任何论断绑定的引用组
 * 由 planFromModelOutput 保留为未定）。
 */
export function parseDecompositionSentence(
  raw: unknown,
  group: SentenceCalloutGroup,
): AtomicClaimDraft[] | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const claimsRaw = (raw as { claims?: unknown }).claims;
  if (!Array.isArray(claimsRaw)) {
    return null;
  }
  if (claimsRaw.length === 0) {
    return []; // 整句预告性 / 组织性表述：无需要引用支撑的论断
  }
  if (claimsRaw.length > 6) {
    return null;
  }
  const validIds = new Set(group.groups.map((callout) => callout.citationId));
  const index = sentenceAnchorIndex(group);
  const claims: AtomicClaimDraft[] = [];
  for (const item of claimsRaw) {
    if (typeof item !== "object" || item === null) {
      return null;
    }
    const text = cleanClaimText(String((item as { text?: unknown }).text ?? ""));
    if (text.length < 8) {
      return null; // 过短 = 拆解产物不可用（整句作废走 fallback，不用残片）
    }
    const markersRaw = (item as { markers?: unknown }).markers;
    const markers = Array.isArray(markersRaw)
      ? [...new Set(markersRaw.map(String).filter((id) => validIds.has(id)))]
      : [];
    // 空绑定 = 模型判定该论断不需要引用支撑（预告性表述 / 归属不明）——
    // 保持为空，不强制继承句内标记（那会把结构自述错当被引论断核验）
    const span = markers.length > 0 ? anchorSpan(text, index) : null;
    const kept: string[] = [];
    const rejected: string[] = [];
    for (const citationId of markers) {
      const at = index.markerAt.get(citationId);
      // 找不到位置的标记（没出现在模型看到的句子里）与离论断原文片段很远的标记都不采信
      const within =
        span !== null && at !== undefined && at >= span.start - ANCHOR_LEAD_SLACK && at <= span.end + ANCHOR_TAIL_SLACK;
      (within ? kept : rejected).push(citationId);
    }
    claims.push({
      claimIndex: claims.length + 1,
      claimText: text,
      citationIds: kept,
      ...(rejected.length > 0 ? { rejectedCitationIds: rejected } : {}),
    });
  }
  return claims;
}

/**
 * 模型拆解结果按句子组装成 plan（id 不匹配 / 缺失的句子由调用方走 fallback）。
 * 句内有引用组没有被任何论断绑定（模型没有给出站得住的归属）→ 每组补一条未定论断
 * （claimIndex=0、出处整句），不补绑给别的论断。模型判定整句无需引用支撑
 * （claims 为空）时仍然零记录。
 */
export function planFromModelOutput(
  group: SentenceCalloutGroup,
  claims: AtomicClaimDraft[],
): SentenceClaimPlan {
  const bound = new Set(claims.flatMap((claim) => claim.citationIds));
  const unresolved = claims.length === 0
    ? []
    : group.groups
        .filter((callout) => !bound.has(callout.citationId))
        .map((callout) => ({
          claimIndex: 0,
          claimText: cleanClaimText(group.sentence),
          citationIds: [callout.citationId],
          binding: "unresolved" as const,
        }));
  return {
    sentenceKey: group.sentenceKey,
    method: "model",
    decompositionVersion: CLAIM_DECOMPOSITION_VERSION,
    claims: [...claims, ...unresolved],
  };
}

/** 供规划层判断：句内是否存在任何「可判证据」的引用组（决定是否值得拆解） */
export function sentenceHasJudgeableGroup(
  group: SentenceCalloutGroup,
  references: ReferenceEntry[],
  hasEvidence: (referenceId: string) => boolean,
): boolean {
  const referenceIds = new Set(references.map((reference) => reference.referenceId));
  return group.groups.some((callout) =>
    callout.references.some(
      (relation) =>
        relation.status === "resolved" &&
        relation.referenceId !== undefined &&
        referenceIds.has(relation.referenceId) &&
        hasEvidence(relation.referenceId),
    ),
  );
}
