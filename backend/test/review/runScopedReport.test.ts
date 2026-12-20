/**
 * M18.0 run-scoped 报告绑定契约测试：
 * - 聚合报告写入 runId；
 * - GET /api/runs/:runId/report 只返回绑定该 run 的报告（含 runStatus 等上下文）；
 * - 同项目第二个 run 保留 r1；
 * - GET /api/runs/:runId/report/export.md 绑定导出 / 未绑定 404 / 非审稿 run 404；
 * - 历史无 runId 报告不匹配任何 run；
 * - 既有 GET /paper-review/export.md 行为保持（且 run 元数据优先按报告 runId 选取）。
 */

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PdfParser, RawPdfExtraction } from "../../src/paper/PdfParser.js";
import type { AgentRuntime, AgentTask, RunAgentInput } from "../../src/runtime/types.js";
import { buildStoreZip } from "../helpers/storeZip.js";
import { startTestStack, type TestStack } from "../helpers/testStack.js";

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function quietRuntime(): AgentRuntime {
  const now = () => new Date().toISOString();
  const plain = async (input: RunAgentInput): Promise<AgentTask> => ({
    taskId: `task-${Math.random().toString(36).slice(2)}`,
    agentId: input.agentId,
    status: "completed",
    createdAt: now(),
    updatedAt: now(),
    output: input.contextScope?.startsWith("review/section/")
      ? JSON.stringify({ findings: [] })
      : "摘要：本节介绍方法。",
  });
  return {
    provider: "pi",
    healthCheck: async () => ({ ok: true, provider: "pi", status: "healthy", detail: "ok", latencyMs: 1, checkedAt: now() }),
    async runAgent(input) {
      return plain(input);
    },
    async startAgent(input) {
      const task = await plain(input);
      return {
        taskId: task.taskId,
        sessionKey: "agent:test:test",
        events: async function* () {},
        cancel: async () => {},
        result: async () => task,
      };
    },
    getTask: () => {
      throw new Error("not implemented");
    },
    close: async () => {},
  };
}

const fakeParser: PdfParser = {
  id: "fake",
  async checkAvailability() {
    return { available: true as const, command: "fake", args: [], pythonVersion: "0", pymupdfVersion: "0" };
  },
  async parseFile(): Promise<RawPdfExtraction> {
    return {
      ok: true,
      parser: { id: "fake", version: "1" },
      pageCount: 2,
      title: "Run Scoped Report Test",
      abstract: "合成摘要。",
      toc: [[1, "Introduction", 1], [1, "References", 2]] as Array<[number, string, number]>,
      blocks: [
        { page: 1, text: "Intro: synthetic content [1]. 与基线 base 相比，ours 的 HOTA 提升了 2.6%。在 DS-B 上，ours 与 base 的 HOTA 提升 2.58 个百分点。" + "x".repeat(600) },
        { page: 2, text: "[1] Synthetic Reference. 2026." },
      ],
      totalChars: 800,
      notes: [],
    };
  },
};

let stack: TestStack;
let projectId: string;

async function waitForTerminal(runId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const run = (await stack.request("GET", `/api/runs/${runId}`)).body["run"] as Record<string, unknown>;
    if (["completed", "failed", "cancelled"].includes(String(run["status"]))) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("run 未在预算内结束");
}

async function startReview(): Promise<string> {
  const started = await stack.request("POST", `/api/projects/${projectId}/workflows`, {
    kind: "existing_paper_review",
    citationSemanticMode: "off",
  });
  expect(started.status).toBe(202);
  const runId = started.body["runId"] as string;
  const run = await waitForTerminal(runId);
  expect(run["status"]).toBe("completed");
  return runId;
}

beforeAll(async () => {
  stack = await startTestStack(quietRuntime(), {
    paperParser: fakeParser,
    registerCleanup: (cleanup) => cleanups.push(cleanup),
  });
  const created = await stack.request("POST", "/api/projects/import-pdf", {
    fileName: "run-scoped.pdf",
    contentBase64: Buffer.from("%PDF-1.5\nrun-scoped-test").toString("base64"),
    goal: "review_only",
  });
  expect(created.status).toBe(201);
  projectId = (created.body["project"] as Record<string, unknown>)["id"] as string;
});

describe("run-scoped 报告绑定（M18.0）", () => {
  it("报告落盘写入 runId；GET /api/runs/:runId/report 返回绑定报告", { timeout: 90_000 }, async () => {
    const runId = await startReview();
    const reportOnDisk = JSON.parse(
      await readFile(join(stack.root, projectId, "reviews", "existing-review-r1.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(reportOnDisk["runId"]).toBe(runId);

    const response = await stack.request("GET", `/api/runs/${runId}/report`);
    expect(response.status).toBe(200);
    const body = response.body as Record<string, unknown>;
    expect(body["runId"]).toBe(runId);
    expect(body["round"]).toBe(1);
    expect(body["projectId"]).toBe(projectId);
    expect(body["runStatus"]).toBe("completed");
    expect((body["report"] as Record<string, unknown>)["runId"]).toBe(runId);
  });

  it("绑定 run 的 export.md：200 + text/markdown；同项目重跑保留旧轮字节", { timeout: 120_000 }, async () => {
    const firstRunId = await startReview();
    const firstExport = await fetch(`http://127.0.0.1:${stack.port()}/api/runs/${firstRunId}/report/export.md`);
    expect(firstExport.status).toBe(200);
    expect(firstExport.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    const original = await firstExport.text();
    const before = await stack.request("GET", "/api/runs/" + firstRunId + "/report");
    expect(original).toContain("PaperTeam Review Report");

    // 第二个 run：同项目重跑 → 独立轮次
    const secondRunId = await startReview();
    const secondExport = await fetch(`http://127.0.0.1:${stack.port()}/api/runs/${secondRunId}/report/export.md`);
    expect(secondExport.status).toBe(200);

    // 旧 run 仍可独立寻址
    const staleReport = await stack.request("GET", `/api/runs/${firstRunId}/report`);
    expect(staleReport.status).toBe(200);
    expect(staleReport.body["report"]).toEqual(before.body["report"]);
    expect(staleReport.body["report"]).toMatchObject({runId:firstRunId});

    const staleExport = await fetch(`http://127.0.0.1:${stack.port()}/api/runs/${firstRunId}/report/export.md`);
    expect(staleExport.status).toBe(200);
    expect(await staleExport.text()).toBe(original);
  });

  it("binds current numeric evidence, rejects missing versions and locates a planted error", async () => {
    const path = "/api/projects/"+projectId;
    const start = (reviewEvidence:string)=>stack.request("POST",path+"/workflows",{kind:"existing_paper_review",reviewEvidence});
    expect((await start("both")).status).toBe(400);
    const zip=buildStoreZip([
      {path:"baseline/summary.csv",data:"method,dataset,protocol,HOTA (%)\nbase,DS-A,TrackEval-v1,47.250\n"},
      {path:"main/other.csv",data:"method,dataset,protocol,HOTA (%)\nours,DS-B,TrackEval-v1,70.5\n"},
      {path:"main/summary.csv",data:"method,dataset,protocol,HOTA (%)\nours,DS-A,TrackEval-v1,49.830\n"},
    ]);
    const api=path+"/experiment-packages";
    const uploaded=await fetch("http://127.0.0.1:"+stack.port()+api,{method:"POST",headers:{"Content-Type":"application/zip","X-Package-Name":"fixture.zip"},body:zip});
    expect(uploaded.status).toBe(201);
    const id=((await uploaded.json()) as {package:{packageId:string}}).package.packageId;
    expect((await stack.request("POST",api+"/"+id+"/confirm",{groupIds:["main","baseline"]})).status).toBe(200);
    expect((await stack.request("POST",api+"/snapshots",{})).status).toBe(201);
    const response=await start("numeric");
    expect(response.status).toBe(202);
    const runId=response.body["runId"] as string;
    expect((await waitForTerminal(runId))["status"]).toBe("completed");
    const result=await stack.request("GET","/api/runs/"+runId+"/report");
    expect(result.body["report"]).toMatchObject({evidenceAudit:{runId,status:"partial",binding:{numeric:{id:"efs-0001"}},
      numeric:{findings:[{file:expect.stringMatching(/^p1/),operandLocators:expect.arrayContaining([expect.any(String)])},{code:"EXP_DELTA_WITHOUT_COMPARISON",severity:"major"}]}}});
  },60000);

  it("非 existing_paper_review run → 404；不存在的 run → 404；POST → 405", { timeout: 60_000 }, async () => {
    const created = await stack.request("POST", "/api/projects", { title: "非审稿项目", researchIdea: "idea" });
    const otherProjectId = (created.body["project"] as Record<string, unknown>)["id"] as string;
    const started = await stack.request("POST", `/api/projects/${otherProjectId}/workflows`, { kind: "idea_to_paper" });
    expect(started.status).toBe(202);
    const otherRunId = started.body["runId"] as string;
    await stack.request("POST", `/api/runs/${otherRunId}/cancel`, {});

    const wrongKind = await stack.request("GET", `/api/runs/${otherRunId}/report`);
    expect(wrongKind.status).toBe(404);

    const missing = await stack.request("GET", "/api/runs/run-does-not-exist/report");
    expect(missing.status).toBe(404);

    const post = await stack.request("POST", `/api/runs/${otherRunId}/report`, {});
    expect(post.status).toBe(405);
  });

  it("历史无 runId 报告不匹配任何 run（旧产物如实未绑定）", async () => {
    // 手工写入一个旧格式报告（无 runId 字段）
    await stack.stack.reviewArtifacts.saveExistingReview(projectId, 99, {
      schemaVersion: 1,
      kind: "existing_paper_review",
      round: 99,
      generatedAt: "2026-01-01T00:00:00.000Z",
      paper: { title: "Legacy" },
      review: { findingsTotal: 0, bySeverity: {}, byCategory: {} },
      citationIntegrity: {},
      findings: [],
    });
    const latest = await stack.request("GET", `/api/projects/${projectId}/paper-review`);
    expect((latest.body["report"] as Record<string, unknown>)["round"]).toBe(99);

    const bound = await stack.request("GET", `/api/runs/run-legacy-no-binding/report`);
    expect(bound.status).toBe(404); // run 本身不存在 → 404（run 级前置校验）

    // 清理手工轮次，避免影响后续断言
    await rm(join(stack.root, projectId, "reviews", "existing-review-r99.json"), { force: true });
  });

  it("既有 GET /paper-review/export.md 行为保持：报告含 runId 时 run 元数据按报告选取", { timeout: 90_000 }, async () => {
    const runId = await startReview();
    const markdown = await fetch(`http://127.0.0.1:${stack.port()}/api/projects/${projectId}/paper-review/export.md`);
    expect(markdown.status).toBe(200);
    // 报告里的 runId 应出现在导出文本中（run 元数据区）
    expect(await markdown.text()).toContain(runId);
  });
});
