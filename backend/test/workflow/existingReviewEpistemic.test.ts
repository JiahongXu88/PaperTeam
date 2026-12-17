/**
 * existing_paper_review 聚合报告的「待视觉核查」守卫（Fake Runtime 全链路，合成论文文本）：
 *   - 分章节 findings 里只依据文本层对版式 / 渲染作出的判断进入报告时带 visualCheckPending，
 *     与版式无关的意见、证据在正文文字里的公式语义问题不带；
 *   - 审稿方自己声明「局部无法验证」的意见带 selfDeclaredUnverifiable（不降级、不让位）；
 *   - review.assessment 汇总三类未经确认的意见状态；
 *   - priorityView（priorityView=true）的条目带标记，待视觉核查的条目在同严重度内让位；
 *   - HTTP（Web / CLI 同一端点）与 Markdown 导出读到同样的标记。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { PdfParser, RawPdfExtraction } from "../../src/paper/PdfParser.js";
import type { AgentRuntime, AgentTask, RunAgentInput } from "../../src/runtime/types.js";
import { startTestStack, type TestStack } from "../helpers/testStack.js";

const INTRO_CLAIM = "The gated unit combines residual and main branches.";
const LAYOUT_MESSAGE = "Algorithm 1 的行号与正文粘连，缺少换行，缩进竖线混乱。";
const PLAIN_MESSAGE = "术语在首次出现时没有定义。";
const SEMANTIC_MESSAGE = "式(5) 与式(2) 的定义不一致：分母一处为 1+α，一处为 1−α。";
const DECLARED_MESSAGE = "补充材料里是否给出了失败案例的完整结果？【局部无法验证】";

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
      title: "Epistemic Guard Test Paper",
      abstract: "We test the visual check guard.",
      toc: [
        [1, "Introduction", 1],
        [1, "References", 2],
      ] as Array<[number, string, number]>,
      blocks: [
        { page: 1, text: `Introduction: attention eliminates recurrence. ${INTRO_CLAIM} ` + "x".repeat(700) },
        { page: 2, text: "[1] Synthetic Author. A Synthetic Reference. 2017." },
      ],
      totalChars: 800,
      notes: [],
    };
  },
};

/** sec01：一条版式判断 + 一条普通意见 + 一条公式语义问题 + 一条审稿方声明未能核验的意见；其余章节无问题 */
function makeRuntime(): AgentRuntime {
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
      let output = "摘要：本节介绍方法。";
      if (scope === "review/section/sec01") {
        output = JSON.stringify({
          findings: [
            { category: "consistency", severity: "major", page: 1, claimText: INTRO_CLAIM, message: LAYOUT_MESSAGE },
            { category: "style", severity: "major", message: PLAIN_MESSAGE },
            { category: "consistency", severity: "minor", message: SEMANTIC_MESSAGE },
            { category: "academic", severity: "minor", message: DECLARED_MESSAGE },
          ],
        });
      } else if (scope.startsWith("review/section/")) {
        output = JSON.stringify({ findings: [] });
      }
      const now = new Date().toISOString();
      return { taskId: `task-${scope}`, agentId: input.agentId, status: "completed", createdAt: now, updatedAt: now, output };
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
  return runtime;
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

describe("existing_paper_review：待视觉核查守卫进入聚合报告（全链路）", () => {
  it(
    "版式判断带标记、其余意见不带；priorityView 与 HTTP / Markdown 导出一致",
    { timeout: 60_000 },
    async () => {
      const stack = await startTestStack(makeRuntime(), {
        paperParser: fakeParser,
        registerCleanup: (cleanup) => cleanups.push(cleanup),
      });
      const created = await stack.request("POST", "/api/projects/import-pdf", {
        fileName: "epistemic.pdf",
        contentBase64: Buffer.from("%PDF-1.5\nepistemic-test").toString("base64"),
        goal: "review_only",
      });
      expect(created.status).toBe(201);
      const projectId = (created.body["project"] as Record<string, unknown>)["id"] as string;
      const started = await stack.request("POST", `/api/projects/${projectId}/workflows`, {
        kind: "existing_paper_review",
        citationSemanticMode: "off",
        priorityView: true,
      });
      expect(started.status).toBe(202);
      const runId = started.body["runId"] as string;
      const run = await waitForRun(stack, runId);
      expect(run["status"], `run error: ${JSON.stringify(run["error"])}`).toBe("completed");

      // ---- 落盘报告：逐条标记 ----
      const report = JSON.parse(await readFile(join(stack.root, projectId, "reviews", "existing-review-r1.json"), "utf8")) as Record<string, unknown>;
      const findings = report["findings"] as Array<Record<string, unknown>>;
      expect(findings).toHaveLength(4);
      const byMessage = (message: string) => findings.find((finding) => finding["message"] === message)!;
      expect(byMessage(LAYOUT_MESSAGE)["visualCheckPending"]).toBe(true);
      expect(byMessage(LAYOUT_MESSAGE)["visualCheckBasis"]).toEqual(["layout-claim"]);
      expect(byMessage(LAYOUT_MESSAGE)["severity"]).toBe("major");
      expect(byMessage(PLAIN_MESSAGE)["visualCheckPending"]).toBeUndefined();
      expect("visualCheckBasis" in byMessage(PLAIN_MESSAGE)).toBe(false);
      expect(byMessage(SEMANTIC_MESSAGE)["visualCheckPending"]).toBeUndefined();
      // 审稿方声明未能核验：只加标签，severity / category 原样保留；它不是版式判断
      expect(byMessage(DECLARED_MESSAGE)["selfDeclaredUnverifiable"]).toBe(true);
      expect(byMessage(DECLARED_MESSAGE)["visualCheckPending"]).toBeUndefined();
      expect(byMessage(DECLARED_MESSAGE)["severity"]).toBe("minor");
      expect(byMessage(DECLARED_MESSAGE)["category"]).toBe("academic");
      for (const message of [LAYOUT_MESSAGE, PLAIN_MESSAGE, SEMANTIC_MESSAGE]) {
        expect("selfDeclaredUnverifiable" in byMessage(message), message).toBe(false);
      }

      // ---- 结论状态汇总：三类分开计数 ----
      const review = report["review"] as Record<string, unknown>;
      expect(review["assessment"]).toEqual({
        visualCheckPending: 1,
        visualCheckPendingBySeverity: { critical: 0, major: 1, minor: 0, info: 0 },
        selfDeclaredUnverifiable: 1,
        evidenceGap: 0,
      });
      expect(review["findingsTotal"]).toBe(4);

      // ---- priorityView：条目带标记；待视觉核查的条目在同严重度内让位；声明未能核验的条目不让位 ----
      const view = report["priorityView"] as Record<string, unknown>;
      const items = view["items"] as Array<Record<string, unknown>>;
      expect(items.map((item) => item["message"])).toEqual([PLAIN_MESSAGE, LAYOUT_MESSAGE, DECLARED_MESSAGE, SEMANTIC_MESSAGE]);
      expect(items[1]!["visualCheckPending"]).toBe(true);
      expect(items[0]!["visualCheckPending"]).toBeUndefined();
      expect(view["visualPendingPoolCount"]).toBe(1);
      expect(items[2]!["selfDeclaredUnverifiable"]).toBe(true);
      expect("selfDeclaredUnverifiable" in items[3]!).toBe(false);

      // ---- HTTP（Web / CLI 同一端点）与 Markdown 导出 ----
      const viaHttp = await stack.request("GET", `/api/projects/${projectId}/paper-review`);
      const httpReport = viaHttp.body["report"] as Record<string, unknown>;
      const httpFindings = httpReport["findings"] as Array<Record<string, unknown>>;
      expect(httpFindings.find((finding) => finding["message"] === LAYOUT_MESSAGE)!["visualCheckPending"]).toBe(true);
      expect(httpFindings.find((finding) => finding["message"] === DECLARED_MESSAGE)!["selfDeclaredUnverifiable"]).toBe(true);
      expect((httpReport["review"] as Record<string, unknown>)["assessment"]).toEqual(review["assessment"]);
      const markdown = await (await fetch(`http://127.0.0.1:${stack.port()}/api/projects/${projectId}/paper-review/export.md`)).text();
      expect(markdown).toContain(LAYOUT_MESSAGE);
      expect(markdown).toContain("待视觉核查");
      expect(markdown).toContain("主要（Major）（2 条，其中 1 条待视觉核查）");
      expect(markdown).toContain(
        "- 结论状态：待视觉核查 1 条（主要 1；依据只有 PDF 文本层，未经确认） · 审稿方声明局部无法验证 1 条（材料不在审稿上下文里，未经核验）\n",
      );
      expect(markdown).toContain("  - 标签：审稿方声明局部无法验证（待核对）：");
    },
  );
});
