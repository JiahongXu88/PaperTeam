/**
 * CLI 契约测试（真实 bin 子进程 + 进程内 mock 后端，实现 CLI 消费的真实 API 形状）。
 *
 * 覆盖：退出码（0/1/2/4/5）、--json stdout 单对象、stderr 分离、非法命令、
 * 缺参数、后端不可达、异步提交不重复启动 run、--project 身份核验、
 * 导出冲突拒绝、run 失败语义、HITL 语义、报告未绑定拒绝导出、
 * 中文/空格路径、无凭据泄漏。
 *
 * 注意：mock 后端只验证 CLI 行为契约；真实链路验收见 e2e.realBackend.test.ts
 * 与 docs/research/M18 报告（真实模型走授权渠道另行执行）。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cliDist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.js");

interface CliRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<CliRun> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliDist, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}), NO_COLOR: "1" },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, stdout, stderr });
    });
  });
}

// ---- mock 后端：实现 CLI 消费的真实 API 契约形状 ----

interface MockRun {
  runId: string;
  projectId: string;
  status: "pending" | "running" | "awaiting_input" | "completed" | "failed" | "cancelled";
  workflowKind: string;
  createdAt: string;
  currentStage?: string;
  error?: { code: string; message: string } | null;
}

interface MockState {
  runs: Map<string, MockRun>;
  projects: Map<string, { title: string; paperSha?: string }>;
  reports: Map<string, Record<string, unknown>>; // runId → report
  workflowStarts: number;
  importCount: number;
  script: "complete" | "fail" | "hitl" | "slow";
}

let server: Server;
let port = 0;
let state: MockState;
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function send(res: ServerResponse, status: number, body: unknown, contentType = "application/json; charset=utf-8"): void {
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function advanceRun(run: MockRun): Promise<void> {
  if (state.script === "fail") {
    run.status = "failed";
    run.error = { code: "STAGE_FAILED", message: "review.sections 模型调用失败（合成）" };
    return;
  }
  if (state.script === "hitl") {
    run.status = "awaiting_input";
    run.currentStage = "hitl.something";
    return;
  }
  run.status = "completed";
  state.reports.set(run.runId, {
    schemaVersion: 1,
    kind: "existing_paper_review",
    round: 1,
    runId: run.runId,
    generatedAt: new Date().toISOString(),
    citationSemanticMode: "off",
    paper: { title: "合成测试论文", pageCount: 3 },
    review: {
      sectionsReviewed: 3,
      sectionsTotal: 3,
      findingsTotal: 2,
      bySeverity: { critical: 1, minor: 1 },
      coverage: {
        reviewableSections: 3,
        reviewed: 3,
        skipped: 0,
        failed: 0,
        complete: true,
        // 正文覆盖清单 + 未评估项 + 本次 run 的能力边界（与 Web / 导出同一 schema）
        textCoverage: { totalTextChars: 9000, reviewedChars: 9000, skippedChars: 0, failedChars: 0, unreviewed: [] },
        notEvaluated: ["visual-content"],
        capabilityBoundary: { citationSemanticVerification: "off", researchEvidenceConnected: false, visualContentEvaluated: false },
      },
      // 结论状态汇总（与逐条标记同一来源；additive——旧报告没有）
      assessment: { visualCheckPending: 2, visualCheckPendingBySeverity: { critical: 0, major: 1, minor: 1, info: 0 }, selfDeclaredUnverifiable: 1, evidenceGap: 1 },
    },
    citationIntegrity: {},
    findings: [],
  });
}

beforeAll(async () => {
  state = { runs: new Map(), projects: new Map(), reports: new Map(), workflowStarts: 0, importCount: 0, script: "complete" };
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    try {
      if (path === "/health") {
        send(res, 200, { status: "ok", runtime: { ok: true, status: "healthy" } });
        return;
      }
      if (path === "/api/runtime/status") {
        send(res, 200, {
          status: {
            runtime: { phase: "healthy", version: "1.0.1" },
            model: { phase: "configured", model: "test/model" },
            tools: { pdfParser: { phase: "ready" } },
          },
        });
        return;
      }
      if (path === "/api/settings/model") {
        send(res, 200, {
          settings: { model: "test/model", configurationSource: "stored", apiKeyConfigured: true, apiKeySource: "stored", modelPhase: "configured" },
        });
        return;
      }
      if (path === "/api/projects/import-paper" && method === "POST") {
        state.importCount += 1;
        const body = JSON.parse((await readBody(req)).toString("utf8")) as { fileName: string; contentBase64: string };
        const bytes = Buffer.from(body.contentBase64, "base64");
        const projectId = `p-mock${state.importCount}`;
        state.projects.set(projectId, { title: "导入论文", paperSha: createHash("sha256").update(bytes).digest("hex").slice(0, 12) });
        send(res, 201, { project: { id: projectId, title: "合成测试论文" }, titleSource: "pdf", document: { sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 12) } });
        return;
      }
      let match = /^\/api\/projects\/([a-z0-9-]+)\/paper$/.exec(path);
      if (match && method === "GET") {
        const project = state.projects.get(match[1]!);
        if (project === undefined) {
          send(res, 404, { status: "error", error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
          return;
        }
        send(res, 200, { document: project.paperSha === undefined ? null : { sha256: project.paperSha } });
        return;
      }
      match = /^\/api\/projects\/([a-z0-9-]+)\/paper\/pdf$/.exec(path);
      if (match && method === "POST") {
        const project = state.projects.get(match[1]!);
        const body = JSON.parse((await readBody(req)).toString("utf8")) as { fileName: string; contentBase64: string };
        const sha = createHash("sha256").update(Buffer.from(body.contentBase64, "base64")).digest("hex");
        const unchanged = project?.paperSha === sha.slice(0, 12);
        if (project !== undefined) project.paperSha = sha.slice(0, 12);
        send(res, 201, { document: { sha256: sha.slice(0, 12) }, unchanged });
        return;
      }
      match = /^\/api\/projects\/([a-z0-9-]+)\/workflows$/.exec(path);
      if (match && method === "POST") {
        state.workflowStarts += 1;
        const runId = `run-mock${state.workflowStarts}`;
        const run: MockRun = { runId, projectId: match[1]!, status: "running", workflowKind: "existing_paper_review", createdAt: new Date().toISOString() };
        state.runs.set(runId, run);
        // 慢速脚本：保持 running 供超时测试
        if (state.script !== "slow") await advanceRun(run);
        send(res, 202, { runId, status: run.status, workflowKind: run.workflowKind });
        return;
      }
      match = /^\/api\/runs\/([a-z0-9-]+)$/.exec(path);
      if (match && method === "GET") {
        const run = state.runs.get(match[1]!);
        if (run === undefined) {
          send(res, 404, { status: "error", error: { code: "WORKFLOW_NOT_FOUND", message: "run 不存在" } });
          return;
        }
        send(res, 200, { run: { ...run, updatedAt: run.createdAt, ...(run.error !== undefined ? { error: run.error } : {}) } });
        return;
      }
      match = /^\/api\/runs\/([a-z0-9-]+)\/report$/.exec(path);
      if (match && method === "GET") {
        const run = state.runs.get(match[1]!);
        if (run === undefined) {
          send(res, 404, { status: "error", error: { code: "WORKFLOW_NOT_FOUND", message: "run 不存在" } });
          return;
        }
        const report = state.reports.get(run.runId) ?? null;
        send(res, 200, { report, ...(report !== null ? { round: 1 } : {}), runId: run.runId, projectId: run.projectId, workflowKind: run.workflowKind, runStatus: run.status });
        return;
      }
      match = /^\/api\/runs\/([a-z0-9-]+)\/report\/export\.md$/.exec(path);
      if (match && method === "GET") {
        const run = state.runs.get(match[1]!);
        const report = run !== undefined ? state.reports.get(run.runId) : undefined;
        if (report === undefined) {
          send(res, 404, { status: "error", error: { code: "NOT_FOUND", message: "该 run 没有绑定的 Review 报告" } });
          return;
        }
        send(res, 200, `# PaperTeam Review Report\n\n- Review Run：${run!.runId}（completed）\n\n合成内容。\n`, "text/markdown; charset=utf-8");
        return;
      }
      send(res, 404, { status: "not_found", path });
    } catch (error) {
      send(res, 500, { status: "error", error: { code: "INTERNAL_ERROR", message: String(error) } });
    }
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
});

let workDir: string;
let pdfPath: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "paperteam-cli-contract-"));
  cleanups.push(() => rm(workDir, { recursive: true, force: true }));
  // 中文 + 空格目录与文件名
  const paperDir = join(workDir, "论文 目录");
  await mkdir(paperDir, { recursive: true });
  pdfPath = join(paperDir, "投稿 初稿.pdf");
  await writeFile(pdfPath, Buffer.concat([Buffer.from("%PDF-1.5\n"), Buffer.alloc(2048, 0x61)]));
});

const BASE = () => ["--base-url", `http://127.0.0.1:${port}`];

describe("CLI 参数与帮助", () => {
  it("--help / --version 输出标准文本（退出 0）", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("paperteam");
    expect(help.stdout).toContain("review");
    const version = await runCli(["--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout).toMatch(/^paperteam \d+\.\d+\.\d+/);
  });

  it("未知命令 / 未知 flag / 缺参数 → 退出 2（USAGE）", async () => {
    expect((await runCli(["frobnicate"])).exitCode).toBe(2);
    expect((await runCli(["review", pdfPath, "--out", "x", "--nope"])).exitCode).toBe(2);
    expect((await runCli(["review", pdfPath])).exitCode).toBe(2);
    expect((await runCli(["runs", "status"])).exitCode).toBe(2);
    // --json 模式下错误同样是单 JSON 对象
    const jsonError = await runCli(["frobnicate", "--json"]);
    expect(jsonError.exitCode).toBe(2);
    const parsed = JSON.parse(jsonError.stdout) as Record<string, unknown>;
    expect(parsed["ok"]).toBe(false);
    expect((parsed["error"] as Record<string, unknown>)["code"]).toBe("USAGE");
  });

  it("非法枚举值 → 退出 2", async () => {
    const result = await runCli(["review", pdfPath, "--out", join(workDir, "o1"), "--citation-semantic-mode", "banana", ...BASE()]);
    expect(result.exitCode).toBe(2);
  });
});

describe("服务与配置", () => {
  it("后端不可达 → 退出 1 + BACKEND_UNREACHABLE（不泄漏任何凭据）", async () => {
    const result = await runCli(["doctor", "--json", "--base-url", "http://127.0.0.1:9"], { timeoutMs: 120_000 });
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["ok"]).toBe(true); // doctor 操作本身成功（结构化结果）
    expect(parsed["failedChecks"]).toContain("backend");
    expect(result.stdout).not.toMatch(/api[_-]?key|sk-[a-zA-Z0-9]/i);
  });

  it("doctor --json：后端健康 → 全 pass、退出 0", async () => {
    const result = await runCli(["doctor", "--json", ...BASE()]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["summary"]).toBe("PASS");
    const checks = parsed["checks"] as Array<Record<string, unknown>>;
    expect(checks.map((check) => check["id"])).toEqual(["node", "backend", "runtime", "model", "pdf-parser", "model-auth"]);
  });
});

describe("review 状态机与输出契约", () => {
  it("异步提交：退出 0、stdout 单 JSON、runStatus=running、不等待", async () => {
    const out = join(workDir, "async-out");
    const result = await runCli(["review", pdfPath, "--out", out, "--json", ...BASE()]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed["schemaVersion"]).toBe("1");
    expect(parsed["command"]).toBe("review");
    expect(parsed["ok"]).toBe(true);
    expect(parsed["runStatus"]).toBe("completed"); // mock 立即推进
    expect(parsed["reportStatus"]).toBe("pending"); // 未 --wait 不导出
    expect((parsed["input"] as Record<string, unknown>)["sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(String(parsed["nextStep"])).toContain("runs wait");
  });

  it("--wait：完成 → 导出 Markdown + JSON（真实绝对路径）；不重复启动 run", async () => {
    const before = state.workflowStarts;
    const out = join(workDir, "wait-out 中文");
    const result = await runCli(["review", pdfPath, "--out", out, "--wait", "--json", ...BASE()]);
    expect(result.exitCode).toBe(0);
    expect(state.workflowStarts).toBe(before + 1); // 恰好一个新 run
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["reportStatus"]).toBe("available");
    const artifacts = parsed["artifacts"] as Record<string, string>;
    expect(artifacts["markdown"]).toContain(out);
    const markdown = await readFile(artifacts["markdown"]!, "utf8");
    expect(markdown).toContain("# PaperTeam Review Report");
    const reportJson = JSON.parse(await readFile(artifacts["json"]!, "utf8")) as Record<string, unknown>;
    expect(reportJson["kind"]).toBe("existing_paper_review");
    const coverage = (parsed["report"] as Record<string, unknown>)["coverage"] as Record<string, unknown>;
    expect(coverage["notEvaluated"]).toContain("visual_layout");
    // 正文覆盖清单与报告自带的能力边界原样透出（CLI 不改数字；notEvaluated = CLI 恒列 ∪ 报告自带）
    expect(coverage["textCoverage"]).toEqual({ totalTextChars: 9000, reviewedChars: 9000, skippedChars: 0, failedChars: 0, unreviewed: [] });
    expect(coverage["notEvaluated"]).toContain("visual-content");
    expect(coverage["capabilityBoundary"]).toEqual({ citationSemanticVerification: "off", researchEvidenceConnected: false, visualContentEvaluated: false });
    // 结论状态汇总原样透出（CLI 不改数字）：CLI 结果里的 review.assessment 与落盘 JSON 里的一致
    const cliReview = (parsed["report"] as Record<string, unknown>)["review"] as Record<string, unknown>;
    expect(cliReview).toMatchObject({
      findingsTotal: 2,
      assessment: { visualCheckPending: 2, visualCheckPendingBySeverity: { critical: 0, major: 1, minor: 1, info: 0 }, selfDeclaredUnverifiable: 1, evidenceGap: 1 },
    });
    expect(cliReview["assessment"]).toEqual((reportJson["review"] as Record<string, unknown>)["assessment"]);
  });

  it("报告没有 assessment（守卫上线前的旧报告）→ CLI 结果的 review 里不出现该字段（不捏造）", async () => {
    // 先正常跑一次拿到 run / project，再把该 run 的报告换成旧格式（review 里没有 assessment）
    const seeded = JSON.parse(
      (await runCli(["review", pdfPath, "--out", join(workDir, "legacy-seed"), "--wait", "--json", ...BASE()])).stdout,
    ) as Record<string, unknown>;
    const stored = state.reports.get(seeded["runId"] as string)!;
    const { assessment: _drop, ...legacyReview } = stored["review"] as Record<string, unknown>;
    void _drop;
    stored["review"] = legacyReview;
    const result = await runCli([
      "review",
      "export",
      "--project",
      seeded["projectId"] as string,
      "--run",
      seeded["runId"] as string,
      "--out",
      join(workDir, "legacy-assessment"),
      "--json",
      ...BASE(),
    ]);
    expect(result.exitCode).toBe(0);
    const review = (JSON.parse(result.stdout) as Record<string, unknown>)["report"] as Record<string, unknown>;
    expect((review["review"] as Record<string, unknown>)["findingsTotal"]).toBe(2);
    expect("assessment" in (review["review"] as Record<string, unknown>)).toBe(false);
  });

  it("导出幂等：同 run 再导出（review export）→ 不覆盖、退出 0", async () => {
    const parsed = JSON.parse((await runCli(["review", pdfPath, "--out", join(workDir, "idem"), "--wait", "--json", ...BASE()])).stdout) as Record<string, unknown>;
    const runId = parsed["runId"] as string;
    const projectId = parsed["projectId"] as string;
    const out = join(workDir, "idem");
    const first = await runCli(["review", "export", "--project", projectId, "--run", runId, "--out", out, "--json", ...BASE()]);
    expect(first.exitCode).toBe(0);
    const second = await runCli(["review", "export", "--project", projectId, "--run", runId, "--out", out, "--json", ...BASE()]);
    expect(second.exitCode).toBe(0); // 内容相同 → 幂等跳过
  });

  it("导出冲突：目标文件被改成不同内容 → FILE_CONFLICT 退出 1", async () => {
    const parsed = JSON.parse((await runCli(["review", pdfPath, "--out", join(workDir, "conflict"), "--wait", "--json", ...BASE()])).stdout) as Record<string, unknown>;
    const runId = parsed["runId"] as string;
    const projectId = parsed["projectId"] as string;
    const out = join(workDir, "conflict");
    const artifacts = parsed["artifacts"] as Record<string, string>;
    await writeFile(artifacts["markdown"]!, "# 被篡改的内容\n", "utf8");
    const result = await runCli(["review", "export", "--project", projectId, "--run", runId, "--out", out, "--json", ...BASE()]);
    expect(result.exitCode).toBe(1);
    expect(((JSON.parse(result.stdout) as Record<string, unknown>)["error"] as Record<string, unknown>)["code"]).toBe("FILE_CONFLICT");
  });

  it("run 失败：review --wait → RUN_FAILED 退出 1；runs status 查询本身 → 退出 0 且带 runError 字段", async () => {
    state.script = "fail";
    try {
      const result = await runCli(["review", pdfPath, "--out", join(workDir, "fail-out"), "--wait", "--json", ...BASE()]);
      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect((parsed["error"] as Record<string, unknown>)["code"]).toBe("RUN_FAILED");

      const failedRunId = parsed["runId"] as string;
      const status = await runCli(["runs", "status", failedRunId, "--json", ...BASE()]);
      expect(status.exitCode).toBe(0);
      const statusParsed = JSON.parse(status.stdout) as Record<string, unknown>;
      expect((statusParsed["run"] as Record<string, unknown>)["status"]).toBe("failed");
    } finally {
      state.script = "complete";
    }
  });

  it("HITL：review --wait → AWAITING_INPUT 退出 3", async () => {
    state.script = "hitl";
    try {
      const result = await runCli(["review", pdfPath, "--out", join(workDir, "hitl-out"), "--wait", "--json", ...BASE()]);
      expect(result.exitCode).toBe(3);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect((parsed["error"] as Record<string, unknown>)["code"]).toBe("AWAITING_INPUT");
    } finally {
      state.script = "complete";
    }
  });

  it("报告未绑定 run（旧 run 被覆盖）→ REPORT_NOT_BOUND 退出 4，不导出", async () => {
    // 两个 run；第二个覆盖报告后，第一个 run 的绑定消失（mock：reports per runId）
    // 构造未绑定场景：手动删掉第一个 run 的报告
    const first = JSON.parse((await runCli(["review", pdfPath, "--out", join(workDir, "unbind"), "--wait", "--json", ...BASE()])).stdout) as Record<string, unknown>;
    state.reports.delete(first["runId"] as string);
    const result = await runCli(["review", "export", "--project", first["projectId"] as string, "--run", first["runId"] as string, "--out", join(workDir, "unbind2"), "--json", ...BASE()]);
    expect(result.exitCode).toBe(4);
    expect(((JSON.parse(result.stdout) as Record<string, unknown>)["error"] as Record<string, unknown>)["code"]).toBe("REPORT_NOT_BOUND");
  });

  it("等待超时 → WAIT_TIMEOUT 退出 5，输出 runId 与恢复方法；run 未被取消", async () => {
    state.script = "slow";
    try {
      const result = await runCli(["review", pdfPath, "--out", join(workDir, "slow-out"), "--wait", "--timeout", "2", "--json", ...BASE()]);
      expect(result.exitCode).toBe(5);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      const error = parsed["error"] as Record<string, unknown>;
      expect(error["code"]).toBe("WAIT_TIMEOUT");
      expect(String(error["hint"])).toContain("runs wait");
      expect(typeof parsed["runId"]).toBe("string");
    } finally {
      state.script = "complete";
    }
  });
});

describe("--project 复用与稿件身份", () => {
  it("同内容 → 幂等上传；不同内容且未 --replace-paper → USAGE 退出 2", async () => {
    const first = JSON.parse((await runCli(["review", pdfPath, "--out", join(workDir, "reuse"), "--wait", "--json", ...BASE()])).stdout) as Record<string, unknown>;
    const projectId = first["projectId"] as string;
    const same = await runCli(["review", pdfPath, "--out", join(workDir, "reuse2"), "--project", projectId, "--wait", "--json", ...BASE()]);
    expect(same.exitCode).toBe(0);

    const otherPdf = join(workDir, "另一篇 论文.pdf");
    await writeFile(otherPdf, Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(1024, 0x62)]));
    const rejected = await runCli(["review", otherPdf, "--out", join(workDir, "reuse3"), "--project", projectId, "--json", ...BASE()]);
    expect(rejected.exitCode).toBe(2);
    expect(((JSON.parse(rejected.stdout) as Record<string, unknown>)["error"] as Record<string, unknown>)["code"]).toBe("USAGE");
    // 显式 --replace-paper → 放行（作者决定）
    const replaced = await runCli(["review", otherPdf, "--out", join(workDir, "reuse4"), "--project", projectId, "--json", ...BASE(), "--replace-paper"]);
    expect(replaced.exitCode).toBe(0);
  });
});

describe("只读红线与凭据", () => {
  it("原 PDF 字节不变（审稿前后 sha256 一致）", async () => {
    const before = createHash("sha256").update(await readFile(pdfPath)).digest("hex");
    await runCli(["review", pdfPath, "--out", join(workDir, "readonly"), "--wait", "--json", ...BASE()]);
    const after = createHash("sha256").update(await readFile(pdfPath)).digest("hex");
    expect(after).toBe(before);
  });

  it("全部输出无凭据形状泄漏", async () => {
    const result = await runCli(["review", pdfPath, "--out", join(workDir, "creds"), "--wait", "--json", ...BASE()]);
    expect(result.stdout + result.stderr).not.toMatch(/api[_-]?key\s*[:=]|sk-[a-zA-Z0-9]{8,}/i);
  });
});

it("ChatGPT selection reports retained overrides and clears only on --all-roles", async () => {
  const original="other/original";
  const spec="paperteam-chatgpt/gpt-6.3-astra";
  let model=original;
  let overrides:Record<string,string>={writer:original};
  let writes=0;
  const server=createServer(async(req,res)=>{
    res.setHeader("Content-Type","application/json");
    if(req.url==="/api/chatgpt/status"){
      res.end(JSON.stringify({connected:true,models:["gpt-6.3-astra"]}));
      return;
    }
    if(req.url!=="/api/settings/model"){res.writeHead(404).end();return;}
    if(req.method==="PUT"){
      const body=JSON.parse((await readBody(req)).toString("utf8"));
      model=body.model;
      overrides=body.agents??overrides;
      writes++;
    }
    const agents=["writer","academicReviewer"].map(key=>({key,override:overrides[key],effective:overrides[key]??model}));
    res.end(JSON.stringify({settings:{agents,model}}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const address=server.address();
    if(!address||typeof address==="string") throw new Error("port");
    const select=(...flags:string[])=>runCli(["chatgpt","select","--model","GPT-6.3-Astra","--base-url","http://127.0.0.1:"+address.port,"--json",...flags]);
    expect(JSON.parse((await select()).stdout)).toMatchObject({
      ok:true,warning:expect.stringContaining("--all-roles"),effectiveRoles:{writer:original,academicReviewer:spec},
    });
    expect((await select("--role","writer","--all-roles")).exitCode).toBe(2);
    expect(writes).toBe(1);
    expect(JSON.parse((await select("--all-roles")).stdout)).toMatchObject({
      ok:true,effectiveDefault:spec,effectiveRoles:{writer:spec,academicReviewer:spec},
    });
    expect(overrides).toEqual({});
  } finally { server.close(); }
}, 20000);
