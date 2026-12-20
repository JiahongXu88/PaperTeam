/**
 * Backend HTTP 客户端（Node 内置 fetch；无第三方依赖）。
 *
 * 纪律（docs/cli/contract.md §4）：
 * - GET 有界重试（≤3 次，指数退避；仅网络层失败）；
 * - POST 一律不重试（未知提交结果由调用方用返回的 ID 对账）；
 * - 错误体映射后端统一契约 {status:"error", error:{code,message,detail?}}。
 */

import { CliError, EXIT_FAILURE } from "./errors.js";

export const DEFAULT_BASE_URL = "http://127.0.0.1:3000";
export const BASE_URL_ENV = "PAPERTEAM_CLI_BASE_URL";

/** 后端统一错误体（docs/API_CONTRACT.md §0） */
export interface ApiErrorBody {
  readonly status: "error";
  readonly error: { readonly code: string; readonly message: string; readonly detail?: string };
}

export class ApiError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly detail?: string;

  constructor(httpStatus: number, code: string, message: string, detail?: string) {
    super(message);
    this.name = "ApiError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.detail = detail;
  }
}

export function backendUnreachable(cause: unknown): CliError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new CliError({
    code: "BACKEND_UNREACHABLE",
    message: `无法连接 PaperTeam 后端（${reason}）`,
    exitCode: EXIT_FAILURE,
    hint: "先启动后端：仓库根目录执行 npm run dev（或 npm --prefix backend run dev），再用 paperteam doctor 检查",
  });
}

export interface ClientOptions {
  readonly baseUrl: string;
  /** 单次请求超时（默认 30s；导出等大响应可放宽） */
  readonly requestTimeoutMs?: number;
  /** GET 网络失败重试次数（默认 2，共 3 次尝试；设 0 关闭） */
  readonly getRetries?: number;
  /** 测试注入 */
  readonly fetchImpl?: typeof fetch;
  readonly onRetry?: (attempt: number, error: unknown) => void;
}

export class BackendClient {
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly getRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onRetry?: (attempt: number, error: unknown) => void;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.getRetries = options.getRetries ?? 2;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onRetry = options.onRetry;
  }

  async getJson<T>(path: string): Promise<T> {
    return this.request<T>("GET", path, { retryOnNetwork: true });
  }

  async getPdf(path:string):Promise<Buffer> {
    const response = await this.requestResponse("GET",path,{retryOnNetwork:true});
    const bytes=Buffer.from(await response.arrayBuffer());
    if(bytes.subarray(0,5).toString()!=="%PDF-") throw new CliError({code:"BACKEND_ERROR",message:"产物不是 PDF",exitCode:EXIT_FAILURE});
    return bytes;
  }

  async getText(path: string): Promise<string> {
    const response = await this.requestResponse("GET", path, { retryOnNetwork: true });
    return await response.text();
  }

  async postJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, {
      retryOnNetwork: false,
      body: JSON.stringify(body),
      contentType: "application/json",
    });
  }

  async putJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PUT", path, {
      retryOnNetwork: false,
      body: JSON.stringify(body),
      contentType: "application/json",
    });
  }

  async patchJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", path, {
      retryOnNetwork: false,
      body: JSON.stringify(body),
      contentType: "application/json",
    });
  }

  /** 原始字节上传（实验包 ZIP：application/zip + X-Package-Name） */
  async postBuffer<T>(path: string, content: Buffer, contentType: string, headers: Record<string, string> = {}): Promise<T> {
    return this.request<T>("POST", path, {
      retryOnNetwork: false,
      body: new Uint8Array(content),
      contentType,
      headers,
    });
  }

  private async request<T>(
    method: string,
    path: string,
    options: { retryOnNetwork: boolean; body?: string | Uint8Array; contentType?: string; headers?: Record<string, string> },
  ): Promise<T> {
    const response = await this.requestResponse(method, path, options);
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError({
        code: "BACKEND_ERROR",
        message: `后端响应不是合法 JSON（${method} ${path} → HTTP ${response.status}）`,
        exitCode: EXIT_FAILURE,
        detail: { httpStatus: response.status, bodyPreview: text.slice(0, 200) },
      });
    }
  }

  private async requestResponse(
    method: string,
    path: string,
    options: { retryOnNetwork: boolean; body?: string | Uint8Array; contentType?: string; headers?: Record<string, string> },
  ): Promise<Response> {
    const attempts = options.retryOnNetwork ? this.getRetries + 1 : 1;
    let lastNetworkError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          signal: controller.signal,
          ...(options.body !== undefined ? { body: options.body } : {}),
          headers: {
            Accept: "application/json",
            ...(options.contentType !== undefined ? { "Content-Type": options.contentType } : {}),
            ...options.headers,
          },
        });
        if (!response.ok) {
          throw await toApiError(response);
        }
        return response;
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        lastNetworkError = error;
        if (attempt < attempts) {
          this.onRetry?.(attempt, error);
          await sleep(400 * 2 ** (attempt - 1));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw backendUnreachable(lastNetworkError);
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text();
  let code = "HTTP_ERROR";
  let message = `后端返回 HTTP ${response.status}`;
  let detail: string | undefined;
  try {
    const body = JSON.parse(text) as Partial<ApiErrorBody>;
    if (body.error !== undefined && typeof body.error.code === "string") {
      code = body.error.code;
      message = body.error.message;
      detail = body.error.detail;
    }
  } catch {
    // 非 JSON 错误体：保留 HTTP 状态语义
  }
  return new ApiError(response.status, code, message, detail);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** base URL 解析：--base-url > 环境变量 > 缺省 loopback；非 loopback 显式警告 */
export function resolveBaseUrl(explicit: string | undefined, env: Record<string, string | undefined> = process.env, warn: (text: string) => void = (t) => process.stderr.write(`${t}\n`)): string {
  const raw = explicit?.trim() || env[BASE_URL_ENV]?.trim() || DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError({
      code: "USAGE",
      message: `无效的服务地址："${raw}"（需要 http(s)://host:port 形式）`,
      exitCode: 2,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError({
      code: "USAGE",
      message: `无效的服务地址协议：${parsed.protocol}`,
      exitCode: 2,
    });
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  if (!isLoopback && (explicit !== undefined || env[BASE_URL_ENV] !== undefined)) {
    warn(`[paperteam] 警告：连接非本机服务 ${parsed.origin}（后端 API 无完整鉴权，请确认该地址受信）`);
  }
  // 规范化：去尾部斜杠
  return parsed.origin;
}
