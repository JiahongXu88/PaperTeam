/**
 * 全文级 pass 的关键章节选择（确定性，无模型）。
 *
 * 此前只按英文标题词匹配（intro / conclu / …）：中文稿件的「引言」「结论」「讨论与局限」
 * 一篇都选不中，抽取调用只拿到导航摘要，批判调用却要判断「摘要 / 引言 / 结论中的声称是否
 * 被实验支撑」。
 *
 * 选择顺序：先按层级与角色找，标题关键词是有控制的补充。
 *   introduction  正文的第一个「引言」类节（优先最顶层；没有顶层的才取任意层级）
 *   conclusion    最后一个顶层「结论」类节
 *   discussion    第一个「讨论 / 局限」类节（整稿级批评要看作者自己声明的局限）
 *   contributions 不在已选节正文范围内的「贡献」类节（引言里的贡献小节随引言一起进入，不单列）
 *   abstract      仅当概览里没有摘要时才补入（避免与概览重复；英文摘要与中文摘要互译时不重复发送）
 * 关键节的正文包含其下级节（容器节自己常常只有标题行）。
 *
 * 只做通用的角色识别，不针对任何具体稿件写死标题；识别不到就不选（不猜）。
 */

import { splitPrintedHeading } from "./sectionNumbering.js";
import type { PaperDocument, PaperMap, PaperSection } from "./types.js";

export type KeySectionRole = "introduction" | "abstract" | "conclusion" | "contributions" | "discussion";

export const KEY_SECTION_ROLE_LABELS: Record<KeySectionRole, string> = {
  introduction: "引言",
  abstract: "摘要",
  conclusion: "结论",
  contributions: "贡献",
  discussion: "讨论与局限",
};

export interface KeySection {
  sectionId: string;
  title: string;
  level: number;
  role: KeySectionRole;
}

/** 标题关键词（小写比对；拉丁词后面不能再跟字母，避免 introductionX 这类误命中） */
const ROLE_KEYWORDS: ReadonlyArray<{ role: KeySectionRole; keywords: readonly string[] }> = [
  {
    role: "introduction",
    keywords: ["引言", "绪论", "导论", "简介", "引子", "概述", "研究动机", "问题的提出", "问题提出", "研究背景与意义", "introduction", "motivation", "overview", "problem statement", "problem formulation"],
  },
  {
    role: "conclusion",
    keywords: ["结论", "结语", "总结", "结束语", "conclusions", "conclusion", "concluding remarks", "summary and conclusions", "summary and conclusion", "discussion and conclusions", "discussion and conclusion", "summary"],
  },
  {
    role: "discussion",
    keywords: ["讨论", "局限", "不足", "有效性威胁", "效度威胁", "discussion", "limitations", "limitation", "threats to validity"],
  },
  {
    role: "contributions",
    keywords: ["主要贡献", "本文贡献", "本文的主要贡献", "研究贡献", "贡献总结", "贡献与创新", "创新点", "主要工作", "本文工作", "our contributions", "our contribution", "main contributions", "main contribution", "contributions", "contribution"],
  },
];

/** 优先级：预算不够时排在后面的先被截断 / 舍弃 */
const ROLE_PRIORITY: readonly KeySectionRole[] = ["introduction", "abstract", "conclusion", "contributions", "discussion"];

/** 标题对应的角色（去掉节号后按关键词比对）；没有 → undefined */
export function keySectionRoleOfTitle(title: string): KeySectionRole | undefined {
  const split = splitPrintedHeading(title);
  const base = (split !== undefined && split.rest !== "" ? split.rest : title).normalize("NFKC").trim().toLowerCase();
  for (const { role, keywords } of ROLE_KEYWORDS) {
    for (const keyword of keywords) {
      if (!base.startsWith(keyword)) {
        continue;
      }
      const next = base.charAt(keyword.length);
      if (/[a-z]/.test(next) && /[a-z]/.test(keyword.charAt(0))) {
        continue; // 拉丁词后面还跟着字母：不是词边界
      }
      return role;
    }
  }
  return undefined;
}

/** 章节的下级节 id（文档序；到下一个层级不深于它的节为止） */
export function descendantSectionIds(sections: readonly Pick<PaperSection, "sectionId" | "level">[], sectionId: string): string[] {
  const index = sections.findIndex((entry) => entry.sectionId === sectionId);
  if (index < 0) {
    return [];
  }
  const base = sections[index]!;
  const descendants: string[] = [];
  for (let cursor = index + 1; cursor < sections.length; cursor += 1) {
    const next = sections[cursor]!;
    if (!(next.level > base.level)) {
      break;
    }
    descendants.push(next.sectionId);
  }
  return descendants;
}

/**
 * 按角色选关键节（见文件头）。返回按优先级排序（引言 / 摘要 / 结论 / 贡献 / 讨论与局限）。
 */
export function selectKeySections(
  document: Pick<PaperDocument, "sections" | "abstractSectionId">,
  map: Pick<PaperMap, "abstract">,
): KeySection[] {
  const body = document.sections.filter((entry) => entry.source !== "front-matter");
  const topLevel = body.reduce((min, entry) => Math.min(min, entry.level), Number.POSITIVE_INFINITY);
  const picked = new Map<string, KeySection>();
  const covered = new Set<string>();
  const add = (entry: PaperSection, role: KeySectionRole): boolean => {
    if (picked.has(entry.sectionId)) {
      return false;
    }
    picked.set(entry.sectionId, { sectionId: entry.sectionId, title: entry.title, level: entry.level, role });
    covered.add(entry.sectionId);
    for (const id of descendantSectionIds(document.sections, entry.sectionId)) {
      covered.add(id);
    }
    return true;
  };
  /** 某角色的候选里第一个没被覆盖的；preferTop 时优先最顶层，preferLast 时取最后一个 */
  const take = (role: KeySectionRole, options: { preferTop: boolean; preferLast: boolean }): void => {
    const matches = body.filter((entry) => keySectionRoleOfTitle(entry.title) === role);
    const pools = options.preferTop ? [matches.filter((entry) => entry.level <= topLevel), matches] : [matches];
    for (const pool of pools) {
      const candidates = options.preferLast ? [...pool].reverse() : pool;
      const chosen = candidates.find((entry) => !covered.has(entry.sectionId));
      if (chosen !== undefined) {
        add(chosen, role);
        return;
      }
    }
  };
  take("introduction", { preferTop: true, preferLast: false });
  take("conclusion", { preferTop: true, preferLast: true });
  take("discussion", { preferTop: true, preferLast: false });
  take("contributions", { preferTop: false, preferLast: false });
  const abstractId = document.abstractSectionId;
  if ((map.abstract ?? "").trim() === "" && abstractId !== undefined) {
    const entry = document.sections.find((candidate) => candidate.sectionId === abstractId);
    if (entry !== undefined) {
      add(entry, "abstract");
    }
  }
  return [...picked.values()].sort((left, right) => ROLE_PRIORITY.indexOf(left.role) - ROLE_PRIORITY.indexOf(right.role));
}

/**
 * 章节及其下级节的正文（文档序；每个下级节前带一行标注，便于把内容锚回章节 id）。
 * 下级节只属于最近的上级：同层级的兄弟节不进彼此的正文。
 */
export function sectionSubtree(
  document: Pick<PaperDocument, "sections" | "chunks">,
  sectionId: string,
): { text: string; descendantIds: string[]; title: string } {
  const entry = document.sections.find((candidate) => candidate.sectionId === sectionId);
  if (entry === undefined) {
    return { text: "", descendantIds: [], title: "" };
  }
  const descendantIds = descendantSectionIds(document.sections, sectionId);
  const sections = new Map(document.sections.map((candidate) => [candidate.sectionId, candidate]));
  const own: string[] = [];
  const descendants: string[][] = descendantIds.map(() => []);
  for (const chunk of document.chunks) {
    if (chunk.sectionId === sectionId) {
      own.push(chunk.text);
    } else {
      const position = descendantIds.indexOf(chunk.sectionId);
      if (position >= 0) {
        descendants[position]!.push(chunk.text);
      }
    }
  }
  const parts = [...own];
  descendantIds.forEach((id, position) => {
    const title = sections.get(id)?.title ?? "";
    parts.push(`〔下级节 ${id}${title !== "" ? ` ${title}` : ""}〕\n${descendants[position]!.join("\n\n")}`);
  });
  return { text: parts.join("\n\n"), descendantIds, title: entry.title };
}
