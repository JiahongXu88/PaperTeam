/**
 * 真实后端 E2E（scripted runtime）：CLI bin → 真实 HTTP 服务 → 真实编排器 /
 * checkpoint / 持久化产物 → run-scoped 报告导出。模型输出经 PAPERTEAM_TEST_RUNTIME
 * =scripted 确定性脚本化（真实模型验收单独执行并记录，不混入本测试）。
 *
 * 前置（缺失即整体 skip，明确标注）：backend/dist/index.js 已构建。
 * 离线确定性：CITATION_METADATA_ENABLED=0（引用元数据核验不外呼）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { BackendClient } from "../src/client.js";
import { runReviewCommand } from "../src/commands/review.js";
import { createReporter } from "../src/output.js";
import { buildDeterministicZip } from "../src/zip.js";
import { createHash } from "node:crypto";
import { access, cp, writeFile, mkdir, copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cliDist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const backendDist = resolve(dirname(fileURLToPath(import.meta.url)), "../../backend/dist/index.js");
const fixturePdf = resolve(dirname(fileURLToPath(import.meta.url)), "../../backend/test/fixtures/pdf/attention.pdf");

async function exists(path: string): Promise<boolean> {
  await access(path);
  return true;
}
const backendAvailable = await exists(backendDist).then(() => true, () => false);
const cliAvailable = await exists(cliDist).then(() => true, () => false);
const e2eEnabled = backendAvailable && cliAvailable;

describe.skipIf(!e2eEnabled)("CLI 真实后端 E2E（scripted runtime）", () => {
  let backend: ChildProcess | undefined;
  let runtimeRoot: string;
  let workDir: string;
  let pdfPath: string;
  let port = 0;
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    if (backend !== undefined && backend.exitCode === null) {
      backend.kill();
      await new Promise<void>((resolvePromise) => {
        backend!.once("exit", () => resolvePromise());
        setTimeout(() => resolvePromise(), 5_000).unref();
      });
    }
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function runCli(args: readonly string[], options: { cwd?: string } = {}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [cliDist, ...args, "--base-url", `http://127.0.0.1:${port}`], {
        cwd: options.cwd,
        env: { ...process.env, NO_COLOR: "1" },
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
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

  beforeAll(async () => {
    runtimeRoot = await mkdtemp(join(tmpdir(), "paperteam-cli-e2e-root-"));
    workDir = await mkdtemp(join(tmpdir(), "paperteam-cli-e2e-work-"));
    const initialRoot=runtimeRoot;
    cleanups.push(() => rm(initialRoot, { recursive: true, force: true }));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    // 中文 + 空格文件名（真实 PDF 夹具字节）
    pdfPath = join(workDir, "合成 稿件.pdf");
    await copyFile(fixturePdf, pdfPath);

    await startBackend();
  }, 120_000);

  async function startBackend() {
    // 空闲端口探测
    const probe = spawn(process.execPath, ["-e", "require('node:net').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port);process.exit(0);})"]);
    const portOutput = await new Promise<string>((resolvePromise) => {
      let text = "";
      probe.stdout!.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      probe.on("close", () => resolvePromise(text.trim()));
    });
    port = Number.parseInt(portOutput, 10);

    backend = spawn(process.execPath, [backendDist], {
      cwd: runtimeRoot,
      env: {
        ...process.env,
        PAPERTEAM_PORT: String(port),
        PAPERTEAM_RUNTIME_ROOT: runtimeRoot,
        // 项目数据根显式指向临时目录（缺省是相对 cwd 的 ./projects）
        PROJECTS_ROOT: join(runtimeRoot, "projects"),
        PAPERTEAM_TEST_RUNTIME: "scripted",
        PAPERTEAM_RESEARCH_EGRESS: "deny",
        CITATION_METADATA_ENABLED: "0",
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let backendLog = "";
    backend.stdout!.on("data", (chunk: Buffer) => {
      backendLog += chunk.toString("utf8");
    });
    backend.stderr!.on("data", (chunk: Buffer) => {
      backendLog += chunk.toString("utf8");
    });
    // 等待 /health 就绪
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) break;
      } catch {
        // 未就绪
      }
      if (Date.now() > deadline) {
        throw new Error(`后端未在 90s 内就绪。日志：\n${backendLog.slice(-2_000)}`);
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    }
  }

  it("doctor --json：真实后端 scripted runtime；临时 root 无模型配置时 model 检查如实 FAIL", async () => {
    const result = await runCli(["doctor", "--json"]);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    const checks = Object.fromEntries(
      (parsed["checks"] as Array<Record<string, unknown>>).map((check) => [check["id"], check]),
    ) as Record<string, Record<string, unknown>>;
    expect(checks["backend"]!["status"]).toBe("pass");
    expect(checks["runtime"]!["status"]).toBe("pass");
    // 临时 runtime root 未配置模型 → model / model-auth 如实失败（不是 doctor 故障）；
    // 退出码 1 表达结论；真实模型配置下的 doctor 见验收记录
    const failed = parsed["failedChecks"] as string[];
    for (const id of failed) {
      expect(["model", "model-auth", "pdf-parser"]).toContain(id);
    }
    expect([0, 1]).toContain(result.exitCode);
  }, 120_000);

  it("CLI LaTeX project, external comment and version inventory",async()=>{
    const archive=join(workDir,"中文 工程.zip");
    const note=join(workDir,"外审 意见.txt");
    await writeFile(archive,buildDeterministicZip([{path:"main.tex",data:Buffer.from("\\documentclass{article}\n\\title{Synthetic}\n\\begin{document}\n\\section{Introduction}\nA controlled synthetic fixture.\n\\end{document}\n")}]));
    await writeFile(note,"Please simplify the introductory sentence.");
    const invoke=async(...args:string[])=>{
      const r=await runCli(["manuscript",...args,"--json"]);
      expect(r.exitCode,r.stdout+r.stderr).toBe(0);
      return JSON.parse(r.stdout).data;
    };
    const project=(await invoke("import-latex",archive)).project.id;
    await invoke("comment",project,note);
    expect((await invoke("comments",project)).instructions).toHaveLength(1);
    await invoke("versions",project);
    await invoke("artifacts",project);
    await invoke("journal",project,"cjig","research");
    if(process.env["PAPERTEAM_TEST_LOCAL_TEX"]==="1"){
      const built=await invoke("build",project);
      expect(built.draftArtifactId,JSON.stringify(built)).toBeTruthy();
      const target=join(workDir,"下载 稿件.pdf");
      await invoke("download",project,built.draftArtifactId,target);
      expect((await readFile(target)).subarray(0,5).toString()).toBe("%PDF-");
      await invoke("visual",project);
    }
    const rejected=await runCli(["manuscript","gate",project,"--json"]);
    expect(JSON.parse(rejected.stdout).backendCode).toBe("INVALID_REQUEST");
    await invoke("review",project);
    await invoke("gate",project);
    const versions=await invoke("versions",project);
    const first=String(versions.current);
    // Simulate an author saving an edit in the isolated synthetic working tree.
    const tex=join(runtimeRoot,"projects",project,"manuscript","main.tex");
    const original=await readFile(tex,"utf8");
    await writeFile(tex,original.replace("controlled synthetic","revised synthetic"));
    await invoke("review",project);
    const after=await invoke("versions",project);
    expect(after.current).toBeGreaterThan(versions.current);
    await invoke("compare",project,first,String(after.current));
    await invoke("restore",project,first);
    const restored=await invoke("versions",project);
    expect(restored.current).toBeGreaterThan(after.current);
    expect(await readFile(tex,"utf8")).toBe(original);
    const job=await invoke("improve",project,"apply_once");
    const waited=await runCli(["runs","wait",job.runId,"--timeout","45","--json"]);
    const pending=JSON.parse(waited.stdout).run;
    expect(pending?.status,waited.stdout).toBe("awaiting_input");
    const decision=join(workDir,"取消决定.json");
    const request={runId:job.runId,stageId:pending.awaiting.stageId,updatedAt:pending.updatedAt,decision:"cancel"};
    await writeFile(decision,JSON.stringify({...request,updatedAt:"stale"}));
    expect((await runCli(["runs","resume",job.runId,decision,"--json"])).exitCode).toBe(2);
    await writeFile(decision,JSON.stringify(request));
    const resumed=await runCli(["runs","resume",job.runId,decision,"--json"]);
    expect(JSON.parse(resumed.stdout).run?.status,resumed.stdout).toBe("cancelled");
    const cancel=await runCli(["runs","cancel",job.runId,"--json"]);
    expect(cancel.exitCode,cancel.stdout).toBe(0);
  },90000);

  it("ChatGPT local registration and denied consent without external requests", async () => {
    const plan = async (op:string) => JSON.parse((await runCli(["chatgpt",op,"--json"])).stdout);
    expect((await plan("status")).connected).toBe(false);
    const login = await plan("login");
    const auth = new URL(login.url);
    expect(auth.origin).toBe("https://auth.openai.com");
    expect(auth.searchParams.get("agent_name_hint")).toBe("PaperTeam");
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("127.0.0.1");
    callback.searchParams.set("error","access_denied");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state",auth.searchParams.get("state")!);
    await fetch(callback);
    expect(await plan("status")).toMatchObject({connected:false,problem:"CONSENT_DENIED"});
    expect((await plan("logout")).ok).toBe(true);
  },30000);

  it("review --wait 全链路：导入 → run → 完成 → run-scoped 导出（真实编排器与持久化）", { timeout: 300_000, retry: 0 }, async () => {
    const outDir = join(workDir, "导出 目录");
    const result = await runCli(["review", pdfPath, "--submission", "--out", outDir, "--wait", "--json"], { cwd: tmpdir() });
    expect(result.stderr).not.toContain("BACKEND_UNREACHABLE");
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    if (parsed["ok"] !== true) {
      throw new Error(`review 失败：${JSON.stringify(parsed["error"])}\nstderr：${result.stderr.slice(-2_000)}`);
    }
    expect(parsed["reportStatus"]).toBe("available");
    expect(parsed["runStatus"]).toBe("completed");
    const artifacts = parsed["artifacts"] as Record<string, string>;
    const markdown = await readFile(artifacts["markdown"]!, "utf8");
    expect(markdown).toContain("PaperTeam Review Report");
    expect(markdown).toContain(String(parsed["runId"]));
    const report = JSON.parse(await readFile(artifacts["json"]!, "utf8")) as Record<string, unknown>;
    expect(report["runId"]).toBe(parsed["runId"]);
    expect(report["reviewModes"]).toMatchObject({profile:"submission",sectionLimit:80,citationRequested:"full",visual:"not_evaluated"});
    expect(report["kind"]).toBe("existing_paper_review");
    const policy = await runCli(["egress","--json"]);
    expect(JSON.parse(policy.stdout).data.researchFetch).toBe("deny");
    const summary = await runCli(["handoff",artifacts["json"]!,"--json"]);
    expect(JSON.parse(summary.stdout).data.findings).toBeGreaterThanOrEqual(0);
    expect(summary.stdout).not.toContain(String(parsed["runId"]));
    expect(summary.stdout).not.toContain("合成 稿件");
    // 输入哈希与磁盘事实一致
    const input = parsed["input"] as Record<string, unknown>;
    expect(input["sha256"]).toBe(createHash("sha256").update(await readFile(pdfPath)).digest("hex"));
    // 原 PDF 字节不变（只读红线）
    expect(createHash("sha256").update(await readFile(pdfPath)).digest("hex")).toBe(input["sha256"]);
  });

  it("lost workflow response recovers only the matching run; --again starts a new one",async()=>{
    const outDir=join(workDir,"lost-response");
    let accepted="";
    const client=new BackendClient({baseUrl:"http://127.0.0.1:"+port,fetchImpl:async(input,init)=>{
      const response=await fetch(input,init);
      if(String(input).endsWith("/workflows")){
        accepted=((await response.json()) as {runId:string}).runId;
        throw new Error("lost acknowledgement");
      }
      return response;
    }});
    await expect(runReviewCommand(client,{pdfPath,outDir,wait:true,replacePaper:false,priorityView:false,reporter:createReporter(true)})).rejects.toThrow();
    expect(accepted).toBeTruthy();
    const args=["review",pdfPath,"--out",outDir,"--wait","--json"];
    const resumed=await runCli(args);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ok:true,runId:accepted,recovered:true});
    const repeated=JSON.parse((await runCli(args)).stdout);
    expect(repeated.runId).toBe(accepted);
    const rerun=JSON.parse((await runCli([...args,"--again"])).stdout);
    expect(rerun.ok).toBe(true);
    expect(rerun.runId).not.toBe(accepted);
  },90000);

  it("断连恢复视角：runs status / review export 从不同目录重新查询（不重复启动 run）", { timeout: 120_000 }, async () => {
    // 先跑一轮拿 runId
    const first = await runCli(["review", pdfPath, "--out", join(workDir, "resume-out"), "--wait", "--json"]);
    const parsed = JSON.parse(first.stdout) as Record<string, unknown>;
    const runId = parsed["runId"] as string;
    const projectId = parsed["projectId"] as string;

    const second = await runCli(["review", pdfPath, "--out", join(workDir,"second"), "--wait", "--json"]);
    const other = JSON.parse(second.stdout).projectId as string;
    expect(other).not.toBe(projectId);
    const exp = (id:string, dir:string) => runCli(["review","export","--project",id,"--run",runId,"--out",join(workDir,dir),"--json"]);
    expect.soft((await exp(other,"wrong")).exitCode).toBe(1);
    expect.soft(await exists(join(workDir,"wrong")).catch(()=>false)).toBe(false);
    expect.soft((await exp(projectId,"resume-out")).exitCode).toBe(0);
    await mkdir(join(workDir,"conflict"));
    await writeFile(join(workDir,"conflict",runId+".md"),"author");
    expect.soft((await exp(projectId,"conflict")).exitCode).toBe(1);
    expect.soft(await exists(join(workDir,"conflict",runId+".json")).catch(()=>false)).toBe(false);
    const replacement = join(dirname(fixturePdf), "synthetic", "synthetic_en_twocolumn.pdf");
    const replaced = await runCli(["review", replacement, "--project", projectId, "--replace-paper",
      "--out", join(workDir, "replaced"), "--wait", "--json"]);
    expect(replaced.exitCode, replaced.stdout).toBe(0);
    expect((await exp(projectId, "resume-out")).exitCode).toBe(0);
    // Cold restore of this one synthetic project, without runtime/auth/models.
    const oldRoot=runtimeRoot;
    const restoredRoot=await mkdtemp(join(tmpdir(),"paperteam-restored-"));
    cleanups.push(()=>rm(restoredRoot,{recursive:true,force:true}));
    const stopped=new Promise<void>(resolve=>backend!.once("exit",()=>resolve()));
    backend!.kill();
    await stopped;
    await cp(join(oldRoot,"projects",projectId),join(restoredRoot,"projects",projectId),{recursive:true});
    runtimeRoot=restoredRoot;
    await startBackend();
    expect((await exp(projectId, "resume-out")).exitCode).toBe(0);
    // 从另一个目录查询
    const otherDir = await mkdtemp(join(tmpdir(), "paperteam-cli-e2e-alt-"));
    cleanups.push(() => rm(otherDir, { recursive: true, force: true }));
    const status = await runCli(["runs", "status", runId, "--json"], { cwd: otherDir });
    expect(status.exitCode).toBe(0);
    expect(((JSON.parse(status.stdout) as Record<string, unknown>)["run"] as Record<string, unknown>)["status"]).toBe("completed");

    // run-scoped 导出（不新起 run）
    const exportResult = await runCli(["review", "export", "--project", projectId, "--run", runId, "--out", join(otherDir, "exp"), "--json"], { cwd: otherDir });
    expect(exportResult.exitCode).toBe(0);
    const exported = JSON.parse(exportResult.stdout) as Record<string, unknown>;
    expect((exported["report"] as Record<string, unknown>)["generatedAt"]).toBeTruthy();
  });
});
