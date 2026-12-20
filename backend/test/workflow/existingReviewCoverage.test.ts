/**
 * existing_paper_review 聚合报告的正文覆盖清单 + finding grounding 接线（Fake Runtime 全链路）：
 *   - review.coverage.textCoverage：按字符记账（已审阅 / 跳过 / 失败 / 未审阅清单与原因），
 *     与旧字段并存；不变量 reviewed + skipped + failed = total；
 *   - notEvaluated（视觉内容等）与本次 run 真实的能力边界（语义核验模式 / 未接入研究证据 / 视觉内容未评估）；
 *   - 分章节 findings 进入报告时带确定性 grounding（claimText 定位页码）与同根因聚类；
 *   - 每节 context ledger 落 journal；章节 prompt 列全导航并带「局部无法验证」指令。
 *
 * 论文文本全部为合成内容。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { PdfParser, RawPdfExtraction } from "../../src/paper/PdfParser.js";
import { AgentRunFailedError } from "../../src/errors.js";
import type { AgentRuntime, AgentTask, RunAgentInput } from "../../src/runtime/types.js";
import { startTestStack, type TestStack } from "../helpers/testStack.js";

const INTRO_CLAIM = "The gated unit combines residual and main branches.";
const REF_CLAIM = "[1] Vaswani et al. Attention Is All You Need. 2017.";
const DUPLICATE_MESSAGE = "图 1 的图注与正文描述不一致";

const fakeParser: PdfParser = {
  id: "fake",
  async checkAvailability() {
    return { available: true as const, command: "fake", args: [], pythonVersion: "0", pymupdfVersion: "0" };
  },
  async parseFile(): Promise<RawPdfExtraction> {
    return {
      ok: true,
      parser: { id: "fake", version: "1" },
      pageCount: 4,
      title: "Coverage Accounting Test Paper",
      abstract: "We test text coverage accounting.",
      toc: [
        [1, "Introduction", 1],
        [1, "Method", 2],
        [1, "Acknowledgements", 3],
        [1, "References", 4],
      ] as Array<[number, string, number]>,
      blocks: [
        { page: 1, text: `Introduction: attention eliminates recurrence [1]. ${INTRO_CLAIM} ` + "x".repeat(700) },
        { page: 2, text: "Method: multi-head attention blocks [2]. " + "y".repeat(700) },
        { page: 3, text: "Acknowledgements: we thank the reviewers." },
        { page: 4, text: `${REF_CLAIM} In Advances in Neural Information Processing Systems, 2017.` },
        { page: 4, text: "[2] Devlin et al. BERT: Pre-training of Deep Bidirectional Transformers. 2019." },
      ],
      totalChars: 1900,
      notes: [],
    };
  },
};

interface RecordedCall {
  contextScope: string | undefined;
  task: string;
}

/** sec01：两条同根因（不同 severity）+ 一条独立；sec02：模型持续失败；sec04（参考文献）：一条带 claimText */
function makeRuntime(): { runtime: AgentRuntime; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runtime: AgentRuntime = {
    provider: "pi",
    healthCheck: async () => ({
      ok: true,
      provider: "pi",
      status: "healthy",
      detail: "ok",
      latencyMs: 1,
      checkedAt: new Date().toISOString(),
    }),
    async runAgent(input: RunAgentInput): Promise<AgentTask> {
      const scope = input.contextScope ?? "";
      calls.push({ contextScope: scope, task: input.task });
      let output = "摘要：本节介绍方法。";
      if (scope === "review/section/sec02") {
        throw new AgentRunFailedError("503 No available channel for model");
      }
      if (scope === "review/section/sec01") {
        output = JSON.stringify({
          findings: [
            { category: "consistency", severity: "major", page: 1, claimText: INTRO_CLAIM, message: DUPLICATE_MESSAGE },
            { category: "consistency", severity: "minor", page: 1, claimText: INTRO_CLAIM, message: DUPLICATE_MESSAGE },
            { category: "academic", severity: "minor", message: "缺少与 ByteTrack 的比较" },
          ],
        });
      } else if (scope === "review/section/sec04") {
        output = JSON.stringify({
          findings: [{ category: "citation", severity: "info", page: 4, claimText: REF_CLAIM, message: "文献 [1] 的年份可疑" }],
        });
      } else if (scope.startsWith("review/section/")) {
        output = JSON.stringify({ findings: [] });
      } else if (scope.startsWith("citation/semantic/")) {
        output = JSON.stringify({ verdict: "SUPPORTED", confidence: "high", reason: "一致" });
      }
      const now = new Date().toISOString();
      return { taskId: `task-${calls.length}`, agentId: input.agentId, status: "completed", createdAt: now, updatedAt: now, output };
    },
    async startAgent(input) {
      const task = await runtime.runAgent(input);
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
  return { runtime, calls };
}

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const cleanup of cleanups) {
    await cleanup();
  }
});

async function waitForRun(stack: TestStack, runId: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 50_000;
  for (;;) {
    const run = (await stack.request("GET", `/api/runs/${runId}`)).body["run"] as Record<string, unknown>;
    if (["completed", "failed", "cancelled"].includes(String(run["status"]))) {
      return run;
    }
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} 超时未终态：${String(run["status"])}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("existing_paper_review：正文覆盖清单 + grounding + 聚类（全链路）", () => {
  it(
    "按字符记账的覆盖清单、能力边界、finding grounding 与同根因聚类进入聚合报告",
    { timeout: 60_000 },
    async () => {
      const { runtime, calls } = makeRuntime();
      const stack = await startTestStack(runtime, {
        paperParser: fakeParser,
        registerCleanup: (cleanup) => cleanups.push(cleanup),
      });
      const created = await stack.request("POST", "/api/projects/import-pdf", {
        fileName: "coverage.pdf",
        contentBase64: Buffer.from("%PDF-1.5\ncoverage-test").toString("base64"),
        goal: "review_only",
      });
      expect(created.status).toBe(201);
      const projectId = (created.body["project"] as Record<string, unknown>)["id"] as string;
      const started = await stack.request("POST", `/api/projects/${projectId}/workflows`, {
        kind: "existing_paper_review",
        citationSemanticMode: "off",
      });
      expect(started.status).toBe(202);
      const runId = started.body["runId"] as string;
      const run = await waitForRun(stack, runId);
      expect(run["status"], `run error: ${JSON.stringify(run["error"])} / stages ${JSON.stringify(run["completedStages"])}`).toBe("completed");

      // ---- 章节与字符事实（从磁盘事实源读取，不手抄数字）----
      const document = await stack.stack.paperStore.loadDocument(projectId);
      expect(document).not.toBeNull();
      const titleOf = new Map(document!.sections.map((entry) => [entry.title, entry]));
      const sectionId = (title: string) => titleOf.get(title)!.sectionId;
      const charsOf = (id: string) =>
        document!.chunks.filter((chunk) => chunk.sectionId === id).reduce((sum, chunk) => sum + chunk.text.length, 0);
      const intro = sectionId("Introduction");
      const method = sectionId("Method");
      const ack = sectionId("Acknowledgements");
      const references = sectionId("References");
      const totalChars = document!.chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);

      // ---- stage 结果：逐节终态可审计 ----
      const stageResult = (run["stageResults"] as Record<string, Record<string, unknown>>)["review.sections"]!;
      expect(stageResult["reviewedSections"]).toEqual([intro, references]);
      expect(stageResult["failedSections"]).toEqual([method]);
      expect(stageResult["skippedSections"]).toBe(1);

      // ---- 聚合报告 ----
      const report = JSON.parse(await readFile(join(stack.root, projectId, "reviews", "existing-review-r1.json"), "utf8")) as Record<string, unknown>;
      const review = report["review"] as Record<string, unknown>;
      const coverage = review["coverage"] as Record<string, unknown>;

      // 旧字段保留（兼容）
      expect(coverage["reviewableSections"]).toBe(4);
      expect(coverage["reviewed"]).toBe(2);
      expect(coverage["skipped"]).toBe(1);
      expect(coverage["failed"]).toBe(1);
      expect(coverage["complete"]).toBe(false);

      // 正文覆盖清单：按字符
      const textCoverage = coverage["textCoverage"] as Record<string, unknown>;
      expect(textCoverage["totalTextChars"]).toBe(totalChars);
      expect(textCoverage["reviewedChars"]).toBe(charsOf(intro) + charsOf(references));
      expect(textCoverage["failedChars"]).toBe(charsOf(method));
      expect(textCoverage["skippedChars"]).toBe(charsOf(ack));
      expect(
        (textCoverage["reviewedChars"] as number) + (textCoverage["skippedChars"] as number) + (textCoverage["failedChars"] as number),
      ).toBe(totalChars);
      expect(textCoverage["unreviewed"]).toEqual([
        { sectionId: method, title: "Method", chars: charsOf(method), reason: "review-failed" },
        { sectionId: ack, title: "Acknowledgements", chars: charsOf(ack), reason: "below-min-chars" },
      ]);
      // 显式声明未评估的内容与本次 run 的能力边界
      expect(coverage["notEvaluated"]).toContain("visual-content");
      const boundary = coverage["capabilityBoundary"] as Record<string, unknown>;
      expect(boundary["citationSemanticVerification"]).toBe("off");
      expect(boundary["researchEvidenceConnected"]).toBe(false);
      expect(boundary["visualContentEvaluated"]).toBe(false);

      // ---- findings：全部保留 + grounding + 聚类 ----
      const findings = report["findings"] as Array<Record<string, unknown>>;
      expect(findings).toHaveLength(4);
      const byMessage = (message: string) => findings.filter((finding) => finding["message"] === message);
      const duplicates = byMessage(DUPLICATE_MESSAGE);
      expect(duplicates).toHaveLength(2);
      expect(duplicates[0]!["duplicateOf"]).toBeUndefined();
      expect(duplicates[1]!["duplicateOf"]).toBe(duplicates[0]!["findingId"]);
      expect(duplicates[0]!["clusterSize"]).toBe(2);
      // 原始 page / claimText 未改写
      expect(duplicates[0]!["page"]).toBe(1);
      expect(duplicates[0]!["claimText"]).toBe(INTRO_CLAIM);
      const grounding = duplicates[0]!["grounding"] as Record<string, unknown>;
      expect(grounding["quoteLocated"]).toBe(true);
      expect(grounding["reportedPage"]).toBe(1);
      expect(grounding["location"]).toBe("exact");
      expect(Array.isArray(grounding["pages"])).toBe(true);
      // 独立问题不被并入簇
      const independent = byMessage("缺少与 ByteTrack 的比较")[0]!;
      expect(independent["duplicateOf"]).toBeUndefined();
      expect(independent["grounding"]).toBeDefined();
      // 参考文献章节的 finding 同样有 grounding（claimText 可定位）
      const refFinding = byMessage("文献 [1] 的年份可疑")[0]!;
      expect((refFinding["grounding"] as Record<string, unknown>)["quoteLocated"]).toBe(true);
      // 聚类摘要
      const clusters = review["clusters"] as Record<string, unknown>;
      expect(clusters).toEqual({ total: 1, duplicateFindings: 1 });

      // ---- 旧报告兼容：HTTP 端点原样返回新字段 ----
      const viaHttp = await stack.request("GET", `/api/projects/${projectId}/paper-review`);
      const httpCoverage = ((viaHttp.body["report"] as Record<string, unknown>)["review"] as Record<string, unknown>)["coverage"] as Record<string, unknown>;
      expect(httpCoverage["textCoverage"]).toEqual(textCoverage);

      // ---- journal：每节 context ledger ----
      const journal = JSON.parse(
        await readFile(join(stack.root, projectId, "paper", "review-sections", runId, `${intro}.json`), "utf8"),
      ) as Record<string, unknown>;
      const ledger = journal["contextLedger"] as Record<string, unknown>;
      expect(ledger["version"]).toBe(1);
      const parts = ledger["parts"] as Record<string, number>;
      expect(parts["totalChars"]).toBeGreaterThan(0);
      expect(stageResult["contextLedgers"]).toBeDefined();

      // ---- 章节 prompt：导航列全（含被跳过的 Acknowledgements）+ 新指令 ----
      const introCall = calls.find((call) => call.contextScope === `review/section/${intro.toLowerCase()}`)!;
      expect(introCall).toBeDefined();
      expect(introCall.task).toContain("局部无法验证");
      expect(introCall.task).toContain("【全文导航（其他章节摘要，不含全文）】");
      for (const entry of document!.sections) {
        if (entry.sectionId === intro) {
          continue;
        }
        expect(introCall.task).toContain(`- ${entry.sectionId} `);
      }
    },
  );
});

it("submission schedules section 41 while quick review records its omission",async()=>{
  const pages=Array.from({length:41},(_,i)=>i+1);
  const {runtime,calls}=makeRuntime();
  const stack=await startTestStack(runtime,{
    registerCleanup:fn=>cleanups.push(fn),
    paperParser:{...fakeParser,async parseFile():Promise<RawPdfExtraction>{
      return {ok:true,parser:{id:"fake",version:"1"},pageCount:41,abstract:"",title:"Synthetic long document",
        toc:pages.map(n=>[1,"Topic "+n,n]),blocks:pages.map(page=>({page,text:("Topic "+page+" shows synthetic data. ").repeat(22)})),
        totalChars:24000,notes:[]};
    }},
  });
  const created=await stack.request("POST","/api/projects/import-pdf",{fileName:"long.pdf",contentBase64:Buffer.from("%PDF-1.5\nlong").toString("base64"),goal:"review_only"});
  const projectId=(created.body["project"] as {id:string}).id;
  for(const deep of [false,true]){
    calls.length=0;
    const start=await stack.request("POST","/api/projects/"+projectId+"/workflows",{kind:"existing_paper_review",...(deep?{reviewProfile:"submission"}:{})});
    const run=await waitForRun(stack,start.body["runId"] as string);
    expect(run["status"],JSON.stringify(run["error"])).toBe("completed");
    expect(calls.some(c=>c.contextScope==="review/section/sec41")).toBe(deep);
    const stages=run["stageResults"] as Record<string,Record<string,unknown>>;
    expect(stages["citation.metadata"]!["notEvaluated"]).toBe("no_extracted_references");
    expect(stages["review.sections"]!["skippedSections"]).toBe(deep?0:1);
  }
},90000);
