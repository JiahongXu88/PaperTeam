#!/usr/bin/env node
/**
 * paperteam —— PaperTeam CLI 入口（docs/cli/contract.md）。
 *
 * 薄客户端：参数解析 / 文件收集 / HTTP / 等待 / 导出，业务语义全部在后端。
 * --json 模式 stdout 仅一个 JSON 对象（含错误）；诊断走 stderr。
 */

import { openAuthorization, validAuthorizationLink } from "./commands/chatgptBrowser.js";
import { manuscript, changeRun } from "./commands/manuscript.js";
import { ApiError, BackendClient, resolveBaseUrl } from "./client.js";
import { CliError } from "./errors.js";
import { buildError, createReporter, emitJsonResult, type JsonEnvelope } from "./output.js";
import { hasFlag, parseArgs, optionalEnumFlag, optionalListFlag, optionalPositiveIntFlag, optionalStringFlag, requireStringFlag } from "./args.js";
import { runDoctor } from "./commands/doctor.js";
import { runReviewCommand, exportRunReport } from "./commands/review.js";
import { runListCommand, runStatusCommand, runWaitCommand } from "./commands/runs.js";
import {
  factsDecideCommand, importDirCommand, inspectDirCommand, methodFactsConfirmCommand,
  methodFactsRevokeCommand, methodFactsStatusCommand, packageConfirmCommand, packageEditFileCommand,
  packageShowCommand, snapshotFreezeCommand, snapshotListCommand, snapshotPreviewCommand, statusCommand,
} from "./commands/experiments.js";

const VERSION = "0.1.0";

const HELP = `paperteam ${VERSION} — PaperTeam 终端审稿与实验材料导入

用法：
  paperteam chatgpt test --model <slug> [--json]  使用本人额度发送一次合成连接测试
  paperteam chatgpt select --model <slug> [--role <agent>|--all-roles] [--json]  后者清除角色单独设置，全部跟随默认
  paperteam chatgpt login|switch [--open|--no-open] [--json]  switch 先退出当前账号
  paperteam chatgpt status|models|logout|check [--json]
  paperteam egress [--json]
  paperteam handoff <report.json> [--json]
  paperteam doctor [--json]
      检查 Node / 后端可达 / Runtime / 模型配置 / PDF 工具链

  paperteam review <论文.pdf> --out <目录> [--wait] [--json]
      PDF 只读审稿。--wait 等待完成并导出报告（Markdown + JSON）
      [--project <id>]          复用既有项目（稿件身份不同会拒绝；--replace-paper 显式替换）
      [--citation-semantic-mode off|contradiction_only|full]   缺省 off
      [--again]  显式重新提交；缺省按同目录同输入恢复 run
      [--submission]  全局 + 引用语义 full + 优先视图，最多 80 节，增加模型调用，不含视觉
      [--review-evidence numeric|method|both]  核查项目当前有效快照 / 方法事实
      [--global-review-mode off|on]   全文级审稿 pass（缺省 off）
      [--priority-view]         报告附 top-K 优先视图
      [--timeout <seconds>]     --wait 的本地等待上限（缺省 3600）

  paperteam runs cancel <run-id> [--json]
  paperteam runs resume <run-id> <author-decision.json> [--json]
  paperteam manuscript import-latex <工程.zip> [--json]
  paperteam manuscript improve <project> [suggest_only|apply_once] [--json]
  paperteam manuscript comments|review|visual|versions|gate|build|artifacts <project> [--json]
  paperteam manuscript comment <project> <外审意见.txt> [--json]
  paperteam manuscript journal <project> <journalId> <articleType> [--json]
  paperteam manuscript compare <project> <from> <to> [--json]
  paperteam manuscript restore <project> <revision> [--json]
  paperteam manuscript download <project> <artifactId> <out.pdf> [--json]
  paperteam runs status <run-id> [--json]
  paperteam runs wait <run-id> [--json] [--timeout <seconds>]
  paperteam runs list --project <project-id> [--json]

  paperteam review export --project <project-id> --run <run-id> --out <目录> [--json]
      按 run 归属导出报告（未绑定该 run 的报告会拒绝导出）

  paperteam experiments inspect-dir <目录> [--json] [--exclude-dir <名>]
      只读扫描实验材料目录（默认排除 output/ 与隐藏条目；不连接服务）
  paperteam experiments import-dir <目录> --project <project-id> [--json]
      扫描 → 确定性 ZIP → 导入实验包
  paperteam experiments status --project <project-id> [--json]
  paperteam experiments packages show --project <id> --package <包id> [--json]
  paperteam experiments packages edit-file --project <id> --package <包id>
      --path <相对路径> --role <角色> --group-id <分组> [--json]
  paperteam experiments packages confirm --project <id> --package <包id>
      [--groups <组id,…>] [--scopes <范围id,…>] [--json]
      作者确认实验组/评测范围（事实进入快照的前置条件）
  paperteam experiments snapshot preview --project <id> [--json]
  paperteam experiments snapshot freeze --project <id> [--note <说明>] [--json]
  paperteam experiments snapshot list --project <id> [--json]
  paperteam experiments facts decide --project <id>
      [--exclude <范围id,…>] [--include <范围id,…>] [--reason <原因>] [--json]
  paperteam experiments method-facts status --project <id> [--json]
  paperteam experiments method-facts confirm --project <id> --facts-file <facts.json>
      [--method-version <版本>] [--note <说明>] [--json]
  paperteam experiments method-facts revoke --project <id> --reason <原因> [--json]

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
    case "chatgpt":
      return await withClient(rest, new Set(["model","role","all-roles","open","no-open"]), async (client, _global, flags, args, reporter) => {
        const op = args[0] ?? "status";
        const browserOp = op === "login" || op === "switch";
        const allRoles = hasFlag(flags,"all-roles");
        if (["open","no-open","all-roles"].some(key=>flags.has(key) && !hasFlag(flags,key)) ||
            (flags.has("open") && flags.has("no-open")) ||
            (!browserOp && (flags.has("open") || flags.has("no-open"))) ||
            (op !== "select" && (flags.has("role") || allRoles)) ||
            (allRoles && flags.has("role")) ||
            (op !== "select" && op !== "test" && flags.has("model")))
          throw new CliError({code:"USAGE",message:"请检查登录和角色选项，--role 与 --all-roles 不能同时使用",exitCode:2});
        if ((op === "select" || op === "test") && args.length === 1) {
          const id = requireStringFlag(flags,"model").trim().toLowerCase();
          const role = optionalStringFlag(flags,"role");
          const account = await client.postJson<{connected:boolean;models:string[];unavailable?:{id:string;message:string}[]}>("/api/chatgpt/status",{});
          if (!account.connected) throw new CliError({code:"USAGE",message:"请先运行 paperteam chatgpt login",exitCode:2});
          if (!account.models.includes(id)) throw new CliError({code:"USAGE",message:account.unavailable?.find(m=>m.id===id)?.message ?? "账号列表中没有此模型，请运行 paperteam chatgpt models 刷新后再选择",exitCode:2});
          const spec = "paperteam-chatgpt/"+id;
          const path = "/api/settings/model";
          if (op==="test"){
            const {result}=await client.postJson<{result:{ok:boolean;code?:string;latencyMs?:number}}>(path+"/test",{model:spec});
            const summary={model:spec,latencyMs:result.latencyMs,usage:"https://chatgpt.com/settings/usage"};
            reporter.info(JSON.stringify({...summary,ok:result.ok,code:result.code}));
            emitJsonIfRequested(flags,{schemaVersion:"1",command:"chatgpt test",ok:result.ok,error:result.ok ? null : {code:result.code ?? "BACKEND_ERROR",message:"连接测试失败，请核对授权、模型及额度"},...summary},reporter);
            return result.ok ? 0 : 1;
          }
          type Settings = {model?:string;savedModel?:string;envOverride?:boolean;agents:{key:string;override?:string;effective?:string}[]};
          const {settings} = await client.getJson<{settings:Settings}>(path);
          if (!role && settings.envOverride && settings.model !== spec)
            throw new CliError({code:"USAGE",message:"默认模型由环境变量 PAPERTEAM_PI_MODEL 指定。请先取消该设置并重启，未修改任何角色。",exitCode:2});
          if (role && (!settings.model || !settings.agents.some(a=>a.key===role)))
            throw new CliError({code:"USAGE",message:"需要默认模型与有效角色 "+settings.agents.map(a=>a.key).join(", "),exitCode:2});
          const agents = Object.fromEntries(settings.agents.filter(a=>a.override).map(a=>[a.key,a.override]));
          const saved = await client.putJson<{settings:Settings}>(path,role
            ? {model:settings.savedModel ?? settings.model,agents:{...agents,[role]:spec}}
            : {model:spec,...(allRoles ? {agents:{}} : {})});
          const effectiveRoles = Object.fromEntries(saved.settings.agents.map(a=>[a.key,a.effective]));
          const retained = saved.settings.agents.filter(a=>a.override && a.effective!==spec).map(a=>a.key);
          const warning = !role && retained.length ? retained.length+" 个角色仍使用单独指定的模型。要全部切换，请加 --all-roles。" : undefined;
          const applied = role ? effectiveRoles[role]===spec : saved.settings.model===spec &&
            (!allRoles || saved.settings.agents.every(a=>a.effective===spec && !a.override));
          const fields = {role,spec,effectiveDefault:saved.settings.model,effectiveRoles,warning};
          reporter.info(JSON.stringify(fields,null,2));
          if (!applied) throw new CliError({code:"BACKEND_ERROR",message:"保存后的实际模型与选择不一致，请检查模型设置",exitCode:1});
          emitJsonIfRequested(flags,{schemaVersion:"1",command:"chatgpt select",ok:true,error:null,...fields},reporter);
          return 0;
        }
        if (args.length > 1 || !["login","switch","logout","models","status","check"].includes(op))
          throw new CliError({code:"USAGE",message:"chatgpt login|switch|status|models|logout|check",exitCode:2});
        const result = await client.postJson<Record<string, unknown>>("/api/chatgpt/"+op,{});
        if (browserOp && typeof result.url === "string") {
          if (!validAuthorizationLink(client.baseUrl,result.url))
            throw new CliError({code:"BACKEND_ERROR",message:"登录地址异常，请检查本机后端",exitCode:1});
          const shouldOpen = hasFlag(flags,"open") || (!reporter.json && !hasFlag(flags,"no-open"));
          if (shouldOpen) {
            result.browserLaunched = await openAuthorization(client.baseUrl,result.url);
            if (result.browserLaunched) delete result.url;
          }
          reporter.info(result.browserLaunched
            ? "已请求浏览器打开授权页，请在 3 分钟内确认。完成后运行 paperteam chatgpt status。"
            : "请在本机浏览器打开以下临时链接，3 分钟内确认。请勿转发。");
        }
        if (!result.browserLaunched) reporter.info(JSON.stringify(result,null,2));
        const failed = !!result["problem"];
        emitJsonIfRequested(flags,{schemaVersion:"1",command:"chatgpt "+op,ok:!failed,error:failed ? {code:String(result["problem"]),message:op==="check"?"请检查后端到 OpenAI 的网络连接":"请检查 ChatGPT 连接和用量"} : null,...result},reporter);
        return failed ? 1 : 0;
      });
    case "egress":
    case "handoff":
      return withClient(rest,new Set([]),async(client,_global,flags,args,reporter)=>{
        if (args.length !== (command==="egress" ? 0 : 1)) throw new CliError({code:"USAGE",message:"egress 或 handoff <report.json>",exitCode:2});
        const data = command==="egress" ? await client.getJson("/api/egress") : await (async()=>{
          const {readFile}=await import("node:fs/promises");
          const record=JSON.parse(await readFile(args[0]!,"utf8"));
          if(record.kind!=="existing_paper_review" || !Array.isArray(record.findings)) throw new CliError({code:"USAGE",message:"需要审稿报告",exitCode:2});
          const count=(v:unknown)=>Number.isSafeInteger(v) && Number(v)>=0 ? v : null;
          return {findings:record.findings.length,sectionsReviewed:count(record.review?.sectionsReviewed),
            sectionsTotal:count(record.review?.sectionsTotal),visualEvaluated:false,
            evidenceRequested:record.evidenceAudit?.status==="partial",scope:"aggregate counts only"};
        })();
        reporter.info(JSON.stringify(data,null,2));
        emitJsonIfRequested(flags,{schemaVersion:"1",command,ok:true,error:null,data},reporter);
        return 0;
      });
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
        "out", "wait", "again", "submission", "review-evidence", "project", "replace-paper", "citation-semantic-mode", "global-review-mode", "priority-view", "timeout",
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
        again:hasFlag(flags,"again"),
        submission: hasFlag(flags,"submission"),
        reviewEvidence: optionalEnumFlag(flags,"review-evidence",["numeric","method","both"]),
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

    case "manuscript":
      return withClient(rest,new Set([]),async(client,_global,flags,args,reporter)=>{
        const data=await manuscript(client,args);
        reporter.info(JSON.stringify(data,null,2));
        emitJsonIfRequested(flags,{schemaVersion:"1",command:"manuscript "+args[0],ok:true,error:null,data},reporter);
        return 0;
      });
    case "runs": {
      const [sub, ...subRest] = rest;
      if (sub==="cancel" || sub==="resume") {
        return withClient(subRest,new Set([]),async(client,_global,flags,args,reporter)=>{
          const run=await changeRun(client,sub,args);
          reporter.info(JSON.stringify(run,null,2));
          emitJsonIfRequested(flags,{schemaVersion:"1",command:"runs "+sub,ok:true,error:null,run},reporter);
          return 0;
        });
      }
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

    case "experiments":
      return dispatchExperiments(rest);

    default:
      throw new CliError({ code: "USAGE", message: `未知命令：${command}`, exitCode: 2, hint: "运行 paperteam --help 查看可用命令" });
  }
}

async function dispatchExperiments(rest: readonly string[]): Promise<number> {
  const [group, sub, ...subRest] = rest;
  const context = { cwd: process.cwd() };
  if (group === undefined) {
    throw new CliError({ code: "USAGE", message: "experiments 需要子命令组", exitCode: 2, hint: "可用：inspect-dir / import-dir / status / packages / snapshot / facts / method-facts" });
  }
  if (group === "inspect-dir") {
    const args = parseArgs([sub ?? "", ...subRest].filter((token) => token !== ""), new Set(["exclude-dir"]));
    const flags = args.flags;
    const positionals = args.positionals;
    const json = hasFlag(flags, "json");
    const reporter = createReporter(json);
    if (positionals.length !== 1) {
      throw new CliError({ code: "USAGE", message: "inspect-dir 需要恰好一个目录参数", exitCode: 2 });
    }
    const outcome = await inspectDirCommand(positionals[0]!, {
      cwd: context.cwd,
      reporter,
      ...(optionalListFlag(flags, "exclude-dir") !== undefined ? { extraExcludeDirs: optionalListFlag(flags, "exclude-dir") } : {}),
    });
    emitJsonIfRequested(flags, outcome.envelope, reporter);
    return outcome.exitCode;
  }
  if (group === "import-dir") {
    return await withClient([sub ?? "", ...subRest].filter((token) => token !== ""), new Set(["project", "package"]), async (client, _global, flags, positionals, reporter) => {
      if (positionals.length !== 1) {
        throw new CliError({ code: "USAGE", message: "import-dir 需要恰好一个目录参数", exitCode: 2 });
      }
      const outcome = await importDirCommand(client, positionals[0]!, requireStringFlag(flags, "project"), {
        cwd: context.cwd,
        reporter,
        ...(optionalStringFlag(flags, "package") !== undefined ? { packageName: optionalStringFlag(flags, "package") } : {}),
      });
      emitJsonIfRequested(flags, outcome.envelope, reporter);
      return outcome.exitCode;
    });
  }
  if (group === "status") {
    return await withClient([sub ?? "", ...subRest].filter((token) => token !== ""), new Set(["project"]), async (client, _global, flags, _positionals, reporter) => {
      const outcome = await statusCommand(client, requireStringFlag(flags, "project"), { cwd: context.cwd, reporter });
      emitJsonIfRequested(flags, outcome.envelope, reporter);
      return outcome.exitCode;
    });
  }
  if (group === "packages") {
    if (sub === "show") {
      return await withClient(subRest, new Set(["project", "package"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await packageShowCommand(client, requireStringFlag(flags, "project"), requireStringFlag(flags, "package"), { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "edit-file") {
      return await withClient(subRest, new Set(["project", "package", "path", "role", "group-id"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await packageEditFileCommand(client, requireStringFlag(flags, "project"), requireStringFlag(flags, "package"), {
          path: requireStringFlag(flags, "path"),
          role: requireStringFlag(flags, "role"),
          groupId: requireStringFlag(flags, "group-id"),
        }, { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "confirm") {
      return await withClient(subRest, new Set(["project", "package", "groups", "scopes"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await packageConfirmCommand(client, requireStringFlag(flags, "project"), requireStringFlag(flags, "package"), {
          ...(optionalListFlag(flags, "groups") !== undefined ? { groupIds: optionalListFlag(flags, "groups") } : {}),
          ...(optionalListFlag(flags, "scopes") !== undefined ? { scopeIds: optionalListFlag(flags, "scopes") } : {}),
        }, { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    throw new CliError({ code: "USAGE", message: `未知子命令 packages ${sub ?? ""}`, exitCode: 2, hint: "可用：show / edit-file / confirm" });
  }
  if (group === "snapshot") {
    if (sub === "preview") {
      return await withClient(subRest, new Set(["project"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await snapshotPreviewCommand(client, requireStringFlag(flags, "project"), { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "freeze") {
      return await withClient(subRest, new Set(["project", "note"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await snapshotFreezeCommand(client, requireStringFlag(flags, "project"), {
          cwd: context.cwd, reporter,
          ...(optionalStringFlag(flags, "note") !== undefined ? { note: optionalStringFlag(flags, "note") } : {}),
        });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "list") {
      return await withClient(subRest, new Set(["project"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await snapshotListCommand(client, requireStringFlag(flags, "project"), { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    throw new CliError({ code: "USAGE", message: `未知子命令 snapshot ${sub ?? ""}`, exitCode: 2, hint: "可用：preview / freeze / list" });
  }
  if (group === "facts") {
    if (sub === "decide") {
      return await withClient(subRest, new Set(["project", "exclude", "include", "reason"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await factsDecideCommand(client, requireStringFlag(flags, "project"), {
          ...(optionalListFlag(flags, "exclude") !== undefined ? { exclude: optionalListFlag(flags, "exclude") } : {}),
          ...(optionalListFlag(flags, "include") !== undefined ? { include: optionalListFlag(flags, "include") } : {}),
          ...(optionalStringFlag(flags, "reason") !== undefined ? { reason: optionalStringFlag(flags, "reason") } : {}),
        }, { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    throw new CliError({ code: "USAGE", message: `未知子命令 facts ${sub ?? ""}`, exitCode: 2, hint: "可用：decide" });
  }
  if (group === "method-facts") {
    if (sub === "status") {
      return await withClient(subRest, new Set(["project"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await methodFactsStatusCommand(client, requireStringFlag(flags, "project"), { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "confirm") {
      return await withClient(subRest, new Set(["project", "facts-file", "method-version", "note"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await methodFactsConfirmCommand(client, requireStringFlag(flags, "project"), {
          factsFile: requireStringFlag(flags, "facts-file"),
          ...(optionalStringFlag(flags, "method-version") !== undefined ? { methodVersion: optionalStringFlag(flags, "method-version") } : {}),
          ...(optionalStringFlag(flags, "note") !== undefined ? { note: optionalStringFlag(flags, "note") } : {}),
        }, { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    if (sub === "revoke") {
      return await withClient(subRest, new Set(["project", "reason"]), async (client, _global, flags, _positionals, reporter) => {
        const outcome = await methodFactsRevokeCommand(client, requireStringFlag(flags, "project"), requireStringFlag(flags, "reason"), { cwd: context.cwd, reporter });
        emitJsonIfRequested(flags, outcome.envelope, reporter);
        return outcome.exitCode;
      });
    }
    throw new CliError({ code: "USAGE", message: `未知子命令 method-facts ${sub ?? ""}`, exitCode: 2, hint: "可用：status / confirm / revoke" });
  }
  throw new CliError({ code: "USAGE", message: `未知子命令组：experiments ${group}`, exitCode: 2 });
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
  if (error instanceof ApiError) {
    return reportFailure(command,new CliError({code:"BACKEND_ERROR",message:error.message,exitCode:1,
      detail:{backendCode:error.code,httpStatus:error.httpStatus}}),options);
  }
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
 * 入口检测：优先 import.meta.main（Node 20.16+/22.3+ 规范方式）；对更老版本
 * 回退 realpath 比较——npm 从本地目录全局安装会在 Windows 生成 junction
 * （argv[1] 是 junction 路径、import.meta.url 是真实路径），直接字符串比较会
 * 误判为「被 import」而静默不执行。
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
    // 兜底强退（优雅路径在 wait.ts 的可中断睡眠下毫秒级完成并输出 JSON）
    setTimeout(() => process.exit(5), 5_000).unref();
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

