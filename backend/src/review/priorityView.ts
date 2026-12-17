/**
 * Priority View（M15.12 B3）：审阅报告的 top-K 优先 findings 视图。
 *
 * 纯确定性投影——不改 findings 本体、不改 blocking 语义、不删任何 finding：
 * - 去重：同类目下归一化 message 完全相等，或近重复（messageTokens.ts：token Jaccard ≥ 0.8；
 *   含汉字时夹在其中的西文 / 数字 token 必须一致——编号 / 数值 / 方法名不同就是不同意见）
 *   → 折叠（保留 severity 更高者；平级保留 findingId 字典序更小者；折叠数如实登记）；
 * - 排序：severity 权重降序 → 待视觉核查的条目排到同严重度里未标记的条目之后
 *   （文本层审稿对版式 / 渲染的判断未经确认，见 findingEpistemic.ts）→ 类目权重降序
 *   → findingId 升序（全确定性）；
 * - 标记：serious = severity critical/major；meta = source "fullpaper-review"；
 *   visualCheckPending = 待视觉核查；selfDeclaredUnverifiable = 审稿方声明局部无法验证
 *   （只是标签，不让位）；evidenceGap = 模型填写的证据缺口（有才带）。
 *
 * 目的：报告主视图不被几十条低价值 style/一致性小项淹没（M15.11：C1 族均
 * ~72 条 findings、仅 14% 被用于匹配）；top-K 是呈现层，原始 findings 全量保留。
 */

import { assessFindings } from "./findingEpistemic.js";
import { severityRank, type ReviewFinding } from "./finding.js";
import { nearDuplicate, normalizeMessage, tokenizeMessage, type MessageTokenization } from "./messageTokens.js";

/** 类目权重（学术实质 > 事实/一致性 > 引用/视觉 > 风格；同分内确定性排序） */
const CATEGORY_WEIGHT: Record<ReviewFinding["category"], number> = {
  academic: 5,
  fact: 4,
  consistency: 3,
  citation: 2,
  visual: 2,
  style: 1,
};

export const PRIORITY_VIEW_DEFAULT_K = 10;

export interface PriorityViewItem {
  findingId: string;
  severity: ReviewFinding["severity"];
  category: ReviewFinding["category"];
  source: string;
  sectionId?: string;
  message: string;
  serious: boolean;
  meta: boolean;
  /** 待视觉核查：文本层审稿对版式 / 渲染的判断，未经确认（不作为已确认的修改依据） */
  visualCheckPending?: true;
  /** 审稿方自己声明「局部无法验证」：以疑问形式提出，未经核验（只是标签，不让位） */
  selfDeclaredUnverifiable?: true;
  /** 模型填写的证据缺口（全文级 pass 的 finding 才有） */
  evidenceGap?: string;
}

export interface PriorityView {
  k: number;
  items: PriorityViewItem[];
  /** 被折叠的近重复 finding 条数（未进入 top-K 池） */
  dedupCollapsed: number;
  seriousCount: number;
  metaCount: number;
  basis: string;
  /** M15.13 A3：去重池规模与池内 serious/meta 计数（top-K retention 的诚实分母） */
  poolSize: number;
  seriousPoolCount: number;
  metaPoolCount: number;
  /** 去重池里待视觉核查的条数（仍在池内，只是在同严重度内排到后面） */
  visualPendingPoolCount?: number;
}

/**
 * 计算 top-K 优先视图（纯函数）。输入顺序无关（内部确定性排序）。
 * 待视觉核查的条目（见 findingEpistemic.ts）自己在视图里判定——不依赖调用方是否先标注过。
 */
export function buildPriorityView(findings: readonly ReviewFinding[], k: number = PRIORITY_VIEW_DEFAULT_K): PriorityView {
  // 1) 去重池：按（category, 归一化 message）分组后做组内近重复折叠
  const byKey = new Map<string, Array<{ finding: ReviewFinding; normalized: string }>>();
  for (const finding of assessFindings(findings)) {
    const normalized = normalizeMessage(finding.message);
    const key = `${finding.category}::${normalized}`;
    const bucket = byKey.get(key) ?? [];
    bucket.push({ finding, normalized });
    byKey.set(key, bucket);
  }
  // 同 key 内部 = 精确重复 → 保留代表；跨 key 的近重复（Jaccard）在同 category 内判定
  const byCategory = new Map<ReviewFinding["category"], Array<{ finding: ReviewFinding; normalized: string; tokens: MessageTokenization }>>();
  let dedupCollapsed = 0;
  const keep = (entry: { finding: ReviewFinding; normalized: string }) => {
    const list = byCategory.get(entry.finding.category) ?? [];
    list.push({ ...entry, tokens: tokenizeMessage(entry.finding.message) });
    byCategory.set(entry.finding.category, list);
  };
  for (const bucket of byKey.values()) {
    const representative = [...bucket].sort(
      (a, b) =>
        severityRank(b.finding.severity) - severityRank(a.finding.severity) ||
        a.finding.findingId.localeCompare(b.finding.findingId),
    )[0]!;
    dedupCollapsed += bucket.length - 1;
    keep(representative);
  }
  const pool: Array<{ finding: ReviewFinding; tokens: MessageTokenization }> = [];
  for (const list of byCategory.values()) {
    // 类目内近重复折叠：与已保留项近重复 → 折叠（保留代表，不叠加计数）
    for (const entry of list) {
      const duplicateIndex = pool.findIndex(
        (kept) => kept.finding.category === entry.finding.category && nearDuplicate(kept.tokens, entry.tokens),
      );
      if (duplicateIndex === -1) {
        pool.push(entry);
        continue;
      }
      dedupCollapsed += 1;
      // 与精确重复同一口径：一组里保留 severity 更高者，平级保留 findingId 更小者
      const kept = pool[duplicateIndex]!;
      const rank = severityRank(entry.finding.severity) - severityRank(kept.finding.severity);
      if (rank > 0 || (rank === 0 && entry.finding.findingId.localeCompare(kept.finding.findingId) < 0)) {
        pool[duplicateIndex] = entry;
      }
    }
  }
  // 2) 确定性排序 + top-K
  //    待视觉核查的条目只在同一严重度内让位（排到未标记的同类之后）；严重度高的仍在前，条目不丢
  const visualRank = (finding: ReviewFinding): number => (finding.visualCheckPending === true ? 1 : 0);
  pool.sort(
    (a, b) =>
      severityRank(b.finding.severity) - severityRank(a.finding.severity) ||
      visualRank(a.finding) - visualRank(b.finding) ||
      CATEGORY_WEIGHT[b.finding.category] - CATEGORY_WEIGHT[a.finding.category] ||
      a.finding.findingId.localeCompare(b.finding.findingId),
  );
  const items: PriorityViewItem[] = pool.slice(0, Math.max(0, k)).map((entry) => ({
    findingId: entry.finding.findingId,
    severity: entry.finding.severity,
    category: entry.finding.category,
    source: entry.finding.source,
    ...(entry.finding.sectionId !== undefined ? { sectionId: entry.finding.sectionId } : {}),
    message: entry.finding.message,
    serious: entry.finding.severity === "critical" || entry.finding.severity === "major",
    meta: entry.finding.source === "fullpaper-review",
    ...(entry.finding.visualCheckPending === true ? { visualCheckPending: true as const } : {}),
    ...(entry.finding.selfDeclaredUnverifiable === true ? { selfDeclaredUnverifiable: true as const } : {}),
    ...(entry.finding.evidenceGap !== undefined && entry.finding.evidenceGap !== "" ? { evidenceGap: entry.finding.evidenceGap } : {}),
  }));
  return {
    k,
    items,
    dedupCollapsed,
    seriousCount: items.filter((item) => item.serious).length,
    metaCount: items.filter((item) => item.meta).length,
    basis:
      "deterministic severity+category scoring; exact/semantic(Jaccard>=0.8) dedup within category keeping the highest severity; cjk-text near-duplicates also require identical latin/number tokens; visual-check-pending items after unflagged peers of the same severity",
    poolSize: pool.length,
    seriousPoolCount: pool.filter(
      (entry) => entry.finding.severity === "critical" || entry.finding.severity === "major",
    ).length,
    metaPoolCount: pool.filter((entry) => entry.finding.source === "fullpaper-review").length,
    visualPendingPoolCount: pool.filter((entry) => entry.finding.visualCheckPending === true).length,
  };
}
