/**
 * 资源出处引用的确定性识别（本文实验边界）。
 *
 * 两类引用的核验责任不同：
 *   - 资源出处引用：引用只是标明本文实验所用数据集 / 工具的来源。本文的采样规模、
 *     运行时长、划分与私有实验设定由本研究自证，不需要被引的数据集论文来「证明」；
 *     拿摘要去核对这类句子只会得到无意义的 UNSUPPORTED / INSUFFICIENT。
 *   - 外部论断：关于资源本身的陈述（规模、内容、别人在它上面的结果）依赖被引来源，
 *     必须照常核对。
 *
 * 判定（全部满足）：
 *   1. 引用组内每个成员都是资源型（类型是数据集 / 软件，或题名本身指向基准 / 数据集 / 工具箱）；
 *   2. 论断是本文的使用 / 实验设定（自述主语或实验动作）；
 *   3. 论断没有对资源本身作陈述（包含 / 组成 / 提供 / 提出 …）——有的话是外部论断。
 *
 * 只在「类型 + 自述 + 无资源陈述」同时成立时跳过；任何一条不成立都照常核验。
 * 这是保守的路由提示，不替代来源内容核验：资源本身的真实性与相关性由 metadata 层负责。
 */

import { isOwnResultClaim } from "./citationIntent.js";
import type { CanonicalRecordType, ReferenceKind } from "./integrity.js";

export interface ResourceAttributionReference {
  kind?: ReferenceKind;
  recordType?: CanonicalRecordType;
  title?: string;
}

/** 题名本身指向基准 / 数据集 / 工具箱（显式类型字段优先；题名是补充信号） */
const RESOURCE_TITLE =
  /(?:\bdatasets?\b|\bbenchmarks?\b|\bcorpus\b|\btoolbox\b|\btoolkit\b|数据集|基准测试|测试基准|语料库|工具箱|工具包|软件包)/i;

/** 本文的使用 / 实验设定：自述主语，或实验动作 */
const OWN_USAGE =
  /本文|本研究|本方法|本工作|本节|我们|实验|采用|使用|选用|评估|训练|测试|运行|采样|抽取|划分|遵循|沿用|\bour\b|\bwe\b|\bthis (?:paper|work|study)\b|\b(?:train|test|evaluat|run|sample|implement|adopt|follow|conduct|use[ds]?|carried? out)\w*\b/i;

/**
 * 对比 / 基线框架：句子在陈述本方法与被引对象之间的关系（以它为基线、与它对比），
 * 不只是「用了这个工具」——照常核验，不按资源出处跳过
 */
const COMPARISON_FRAMING = /\bcompar\w*|\bbase ?lines?\b|对比|相比|比较|基线/i;

/** 对资源本身的陈述：有的话是外部论断，需要被引来源支撑 */
const ABOUT_RESOURCE =
  /包含|含有|共有|收录|提供了|介绍了|提出了|标注了|覆盖了|由[^，。；,;]{1,24}(?:组成|构成)|\bconsists?\s+of\b|\bcomprises?\b|\bcontains?\b|\bincludes?\b|\bintroduc(?:es|ed|ing)\b|\bprovides?\b|\bpropos(?:es|ed|ing)\b|\bis\s+composed\s+of\b|\bmade\s+up\s+of\b/i;

export function isResourceTypeReference(reference: ResourceAttributionReference): boolean {
  if (reference.kind === "dataset" || reference.kind === "software" || reference.recordType === "dataset") {
    return true;
  }
  return reference.title !== undefined && RESOURCE_TITLE.test(reference.title);
}

export function isResourceAttribution(input: {
  claimText: string;
  references: ResourceAttributionReference[];
}): boolean {
  if (input.references.length === 0 || !input.references.every(isResourceTypeReference)) {
    return false;
  }
  if (ABOUT_RESOURCE.test(input.claimText) || COMPARISON_FRAMING.test(input.claimText)) {
    return false;
  }
  return OWN_USAGE.test(input.claimText) || isOwnResultClaim(input.claimText);
}
