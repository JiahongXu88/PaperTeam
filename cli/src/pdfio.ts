/**
 * PDF 输入校验与读取（CLI 本地；与后端上传限制一致）。
 * - 存在 / 常规文件 / .pdf 扩展名 / %PDF- 魔数 / ≤50MB（MAX_PAPER_PDF_BYTES）
 * - 整文件 SHA-256（结果字段 inputSha256 的唯一来源）
 */

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { CliError, EXIT_USAGE } from "./errors.js";

/** 与 backend MAX_PAPER_PDF_BYTES 一致（docs/API_CONTRACT.md §0：PDF 50MB） */
export const MAX_PAPER_PDF_BYTES = 50 * 1024 * 1024;

export interface PdfInput {
  readonly absolutePath: string;
  readonly fileName: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

export async function loadPdfInput(rawPath: string, cwd: string = process.cwd()): Promise<PdfInput> {
  const absolutePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  const handle = await open(absolutePath, "r").catch(() => {
    throw new CliError({
      code: "FILE_NOT_FOUND",
      message: `文件不存在或不可读：${absolutePath}`,
      exitCode: EXIT_USAGE,
      hint: "检查路径（含引号内的空格 / 中文）后重试",
    });
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new CliError({ code: "FILE_NOT_FOUND", message: `不是常规文件：${absolutePath}`, exitCode: EXIT_USAGE });
    }
    if (stat.size > MAX_PAPER_PDF_BYTES) {
      throw new CliError({
        code: "FILE_TOO_LARGE",
        message: `PDF 超过 50MB 上限（${(stat.size / 1024 / 1024).toFixed(1)} MiB）：${absolutePath}`,
        exitCode: EXIT_USAGE,
      });
    }
    const bytes = Buffer.alloc(stat.size);
    await handle.read(bytes, 0, stat.size, 0);
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new CliError({
        code: "FILE_NOT_PDF",
        message: `文件不是 PDF（缺少 %PDF- 魔数）：${absolutePath}`,
        exitCode: EXIT_USAGE,
      });
    }
    const fileName = absolutePath.split(/[\\/]/).pop() ?? "paper.pdf";
    if (!fileName.toLowerCase().endsWith(".pdf")) {
      throw new CliError({
        code: "FILE_NOT_PDF",
        message: `文件扩展名不是 .pdf：${absolutePath}`,
        exitCode: EXIT_USAGE,
        hint: "CLI v1 只接受 PDF 稿件（LaTeX 工程请先编译导出 PDF）",
      });
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { absolutePath, fileName, bytes, sha256 };
  } finally {
    await handle.close();
  }
}
