/**
 * 意见文本的 token 化与近重复判定（priorityView 的近重复折叠、findingGrounding 的同根因聚类共用）。
 *
 * - 西文按空白分词（小写、标点视作分隔），与原口径一致；
 * - 汉字 / 假名 / 谚文没有词界，按字二元组切分。只按空白切时，一句中文去掉标点后整句只有一个
 *   token：一字之差的两条意见要么「完全不同」（Jaccard = 0），要么「完全相同」，近重复判定
 *   对中文实际退化成精确重复；
 * - 含汉字时，夹在其中的西文 / 数字 token（方法名、指标名、编号、数值）两边必须完全一致：
 *   措辞再相近，对象不同就是不同的问题，不因文本高度相似合并。纯西文文本不含二元组，
 *   仍只看 token Jaccard（原有行为不变）。
 */

export const NEAR_DUP_JACCARD = 0.8;

const CJK_CHAR = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;

export interface MessageTokenization {
  /** 全部 token：西文 / 数字的连续段各成一个 token，无词界文字按字二元组 */
  tokens: Set<string>;
  /** 二元组以外的 token（西文词、数字、单个汉字）：指代对象 */
  words: Set<string>;
  /** 是否含字二元组 */
  hasCjkBigrams: boolean;
}

export function normalizeMessage(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeMessage(text: string): MessageTokenization {
  const tokens = new Set<string>();
  const words = new Set<string>();
  let hasCjkBigrams = false;
  for (const field of normalizeMessage(text).split(" ")) {
    if (field.length === 0) {
      continue;
    }
    let run: string[] = [];
    let runIsCjk = false;
    const flush = () => {
      if (run.length === 0) {
        return;
      }
      if (!runIsCjk || run.length === 1) {
        const word = run.join("");
        tokens.add(word);
        words.add(word);
      } else {
        hasCjkBigrams = true;
        for (let index = 0; index + 1 < run.length; index += 1) {
          tokens.add(run[index]! + run[index + 1]!);
        }
      }
      run = [];
    };
    for (const char of field) {
      const isCjk = CJK_CHAR.test(char);
      if (run.length > 0 && isCjk !== runIsCjk) {
        flush();
      }
      runIsCjk = isCjk;
      run.push(char);
    }
    flush();
  }
  return { tokens, words, hasCjkBigrams };
}

export function jaccard(a: Set<string>, b: Set<string>): number {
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

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/**
 * 近重复：token Jaccard ≥ 阈值；含汉字时还要求夹在其中的西文 / 数字 token 完全一致
 * （对象不同 = 不同意见）。空文本没有 token，不算近重复。
 */
export function nearDuplicate(a: MessageTokenization, b: MessageTokenization, threshold: number = NEAR_DUP_JACCARD): boolean {
  if (jaccard(a.tokens, b.tokens) < threshold) {
    return false;
  }
  if (!a.hasCjkBigrams && !b.hasCjkBigrams) {
    return true;
  }
  return sameSet(a.words, b.words);
}
