/**
 * CLI 错误与退出码（docs/cli/contract.md §3.2 冻结）。
 *
 * 退出码语义：
 *   0 操作成功（含合法异步提交、成功获取 failed run 的状态查询）
 *   1 运行 / 服务 / 导出失败
 *   2 参数错误
 *   3 HITL：等待作者决定
 *   4 请求完成但约定报告部分不可用
 *   5 等待中断 / 超时且 run 状态可恢复
 */

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_HITL = 3;
export const EXIT_REPORT_UNAVAILABLE = 4;
export const EXIT_WAIT_INTERRUPTED = 5;

/** 稳定机器可读错误码（大写蛇形；契约冻结面） */
export type CliErrorCode =
  | "USAGE"
  | "FILE_NOT_FOUND"
  | "FILE_TOO_LARGE"
  | "FILE_NOT_PDF"
  | "BACKEND_UNREACHABLE"
  | "BACKEND_ERROR"
  | "RUN_NOT_FOUND"
  | "RUN_FAILED"
  | "AWAITING_INPUT"
  | "REPORT_NOT_BOUND"
  | "REPORT_MISSING"
  | "WAIT_TIMEOUT"
  | "WAIT_INTERRUPTED"
  | "FILE_CONFLICT"
  | "PROJECT_NOT_FOUND"
  | "INPUT_CHANGED"
  | "SCAN_REJECTED"
  | "INTERNAL";

export interface CliErrorOptions {
  readonly code: CliErrorCode;
  readonly message: string;
  readonly exitCode: number;
  readonly hint?: string;
  readonly detail?: Record<string, unknown>;
}

/** CLI 可预期错误：携带稳定 code 与退出码；未捕获异常按 INTERNAL/1 处理 */
export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly hint?: string;
  readonly detail?: Record<string, unknown>;

  constructor(options: CliErrorOptions) {
    super(options.message);
    this.name = "CliError";
    this.code = options.code;
    this.exitCode = options.exitCode;
    this.hint = options.hint;
    this.detail = options.detail;
  }
}

export function usageError(message: string, hint?: string): CliError {
  return new CliError({ code: "USAGE", message, exitCode: EXIT_USAGE, hint });
}
