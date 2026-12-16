/**
 * 版面几何的读取与校验（防御性）。
 *
 * Python 工具协议里的几何字段是增量字段：旧脚本、测试替身、损坏的输出都可以不带或
 * 带得不合法。readGeometry 只把形状合法的几何交给版面分析；不合法 → undefined →
 * assemblePaper 退回原来的「文本块流」组装（旧行为不变）。
 */

import type { RawPdfBlock, RawPdfExtraction, RawPdfLine } from "./PdfParser.js";
import type { PaperGeometry, Rect } from "./layoutTypes.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readRect(value: unknown): Rect | undefined {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(finiteNumber)) {
    return undefined;
  }
  return [value[0]!, value[1]!, value[2]!, value[3]!];
}

export function readGeometry(extraction: RawPdfExtraction): PaperGeometry | undefined {
  const pageCount = extraction.pageCount;
  const sizes = extraction.pageSizes;
  if (!Array.isArray(sizes) || sizes.length !== pageCount || pageCount <= 0) {
    return undefined;
  }
  const pageSizes: Array<{ w: number; h: number }> = [];
  for (const size of sizes) {
    if (!isRecord(size) || !finiteNumber(size["w"]) || !finiteNumber(size["h"]) || size["w"] <= 0 || size["h"] <= 0) {
      return undefined;
    }
    pageSizes.push({ w: size["w"], h: size["h"] });
  }
  const blocks = extraction.blocks;
  if (blocks.length === 0) {
    return undefined;
  }
  const lines: RawPdfLine[][] = [];
  let withGeometry = 0;
  for (const block of blocks) {
    const blockLines = readBlockLines(block, pageCount);
    lines.push(blockLines);
    if (blockLines.length > 0) {
      withGeometry += 1;
    }
  }
  // 至少 90% 的块带合法行几何才启用版面分析（其余块按「整块一行」处理，不参与拼接）
  if (withGeometry / blocks.length < 0.9) {
    return undefined;
  }
  const rawAnchors = extraction.tocAnchors;
  const tocAnchors: PaperGeometry["tocAnchors"] = extraction.toc.map((_, index) => {
    const anchor = Array.isArray(rawAnchors) ? rawAnchors[index] : undefined;
    if (!isRecord(anchor) || !finiteNumber(anchor["page"]) || !finiteNumber(anchor["x"]) || !finiteNumber(anchor["y"])) {
      return null;
    }
    if (anchor["page"] < 1 || anchor["page"] > pageCount) {
      return null;
    }
    return { page: anchor["page"], x: anchor["x"], y: anchor["y"] };
  });
  return { pageSizes, tocAnchors, lines };
}

function readBlockLines(block: RawPdfBlock, pageCount: number): RawPdfLine[] {
  const bbox = readRect(block.bbox);
  const rawLines = block.lines;
  if (bbox === undefined || !Array.isArray(rawLines) || rawLines.length === 0) {
    return [];
  }
  if (!Number.isInteger(block.page) || block.page < 1 || block.page > pageCount) {
    return [];
  }
  const out: RawPdfLine[] = [];
  for (const raw of rawLines) {
    // 任一行不合法 → 整块放弃几何（按文本块处理），不做部分修补
    if (!isRecord(raw) || typeof raw["t"] !== "string" || !finiteNumber(raw["s"]) || raw["s"] <= 0 || !finiteNumber(raw["f"])) {
      return [];
    }
    const lineBox = readRect(raw["b"]);
    if (lineBox === undefined) {
      return [];
    }
    const line: RawPdfLine = { t: raw["t"], b: lineBox, s: raw["s"], f: raw["f"] };
    if (finiteNumber(raw["m"])) {
      line.m = raw["m"];
    }
    const origin = raw["o"];
    if (Array.isArray(origin) && origin.length === 2 && origin.every(finiteNumber)) {
      line.o = [origin[0]!, origin[1]!];
    }
    if (Array.isArray(raw["sc"])) {
      const scripts: Array<[number, number, 1 | -1]> = [];
      for (const range of raw["sc"]) {
        if (!Array.isArray(range) || range.length !== 3 || !finiteNumber(range[0]) || !finiteNumber(range[1])) {
          return [];
        }
        if (range[2] !== 1 && range[2] !== -1) {
          return [];
        }
        scripts.push([range[0], range[1], range[2]]);
      }
      line.sc = scripts;
    }
    if (Array.isArray(raw["seg"])) {
      const segments: Array<[number, number, string]> = [];
      for (const segment of raw["seg"]) {
        if (
          !Array.isArray(segment) ||
          segment.length !== 3 ||
          !finiteNumber(segment[0]) ||
          !finiteNumber(segment[1]) ||
          typeof segment[2] !== "string"
        ) {
          return [];
        }
        segments.push([segment[0], segment[1], segment[2]]);
      }
      line.seg = segments;
    }
    if (raw["rot"] === 1) {
      line.rot = 1;
    }
    out.push(line);
  }
  return out;
}

/** 加权众数（bucket 已量化；同权重取较大的 bucket） */
export function weightedMode(values: Array<[bucket: number, weight: number]>): number | undefined {
  const weights = new Map<number, number>();
  for (const [bucket, weight] of values) {
    weights.set(bucket, (weights.get(bucket) ?? 0) + weight);
  }
  let best: number | undefined;
  let bestWeight = -1;
  for (const [bucket, weight] of weights) {
    if (weight > bestWeight || (weight === bestWeight && bucket > (best ?? 0))) {
      best = bucket;
      bestWeight = weight;
    }
  }
  return best;
}

/** 一维聚类：按值排序后，相邻值差 ≤ tolerance 归为一簇；只返回成员数达标的簇 */
export function clusterBy<T>(
  items: T[],
  valueOf: (item: T) => number,
  tolerance: number,
  minSupport: number,
): Array<{ center: number; items: T[] }> {
  const sorted = [...items].sort((left, right) => valueOf(left) - valueOf(right));
  const clusters: Array<{ sum: number; items: T[] }> = [];
  for (const item of sorted) {
    const cluster = clusters[clusters.length - 1];
    const value = valueOf(item);
    if (cluster !== undefined && value - cluster.sum / cluster.items.length <= tolerance) {
      cluster.sum += value;
      cluster.items.push(item);
    } else {
      clusters.push({ sum: value, items: [item] });
    }
  }
  return clusters
    .filter((cluster) => cluster.items.length >= minSupport)
    .map((cluster) => ({ center: cluster.sum / cluster.items.length, items: cluster.items }));
}
