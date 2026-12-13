/**
 * 安全文件写出：拒绝默默覆盖内容不同的既有文件；内容相同幂等跳过。
 * 所有路径写实际绝对路径。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { CliError, EXIT_FAILURE } from "./errors.js";

export interface WriteOutcome {
  readonly absolutePath: string;
  readonly outcome: "written" | "unchanged";
  readonly bytes: number;
}

export async function writeFileProtected(
  rawPath: string,
  content: Buffer | string,
  cwd: string = process.cwd(),
): Promise<WriteOutcome> {
  const absolutePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const existing = await readFile(absolutePath).catch(() => null);
  if (existing !== null) {
    if (existing.equals(bytes)) {
      return { absolutePath, outcome: "unchanged", bytes: existing.length };
    }
    throw new CliError({
      code: "FILE_CONFLICT",
      message: `目标文件已存在且内容不同，拒绝覆盖：${absolutePath}`,
      exitCode: EXIT_FAILURE,
      hint: "换一个 --out 目录，或自行确认后删除该文件再重试",
    });
  }
  await mkdir(resolve(absolutePath, ".."), { recursive: true });
  await writeFile(absolutePath, bytes);
  return { absolutePath, outcome: "written", bytes: bytes.length };
}

/** 解析为实际绝对路径（目录；自动创建） */
export async function ensureDirectory(rawPath: string, cwd: string = process.cwd()): Promise<string> {
  const absolutePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  await mkdir(absolutePath, { recursive: true });
  return absolutePath;
}
