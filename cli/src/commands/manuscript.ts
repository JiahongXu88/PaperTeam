import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { BackendClient } from "../client.js";
import { CliError } from "../errors.js";
import { writeFileProtected } from "../writeout.js";
import { projectRun } from "./runs.js";
import type { RunView } from "../wait.js";

function usage(message: string): never {
  throw new CliError({ code: "USAGE", message, exitCode: 2 });
}
function id(value?: string) {
  if (!value || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value))
    usage("无效的 ID");
  return value;
}
function revision(value?: string) {
  if (!value || !/^\d+$/.test(value)) usage("需要修订号");
  return value;
}
async function file(path: string) {
  try {
    return await readFile(path);
  } catch {
    throw new CliError({
      code: "FILE_NOT_FOUND",
      message: "无法读取指定文件",
      exitCode: 1,
    });
  }
}
export async function changeRun(
  client: BackendClient,
  action: string,
  args: readonly string[],
) {
  if (args.length !== (action === "cancel" ? 1 : 2))
    usage("runs cancel <run> 或 runs resume <run> <作者决定.json>");
  const runId = id(args[0]);
  const path = "/api/runs/" + runId;
  const { run } = await client.getJson<{ run: RunView }>(path);
  if (run.runId !== runId) usage("run 身份不匹配");
  if (action === "cancel" && run.status === "cancelled") return projectRun(run);
  let body: Record<string, unknown> = {};
  if (action === "resume") {
    let data;
    try {
      data = JSON.parse(
        (await file(args[1]!)).toString("utf8").replace(/^\uFEFF/, ""),
      );
    } catch {
      usage("需要作者填写的 UTF-8 JSON");
    }
    if (
      run.status !== "awaiting_input" ||
      !run.awaiting ||
      data?.runId !== runId ||
      data.stageId !== run.awaiting.stageId ||
      data.updatedAt !== run.updatedAt ||
      typeof data.decision !== "string" ||
      !data.decision.trim()
    )
      usage(
        "请根据最新 runs status 填写 runId, stageId, updatedAt, decision 和可选 payload",
      );
    body = { decision: data.decision, payload: data.payload };
  }
  return projectRun(
    (await client.postJson<{ run: RunView }>(path + "/" + action, body)).run,
  );
}

export async function manuscript(
  client: BackendClient,
  args: readonly string[],
) {
  const [op, project, first, second] = args;
  function size(n: number) {
    if (args.length !== n) usage("参数数量不符，请查阅 --help");
  }
  if (op === "import-latex") {
    size(2);
    if (!project?.toLowerCase().endsWith(".zip")) usage("需要 LaTeX ZIP");
    return client.postJson("/api/projects/import-paper", {
      format: "latex",
      fileName: basename(project),
      archiveBase64: (await file(project)).toString("base64"),
    });
  }
  const base = "/api/projects/" + id(project);
  switch (op) {
    case "comments":
      size(2);
      return client.getJson(base + "/external-instructions");
    case "comment":
      size(3);
      return client.postJson(base + "/external-instructions", {
        source: "journal_reviewer",
        text: (await file(first!)).toString("utf8").trim(),
      });
    case "improve":
      if (first !== undefined && first !== "apply_once" && first !== "suggest_only") usage("润色策略为 apply_once 或 suggest_only");
      size(first === undefined ? 2 : 3);
      return client.postJson(base + "/workflows", {
        kind: "existing_paper_improvement",
        stylePolicy: first ?? "suggest_only",
      });
    case "journal":
      size(4);
      return client.postJson(base + "/target/journal-assessment", {
        journalId: first,
        articleType: second,
        includeModelReview: false,
      });
    case "visual":
      size(2);
      return client.postJson(base + "/visual-reviews/run", {});
    case "versions":
      size(2);
      return client.getJson(base + "/versions");
    case "compare":
      size(4);
      return client.getJson(
        base +
          "/versions/compare?from=" +
          revision(first) +
          "&to=" +
          revision(second),
      );
    case "restore":
      size(3);
      return client.postJson(
        base + "/revisions/" + revision(first) + "/restore",
        {},
      );
    case "review":
      size(2);
      return client.postJson(base + "/review", {});
    case "gate":
      size(2);
      return client.postJson(base + "/quality-gate", {});
    case "build":
      size(2);
      return client.postJson(base + "/build", {});
    case "artifacts":
      size(2);
      return client.getJson(base + "/artifacts");
    case "download": {
      size(4);
      const bytes = await client.getPdf(
        base + "/artifacts/" + id(first) + "/download",
      );
      return writeFileProtected(second!, bytes);
    }
    default:
      usage("未知稿件操作");
  }
}
