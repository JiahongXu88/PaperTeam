/**
 * 确定性 finding grounding（PDF 文档；零模型，在分章节 findings 进入聚合报告处接线）。
 *
 * 纪律：
 * - 只加标签、不改事实：原始 page / claimText 永不改写；grounding 另存定位结果
 *   （claimText 在 chunk 文本中的 exact / fuzzy / not-located / section-level，
 *   偏移经 chunk.units 映射到真实页码；无 units 的旧产物退回 chunk 页范围）；
 * - 版面残留嫌疑（引文 = 被移除的页眉 / 页脚片段，或被页眉重复到别处的章节标题）只打标签、绝不删除；
 * - 同根因重复聚类：归一化 claim + message 的 token Jaccard ≥ 0.8 且同章节 / 相邻页 → 同一簇
 *   （duplicateOf 指向簇内最早的一条）；每一条 finding 都保留，不合并不同问题，不按严重度过滤。
 */

import { compactText, locateQuote, type LocatedSpan } from "../review/claimAuditText.js";
import type { FindingArtifactSuspectReason, FindingGrounding, ReviewFinding } from "../review/finding.js";
import type { PaperChunk, PaperDocument } from "./types.js";

export type {
  FindingArtifactSuspectReason as ArtifactSuspectReason,
  FindingGrounding,
  FindingGroundingLocation,
  FindingGroundingPageSource,
} from "../review/finding.js";

export interface FindingCluster {
  clusterId: string;
  rootFindingId: string;
  memberFindingIds: string[];
}

export interface GroundFindingsResult {
  findings: ReviewFinding[];
  clusters: FindingCluster[];
}

/** 引文逐字定位的最小 compact 长度（比 claimAudit 的 8 略宽：短引文如「表 1 …」仍可精确定位） */
const EXACT_MIN_CHARS = 6;
/** fuzzy 定位：引文归一后的最短长度 + 依次尝试的窗口长度（前缀 / 后缀优先，再滑动） */
const FUZZY_MIN_CLAIM_CHARS = 16;
const FUZZY_WINDOW_SIZES = [32, 24, 16] as const;
const FUZZY_SLIDE_STEP = 8;
/** 页眉 / 页脚片段比对的最小 compact 长度 */
const MIN_REMOVED_FRAGMENT = 6;
/** 「标题被页眉重复」判定的最短标题（compact 字符数；更短的标题太常见，不判） */
const MIN_TITLE_LENGTH = 4;
/** 同根因判定：token Jaccard 阈值（与 priorityView 的近重复口径一致） */
const NEAR_DUP_JACCARD = 0.8;

type GroundingDocument = Pick<PaperDocument, "chunks" | "sections"> & {
  layout?: Pick<NonNullable<PaperDocument["layout"]>, "removed">;
};

interface LocatedClaim {
  chunk: PaperChunk;
  span: LocatedSpan;
  location: "exact" | "fuzzy";
  matchedChars: number;
}

function pagesForSpan(chunk: PaperChunk, start: number, end: number): { pages: number[]; pageSource: FindingGrounding["pageSource"] } {
  const units = chunk.units ?? [];
  if (units.length > 0) {
    const pages: number[] = [];
    for (const unit of units) {
      if (unit.end <= start) {
        continue;
      }
      if (unit.start >= end) {
        break;
      }
      if (!pages.includes(unit.page)) {
        pages.push(unit.page);
      }
    }
    if (pages.length > 0) {
      return { pages, pageSource: "unit" };
    }
  }
  if (chunk.pageStart === chunk.pageEnd) {
    return { pages: [chunk.pageStart], pageSource: "chunk-range" };
  }
  const pages: number[] = [];
  for (let page = chunk.pageStart; page <= chunk.pageEnd; page += 1) {
    pages.push(page);
  }
  return { pages, pageSource: "chunk-range" };
}

/** 候选 chunk：chunkId → sectionId → page（按文档顺序） */
function candidateChunks(finding: ReviewFinding, document: GroundingDocument): PaperChunk[] {
  if (finding.chunkId !== undefined) {
    const byId = document.chunks.find((chunk) => chunk.chunkId === finding.chunkId);
    if (byId !== undefined) {
      return [byId];
    }
  }
  if (finding.sectionId !== undefined) {
    const bySection = document.chunks.filter((chunk) => chunk.sectionId === finding.sectionId);
    if (bySection.length > 0) {
      return bySection;
    }
  }
  if (finding.page !== undefined) {
    const byPage = document.chunks.filter((chunk) => finding.page! >= chunk.pageStart && finding.page! <= chunk.pageEnd);
    if (byPage.length > 0) {
      return byPage;
    }
  }
  return [];
}

function locateClaimInChunk(chunk: PaperChunk, claimText: string): LocatedClaim | undefined {
  const exact = locateQuote(chunk.text, claimText, EXACT_MIN_CHARS);
  if (exact !== null) {
    return { chunk, span: exact, location: "exact", matchedChars: compactText(claimText).length };
  }
  const compact = compactText(claimText);
  if (compact.length < FUZZY_MIN_CLAIM_CHARS) {
    return undefined;
  }
  // 容错定位：模型改写 / 截长了引文时，用引文的前缀 / 后缀 / 滑动窗口找最可能的原句
  const windows: string[] = [];
  for (const size of FUZZY_WINDOW_SIZES) {
    if (compact.length <= size) {
      continue;
    }
    windows.push(compact.slice(0, size), compact.slice(-size));
  }
  if (compact.length > 2 * FUZZY_WINDOW_SIZES[1]) {
    for (let at = FUZZY_WINDOW_SIZES[1]; at + FUZZY_WINDOW_SIZES[1] < compact.length; at += FUZZY_SLIDE_STEP) {
      windows.push(compact.slice(at, at + FUZZY_WINDOW_SIZES[1]));
    }
  }
  const seen = new Set<string>();
  for (const window of windows) {
    if (window.length < FUZZY_MIN_CLAIM_CHARS || seen.has(window)) {
      continue;
    }
    seen.add(window);
    const hit = locateQuote(chunk.text, window, FUZZY_MIN_CLAIM_CHARS);
    if (hit !== null) {
      return { chunk, span: hit, location: "fuzzy", matchedChars: window.length };
    }
  }
  return undefined;
}

function locateClaim(chunks: PaperChunk[], claimText: string): LocatedClaim | undefined {
  for (const chunk of chunks) {
    const located = locateClaimInChunk(chunk, claimText);
    if (located !== undefined) {
      return located;
    }
  }
  return undefined;
}

function detectArtifact(
  finding: ReviewFinding,
  claimText: string,
  located: LocatedClaim | undefined,
  document: GroundingDocument,
): { reason: FindingArtifactSuspectReason; detail: string } | undefined {
  const claimCompact = compactText(claimText);
  if (claimCompact === "") {
    return undefined;
  }
  // 被移除的页眉 / 页脚片段按定义不在正文里——引文与片段相符时 claimText 往往定位不到，
  // 所以这条规则不依赖 located（model 引用的可能正是被版面分析移除的那一行）
  for (const entry of document.layout?.removed ?? []) {
    const fragment = compactText(entry.text);
    if (fragment.length < MIN_REMOVED_FRAGMENT) {
      continue;
    }
    if (claimCompact.includes(fragment) || (claimCompact.length >= MIN_REMOVED_FRAGMENT && fragment.includes(claimCompact))) {
      return {
        reason: entry.kind === "header" ? "removed-header" : "removed-footer",
        detail: `${entry.kind} p${entry.page}：「${entry.text}」`,
      };
    }
  }
  // 标题被页眉重复：引文 = 某章节标题（太短的标题如「结论」太常见，不判），而 finding 锚在别的章节，
  // 或在本节非首个 chunk / 多次出现 → 疑为页眉残留（只打标签）
  const titled = document.sections.find((section) => section.title.trim() !== "" && compactText(section.title) === claimCompact);
  if (titled === undefined || claimCompact.length < MIN_TITLE_LENGTH) {
    return undefined;
  }
  const findingSection = finding.sectionId ?? located?.chunk.sectionId;
  if (findingSection !== undefined && findingSection !== titled.sectionId) {
    return {
      reason: "duplicated-section-title",
      detail: `章节「${titled.title}」（${titled.sectionId}）的标题出现在 ${findingSection} 的文本中（疑为页眉残留）`,
    };
  }
  if (located === undefined) {
    return undefined;
  }
  const sameSection = located.chunk.sectionId === titled.sectionId;
  const firstChunk = document.chunks.find((chunk) => chunk.sectionId === titled.sectionId);
  const inFirstChunk = firstChunk !== undefined && firstChunk.chunkId === located.chunk.chunkId;
  if (!sameSection || !inFirstChunk || located.span.occurrences > 1) {
    return {
      reason: "duplicated-section-title",
      detail: sameSection
        ? `章节「${titled.title}」（${titled.sectionId}）的标题在本节文本中出现 ${located.span.occurrences} 次（疑为页眉重复）`
        : `章节「${titled.title}」（${titled.sectionId}）的标题出现在 ${located.chunk.sectionId} 的文本中（疑为页眉残留）`,
    };
  }
  return undefined;
}

// ---- 同根因重复聚类 ----

function normalizeForCluster(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter((token) => token.length > 0));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  return intersection / (a.size + b.size - intersection);
}

/** 锚页：定位到的页码优先，否则模型自报页码 */
function anchorPages(finding: ReviewFinding): number[] {
  const located = finding.grounding?.pages ?? [];
  return located.length > 0 ? located : finding.page !== undefined ? [finding.page] : [];
}

/** 同章节，或页码相邻（任一对页码相差 ≤ 1） */
function coLocated(a: ReviewFinding, b: ReviewFinding): boolean {
  if (a.sectionId !== undefined && a.sectionId === b.sectionId) {
    return true;
  }
  const pagesA = anchorPages(a);
  const pagesB = anchorPages(b);
  return pagesA.some((pa) => pagesB.some((pb) => Math.abs(pa - pb) <= 1));
}

function clusterDuplicateFindings(findings: ReviewFinding[]): GroundFindingsResult {
  const clusters: Array<{ root: ReviewFinding; members: ReviewFinding[] }> = [];
  const ownerOf = new Map<string, number>();
  const tokensCache = new Map<ReviewFinding, Set<string>>();
  const tokensOf = (finding: ReviewFinding): Set<string> => {
    let tokens = tokensCache.get(finding);
    if (tokens === undefined) {
      tokens = tokenSet(normalizeForCluster(`${finding.claimText ?? ""} ${finding.message}`));
      tokensCache.set(finding, tokens);
    }
    return tokens;
  };
  for (const finding of findings) {
    const tokens = tokensOf(finding);
    const joined =
      tokens.size > 0
        ? clusters.findIndex((cluster) =>
            cluster.members.some((member) => coLocated(member, finding) && jaccard(tokensOf(member), tokens) >= NEAR_DUP_JACCARD),
          )
        : -1;
    if (joined === -1) {
      clusters.push({ root: finding, members: [finding] });
      ownerOf.set(finding.findingId, clusters.length - 1);
    } else {
      clusters[joined]!.members.push(finding);
      ownerOf.set(finding.findingId, joined);
    }
  }
  const multi = clusters.filter((cluster) => cluster.members.length > 1);
  const grounded = findings.map((finding) => {
    const cluster = clusters[ownerOf.get(finding.findingId) ?? -1];
    if (cluster === undefined || cluster.members.length === 1) {
      return finding;
    }
    const isRoot = cluster.root.findingId === finding.findingId;
    return {
      ...finding,
      clusterId: `cluster-${cluster.root.findingId}`,
      ...(isRoot ? { clusterSize: cluster.members.length } : { duplicateOf: cluster.root.findingId }),
    };
  });
  return {
    findings: grounded,
    clusters: multi.map((cluster) => ({
      clusterId: `cluster-${cluster.root.findingId}`,
      rootFindingId: cluster.root.findingId,
      memberFindingIds: cluster.members.slice(1).map((member) => member.findingId),
    })),
  };
}

/**
 * 给每条 finding 打确定性 grounding 标签并做同根因聚类（纯函数：不修改输入对象）。
 * document 为 null（旧产物不可用）时只按自报页码聚类，不抛错。
 */
function ground(
  findings: readonly ReviewFinding[],
  document: GroundingDocument | null,
): GroundFindingsResult {
  const located = findings.map((finding): ReviewFinding => {
    const hasAnchor = finding.chunkId !== undefined || finding.sectionId !== undefined || finding.page !== undefined;
    if (!hasAnchor) {
      return finding;
    }
    const reported = finding.page !== undefined ? { reportedPage: finding.page } : {};
    const claimText = finding.claimText?.trim() ?? "";
    if (claimText === "") {
      return {
        ...finding,
        grounding: { quoteLocated: false, pages: [], ...reported, location: "section-level", pageSource: "none", pageCorrected: false } satisfies FindingGrounding,
      };
    }
    const hit = document !== null ? locateClaim(candidateChunks(finding, document), claimText) : undefined;
    let grounding: FindingGrounding;
    if (hit === undefined) {
      // 未定位：不编造页码（自报页码原样留在 reportedPage）
      grounding = { quoteLocated: false, pages: [], ...reported, location: "not-located", pageSource: "none", pageCorrected: false };
    } else {
      const { pages, pageSource } = pagesForSpan(hit.chunk, hit.span.start, hit.span.end);
      grounding = {
        quoteLocated: true,
        pages,
        ...reported,
        location: hit.location,
        pageSource,
        pageCorrected: finding.page !== undefined && pages.length > 0 && !pages.includes(finding.page),
        chunkId: hit.chunk.chunkId,
        ...(hit.location === "fuzzy" ? { matchedChars: hit.matchedChars } : {}),
      };
    }
    const artifact = document !== null ? detectArtifact(finding, claimText, hit, document) : undefined;
    return {
      ...finding,
      grounding,
      ...(artifact !== undefined ? { artifactSuspect: true, artifactSuspectReason: artifact.reason, artifactSuspectDetail: artifact.detail } : {}),
    };
  });
  return clusterDuplicateFindings(located);
}

export function groundFindings(findings: readonly ReviewFinding[], document: GroundingDocument | null, options: { withClusters: true }): GroundFindingsResult;
export function groundFindings(findings: readonly ReviewFinding[], document: GroundingDocument | null, options?: { withClusters?: false }): ReviewFinding[];
export function groundFindings(
  findings: readonly ReviewFinding[],
  document: GroundingDocument | null,
  options: { withClusters?: boolean } = {},
): ReviewFinding[] | GroundFindingsResult {
  const result = ground(findings, document);
  return options.withClusters === true ? result : result.findings;
}
