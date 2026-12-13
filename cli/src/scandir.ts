/**
 * 实验材料目录扫描（M18.2；只读，不写项目、不启动模型）。
 *
 * 边界纪律（docs/cli/experiment-directory.md）：
 * - 默认排除根下 `output/` 目录与隐藏条目（.git 等）——避免导入自己的报告；
 * - 只收后端真实支持的扩展名（CSV/XLSX/JSON/JSONL/NDJSON/YAML/YMD/TXT/IPYNB）；
 *   其余文件默认排除并列明原因（后端导入后也会标 unsupported，不浪费包体积）；
 * - 符号链接 / junction 一律排除（不跟随、不打包目标）；
 * - 限额与后端 PACKAGE_LIMITS 对齐：单文件 ≤20MiB、≤2000 文件、总字节 ≤64MiB、
 *   深度 ≤16、路径 ≤512、NFC 大小写不敏感去重；
 * - 文件内容一次性读入（扫描即打包原料）：扫描与打包之间不存在「源已变化」窗口；
 *   每个文件记录 SHA-256；
 * - 不执行目录中任何脚本；manifest / README 文本一律作为数据。
 */

import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { CliError, EXIT_USAGE } from "./errors.js";
import { ZIP_LIMITS } from "./zip.js";

/** 与后端 SOURCE_EXTENSIONS 对齐（ExperimentPackageService） */
export const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".csv", ".xlsx", ".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".md", ".txt", ".ipynb",
]);

/** 默认排除的根级目录名（输出目录：导入自己的报告是循环依赖） */
const DEFAULT_EXCLUDED_DIRS: ReadonlySet<string> = new Set(["output"]);

const TOTAL_BYTES_LIMIT = 64 * 1024 * 1024;

export interface ScannedFile {
  /** POSIX 风格相对路径（ZIP 内路径） */
  readonly relativePath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly data: Buffer;
}

export interface ExcludedEntry {
  readonly path: string;
  readonly reason:
    | "excluded-output-dir"
    | "hidden-entry"
    | "symlink"
    | "unsupported-extension"
    | "file-too-large"
    | "not-regular-file";
}

export interface ScanResult {
  /** 实际扫描的根（绝对路径） */
  readonly root: string;
  readonly files: readonly ScannedFile[];
  readonly excluded: readonly ExcludedEntry[];
  readonly totalBytes: number;
  /** 根下是否存在外部 Agent 提议的 experiment-manifest.yaml（只登记存在性，不代表作者核准） */
  readonly manifestProposal: boolean;
}

export interface ScanOptions {
  readonly cwd?: string;
  /** 额外显式排除的顶层相对目录（POSIX 风格，无通配） */
  readonly extraExcludeDirs?: readonly string[];
}

export async function scanExperimentDirectory(rawDir: string, options: ScanOptions = {}): Promise<ScanResult> {
  const cwd = options.cwd ?? process.cwd();
  const root = isAbsolute(rawDir) ? rawDir : resolve(cwd, rawDir);
  const rootStat = await lstat(root).catch(() => {
    throw new CliError({
      code: "FILE_NOT_FOUND",
      message: `目录不存在或不可读：${root}`,
      exitCode: EXIT_USAGE,
    });
  });
  if (!rootStat.isDirectory()) {
    throw new CliError({ code: "FILE_NOT_FOUND", message: `不是目录：${root}`, exitCode: EXIT_USAGE });
  }
  const extraExcluded = new Set((options.extraExcludeDirs ?? []).map((dir) => dir.replace(/\\/g, "/").replace(/\/+$/, "")));
  const files: ScannedFile[] = [];
  const excluded: ExcludedEntry[] = [];
  const seenKeys = new Set<string>();
  let totalBytes = 0;
  let manifestProposal = false;

  await walk(root, "", 1);
  return { root, files, excluded, totalBytes, manifestProposal };

  async function walk(absoluteDir: string, relativeDir: string, depth: number): Promise<void> {
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      const absolutePath = join(absoluteDir, entry.name);
      if (entry.name.startsWith(".")) {
        excluded.push({ path: relativePath, reason: "hidden-entry" });
        continue;
      }
      if (relativeDir === "" && entry.isDirectory() && (DEFAULT_EXCLUDED_DIRS.has(entry.name) || extraExcluded.has(entry.name))) {
        excluded.push({ path: relativePath, reason: "excluded-output-dir" });
        continue;
      }
      const stat = await lstat(absolutePath);
      if (stat.isSymbolicLink()) {
        // 符号链接 / junction：不跟随、不打包（防止越界与不可复现内容）
        excluded.push({ path: relativePath, reason: "symlink" });
        continue;
      }
      if (stat.isDirectory()) {
        if (depth >= ZIP_LIMITS.depth) {
          throw new CliError({
            code: "SCAN_REJECTED",
            message: `目录层级超过 ${ZIP_LIMITS.depth}：${relativePath}`,
            exitCode: EXIT_USAGE,
          });
        }
        await walk(absolutePath, relativePath, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        excluded.push({ path: relativePath, reason: "not-regular-file" });
        continue;
      }
      const extension = extensionOf(entry.name);
      if (!SUPPORTED_EXTENSIONS.has(extension)) {
        excluded.push({ path: relativePath, reason: "unsupported-extension" });
        continue;
      }
      if (relativePath.length > ZIP_LIMITS.pathLength) {
        throw new CliError({
          code: "SCAN_REJECTED",
          message: `相对路径长度超过 ${ZIP_LIMITS.pathLength}：${relativePath.slice(0, 160)}`,
          exitCode: EXIT_USAGE,
        });
      }
      if (stat.size > ZIP_LIMITS.fileBytes) {
        excluded.push({ path: relativePath, reason: "file-too-large" });
        continue;
      }
      if (files.length >= ZIP_LIMITS.entries) {
        throw new CliError({
          code: "SCAN_REJECTED",
          message: `文件数量超过 ${ZIP_LIMITS.entries}（扫描中止）`,
          exitCode: EXIT_USAGE,
        });
      }
      if (totalBytes + stat.size > TOTAL_BYTES_LIMIT) {
        throw new CliError({
          code: "SCAN_REJECTED",
          message: `文件总字节超过 64 MiB（加入 ${relativePath} 后超限）；请缩小导入范围`,
          exitCode: EXIT_USAGE,
        });
      }
      const key = relativePath.toLocaleLowerCase("en-US").normalize("NFC");
      if (seenKeys.has(key)) {
        throw new CliError({
          code: "SCAN_REJECTED",
          message: `路径重复（Unicode/大小写冲突）：${relativePath}`,
          exitCode: EXIT_USAGE,
        });
      }
      seenKeys.add(key);
      // 一次性读入：后续打包使用同一份字节，不存在「扫描后源变化」窗口
      const data = await readFile(absolutePath);
      const sha256 = createHash("sha256").update(data).digest("hex");
      if (relativeDir === "" && entry.name === "experiment-manifest.yaml") {
        manifestProposal = true;
      }
      totalBytes += data.length;
      files.push({ relativePath, bytes: data.length, sha256, data });
    }
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
}

/** inspect-dir 输出投影（不含文件字节） */
export function scanResultToView(result: ScanResult): Record<string, unknown> {
  return {
    root: result.root,
    files: result.files.map((file) => ({ relativePath: file.relativePath, bytes: file.bytes, sha256: file.sha256 })),
    excluded: result.excluded,
    totals: { files: result.files.length, bytes: result.totalBytes, excluded: result.excluded.length },
    manifestProposal: result.manifestProposal,
  };
}
