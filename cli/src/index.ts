#!/usr/bin/env node
/**
 * paperteam —— PaperTeam CLI 入口（docs/cli/contract.md）。
 *
 * 薄客户端：参数解析 / 文件收集 / HTTP / 等待 / 导出，业务语义全部在后端。
 * --json 模式 stdout 仅一个 JSON 对象（含错误）；诊断走 stderr。
 */

import { BackendClient, resolveBaseUrl } from "./client.js";
import { CliError } from "./errors.js";
import { buildError, createReporter, emitJsonResult, type JsonEnvelope } from "./output.js";
import { hasFlag, parseArgs, optionalEnumFlag, optionalPositiveIntFlag, optionalStringFlag, requireStringFlag } from "./args.js";
import { runDoctor } from "./commands/doctor.js";
import { runReviewCommand, exportRunReport } from "./commands/review.js";
import { runListCommand, runStatusCommand, runWaitCommand } from "./commands/runs.js";

const VERSION = "0.1.0";

const HELP = `paperteam ${VERSION} — PaperTeam 终端审稿与实验材料导入

用法：
  paperteam doctor [--json]
      检查 Node / 后端可达 / Runtime / 模型配置 / PDF 工具链

  paperteam review <论文.pdf> --out <目录> [--wait] [--json]
      PDF 只读审稿。--wait 等待完成并导出报告（Markdown + JSON）
      [--project <id>]          复用既有项目（稿件身份不同会拒绝；--replace-paper 显式替换）
      [--citation-semantic-mode off|contradiction_only|full]   缺省 off
      [--global-review-mode off|on]   全文级审稿 pass（缺省 off）
      [--priority-view]         报告附 top-K 优先视图
      [--timeout <seconds>]     --wait 的本地等待上限（缺省 3600）

  paperteam runs status <run-id> [--json]
  paperteam runs wait <run-id> [--json] [--timeout <seconds>]
  paperteam runs list --project <project-id> [--json]

  paperteam review export --project <project-id> --run <run-id> --out <目录> [--json]
      按 run 归属导出报告（未绑定该 run 的报告会拒绝导出）

通用参数：
  --base-url <url>    后端地址（缺省 http://127.0.0.1:3000；或环境变量
                      PAPERTEAM_CLI_BASE_URL；非 loopback 会警告）
  --json              stdout 输出单个 JSON 结果对象（诊断走 stderr）
  --version / --help

后端启动（无浏览器）：仓库根 npm run dev，或 npm --prefix backend run dev
完整契约：docs/cli/contract.md`;

interface GlobalContext {
  readonly json: boolean;
  readonly baseUrl: string;
  readonly cwd: string;
}

export async function main(argv: readonly string[], interruptSignal?: AbortSignal): Promise<number> {
  // 顶层 --help / --version（标准文本，非 JSON）
  if (argv.includes("--help") || argv.includes("help") || argv.length === 0) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (argv.includes("--version") || argv.includes("version")) {
    process.stdout.write(`paperteam ${VERSION}\n`);
    return 0;
  }

  const [command, ...rest] = argv;
  try {
    return await dispatch(command!, rest, interruptSignal);
  } catch (error) {
    return reportFailure(command ?? "", error, { json: rest.includes("--json") });
  }
}

async function dispatch(command: string, rest: readonly string[], interruptSignal?: AbortSignal): Promise<number> {
  switch (command) {
    case "doctor":
      return await withClient(rest, new Set([]), async (client, _global, flags, _positionals, reporter) => {
        const { exitCode, envelope } = await runDoctor(client, reporter);
        emitJsonIfRequested(flags, envelope, reporter);
        return exitCode;
      });

    case "review": {
      const [sub, ...subRest] = rest;
      if (sub === "export") {
        return await withClient(subRest, new Set(["project", "run", "out"]), async (client, _global, flags, _positionals, reporter) => {
          const projectId = requireStringFlag(flags, "project");
          const runId = requireStringFlag(flags, "run");
          const outDir = requireStringFlag(flags, "out");
          const fields = await exportRunReport(client, { runId, projectId, outDir, reporter });
          emitJsonIfRequested(flags, { schemaVersion: "1", command: "review export", ok: true, error: null, projectId, runId, ...fields }, reporter);
          return 0;
        });
      }
      // review <pdf>：位置参数是 PDF 路径（唯一子命令是 export）
      const args = parseArgs(rest, new Set([
        "out", "wait", "project", "replace-paper", "citation-semantic-mode", "global-review-mode", "priority-view", "timeout",
      ]));
      const flags = args.flags;
      const positionals = args.positionals;
      const json = hasFlag(flags, "json");
      const baseUrl = resolveBaseUrl(optionalStringFlag(flags, "base-url"));
      const reporter = createReporter(json);
      if (positionals.length !== 1) {
        throw new CliError({ code: "USAGE", message: "review 需要恰好一个 PDF 路径参数", exitCode: 2 });
      }
      const client = new BackendClient({ baseUrl });
      const { exitCode, envelope } = await runReviewCommand(client, {
        pdfPath: positionals[0]!,
        outDir: requireStringFlag(flags, "out"),
        wait: hasFlag(flags, "wait"),
        ...(optionalStringFlag(flags, "project") !== undefined ? { projectId: optionalStringFlag(flags, "project") } : {}),
        replacePaper: hasFlag(flags, "replace-paper"),
        ...(optionalEnumFlag(flags, "citation-semantic-mode", ["off", "contradiction_only", "full"]) !== undefined
          ? { citationSemanticMode: optionalEnumFlag(flags, "citation-semantic-mode", ["off", "contradiction_only", "full"]) }
          : {}),
        ...(optionalEnumFlag(flags, "global-review-mode", ["off", "on"]) !== undefined
          ? { globalReviewMode: optionalEnumFlag(flags, "global-review-mode", ["off", "on"]) }
          : {}),
        priorityView: hasFlag(flags, "priority-view"),
        ...(optionalPositiveIntFlag(flags, "timeout") !== undefined ? { timeoutS: optionalPositiveIntFlag(flags, "timeout") } : {}),
        reporter,
        ...(interruptSignal !== undefined ? { signal: interruptSignal } : {}),
      });
      emitJsonIfRequested(flags, envelope, reporter);
      return exitCode;
    }

    case "runs": {
      const [sub, ...subRest] = rest;
      if (sub === "status" || sub === "wait") {
        return await withClient(subRest, sub === "wait" ? new Set(["timeout"]) : new Set([]), async (client, _global, flags, positionals, reporter) => {
          if (positionals.length !== 1) {
            throw new CliError({ code: "USAGE", message: `runs ${sub} 需要恰好一个 run-id 参数`, exitCode: 2 });
          }
          const runId = positionals[0]!;
          const outcome = sub === "status"
            ? await runStatusCommand(client, runId, reporter)
            : await runWaitCommand(client, runId, {
                reporter,
                ...(optionalPositiveIntFlag(flags, "timeout") !== undefined ? { timeoutS: optionalPositiveIntFlag(flags, "timeout") } : {}),
                ...(interruptSignal !== undefined ? { signal: interruptSignal } : {}),
              });
          emitJsonIfRequested(flags, outcome.envelope, reporter);
          return outcome.exitCode;
        });
      }
      if (sub === "list") {
        return await withClient(subRest, new Set(["project"]), async (client, _global, flags, _positionals, reporter) => {
          const projectId = requireStringFlag(flags, "project");
          const outcome = await runListCommand(client, projectId, reporter);
          emitJsonIfRequested(flags, outcome.envelope, reporter);
          return outcome.exitCode;
        });
      }
      throw new CliError({ code: "USAGE", message: `未知子命令 runs ${sub ?? ""}`, exitCode: 2, hint: "可用：status / wait / list" });
    }

    default:
      throw new CliError({ code: "USAGE", message: `未知命令：${command}`, exitCode: 2, hint: "运行 paperteam --help 查看可用命令" });
  }
}

/** 公共装配：解析参数 → 构建 client → 执行回调 → JSON 输出 */
async function withClient(
  argv: readonly string[],
  knownFlags: ReadonlySet<string>,
  handler: (
    client: BackendClient,
    global: GlobalContext,
    flags: ReadonlyMap<string, string | true>,
    positionals: readonly string[],
    reporter: ReturnType<typeof createReporter>,
  ) => Promise<number>,
): Promise<number> {
  const args = parseArgs(argv, knownFlags);
  const flags = args.flags;
  const json = hasFlag(flags, "json");
  const baseUrl = resolveBaseUrl(optionalStringFlag(flags, "base-url"));
  const reporter = createReporter(json);
  const client = new BackendClient({ baseUrl });
  return await handler(client, { json, baseUrl, cwd: process.cwd() }, flags, args.positionals, reporter);
}

function emitJsonIfRequested(_flags: ReadonlyMap<string, string | true>, envelope: JsonEnvelope, reporter: ReturnType<typeof createReporter>): void {
  if (reporter.json) {
    emitJsonResult(envelope);
  }
}

function reportFailure(command: string, error: unknown, options: { json: boolean }): number {
  const reporter = createReporter(options.json);
  if (error instanceof CliError) {
    reporter.diag(`错误（${error.code}）：${error.message}`);
    if (error.hint !== undefined) {
      reporter.diag(`  → ${error.hint}`);
    }
    if (reporter.json) {
      const envelope = buildError(command, error, error.detail ?? {});
      emitJsonResult(envelope);
    }
    return error.exitCode;
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  reporter.diag(`内部错误：${message}`);
  if (reporter.json) {
    emitJsonResult(buildError(command, { code: "INTERNAL", message: "CLI 内部错误（详见 stderr）" }));
  }
  return 1;
}

// ---- 进程入口 ----

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 入口检测：优先 import.meta.main（Node 20.16+/22.3+ 规范方式，本包 engines
 * 全部覆盖）；对未提供该字段的更老运行时回退 realpath 比较——npm 从本地目录
 * 全局安装会在 Windows 生成 junction（argv[1] 是 junction 路径、
 * import.meta.url 是真实路径），直接字符串比较会误判为「被 import」而静默不执行。
 */
const isEntry = detectEntry();

function detectEntry(): boolean {
  const metaMain = (import.meta as { main?: boolean }).main;
  if (typeof metaMain === "boolean") {
    return metaMain;
  }
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntry) {
  const abort = new AbortController();
  process.on("SIGINT", () => {
    // 等待循环经 signal 观察中断 → 报告 runId 与恢复方法后退出 5；
    // 兜底：200ms 内未退出则强制退出（不取消 run）
    abort.abort();
    setTimeout(() => process.exit(5), 200).unref();
  });
  main(process.argv.slice(2), abort.signal)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`致命错误：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

