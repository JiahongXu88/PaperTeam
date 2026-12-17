/**
 * 题名的语言维度（v6）：书目的「实体身份」与「题名字段是否一致」是两件事。
 *
 * 中文期刊在 Crossref 等权威源里常以英文译名著录，条目写的是中文题名：DOI 精确命中的
 * 前提下，题名相似度低只说明「语种不同」——既不能当作已核验，也不该升级成严重的字段错误。
 * 这里只提供确定性的事实判断，不做翻译、不猜测等价性：
 *   - titleScript：题名是否含汉字（含 → han；只有非汉字字母 → non_han；没有字母 → none）；
 *   - isCrossLanguage：一侧含汉字、另一侧不含；
 *   - authorListTruncated：条目作者列表以「等 / et al.」收尾（人数不可比）。
 * 等价证据只认权威源自己给出的原文题名（见 candidateScoring.matchingTitleAlias）。
 *
 * 范围说明：只有「含汉字 ↔ 不含汉字」被识别为语种差异；其他语种对（如韩文 ↔ 英文）
 * 没有原文题名可对照时，仍按既有的题名差异处理。
 */

export type TitleScript = "han" | "non_han" | "none";

/** 题名语言维度在记录上的最小视图（报告 / 审稿上下文 / 前端共用同一判断与文案） */
export interface TitleLanguageRecordView {
  mismatches?: ReadonlyArray<{ field: string; expected?: string; actual?: string; kind?: string }>;
  titleLanguage?: { kind: string };
}

/**
 * 记录的差异是否「只有题名语言差异（待核验）」——没有其他字段差异。
 * Quality Gate 的 mismatchCritical 据此排除这类记录；旧记录（差异项没有 kind）恒为 false。
 */
export function isTitleLanguagePendingOnly(record: TitleLanguageRecordView): boolean {
  const mismatches = record.mismatches ?? [];
  return mismatches.length > 0 && mismatches.every((mismatch) => mismatch.kind === "cross_language_unconfirmed");
}

function scriptLabel(text: string | undefined): "中文" | "外文" {
  return titleScript(text) === "han" ? "中文" : "外文";
}

/**
 * 题名语言维度的统一文案（Markdown 报告 / 审稿上下文 / 前端同文）：
 *   待核验：语种不同且权威源没有原文题名——说清「不是已核验，也不构成引用错误」；
 *   已按原文题名核验：语种不同，但权威源的原文题名与引用题名一致。
 * 与题名语言无关的记录 → undefined。
 */
export function titleLanguageNote(record: TitleLanguageRecordView): string | undefined {
  const pending = record.mismatches?.find((mismatch) => mismatch.kind === "cross_language_unconfirmed");
  if (pending !== undefined) {
    const cited = scriptLabel(pending.expected);
    return `题名语言差异（待核验）：文中为${cited}题名，权威源记录为${cited === "中文" ? "外文" : "中文"}题名，未给出原文题名，无法确认两者等价；待人工核验，不构成引用错误`;
  }
  if (record.titleLanguage?.kind === "bilingual_verified") {
    return "题名语种不同，按权威源给出的原文题名核验一致";
  }
  return undefined;
}

const HAN = /\p{Script=Han}/u;
const LETTER = /\p{L}/u;

export function titleScript(title: string | undefined): TitleScript {
  if (title === undefined || title.trim() === "") {
    return "none";
  }
  if (HAN.test(title)) {
    return "han";
  }
  return LETTER.test(title) ? "non_han" : "none";
}

/** 两个题名是否一个含汉字、另一个不含（都没有字母时不成立） */
export function isCrossLanguage(left: string | undefined, right: string | undefined): boolean {
  const leftScript = titleScript(left);
  const rightScript = titleScript(right);
  if (leftScript === "none" || rightScript === "none") {
    return false;
  }
  return (leftScript === "han") !== (rightScript === "han");
}

/** 作者列表是否以截断标记收尾（「等」「等人」「et al.」「etc.」）：人数不可比 */
export function authorListTruncated(authors: string[] | undefined): boolean {
  if (authors === undefined || authors.length === 0) {
    return false;
  }
  const last = (authors[authors.length - 1] ?? "")
    .normalize("NFKC")
    .replace(/[\s.,;:]+$/, "")
    .toLowerCase();
  return /^(等(人|们)?|et\s*al|etc)$/.test(last);
}
