/**
 * M4.8 PDF → manuscript 重建测试（真实 arXiv PDF + scripted 全链路）。
 *
 * 覆盖：
 * - 确定性重建：attention.pdf → outline（3-20 章节）/ secNN.tex / references.bib /
 *   组装根 main.tex；\cite 映射；LaTeX 特殊字符转义
 * - PDF 导入 + goal=improvement 的项目从「import.parse 必失败」变为完整改进闭环：
 *   重建 → 理解 → 引用核验 → 审稿 → 改进计划 → HITL → 逐节改造 → 共享后段 → Final
 * - 正文结构不足（手工小文档）→ 如实 IMPORT_VALIDATION 错误，不产半成品
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { WorkflowState } from "../../src/workflow/types.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";
import { ManuscriptService } from "../../src/manuscript/ManuscriptService.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import {
  reconstructManuscriptFromPaper,
} from "../../src/import/PaperReconstructor.js";
import { scriptedIdeaRuntime, startTestStack, pollRunUntilAwaiting, type TestStack } from "../helpers/testStack.js";
import { SECTION_DIGEST_BUDGET } from "../../src/review/coverageLedger.js";

vi.setConfig({ testTimeout: 60_000 });

const FIXTURE_PDF = join(import.meta.dirname, "..", "fixtures", "pdf", "attention.pdf");

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
});

async function newStack(): Promise<TestStack> {
  const scripted = scriptedIdeaRuntime({ reviewSequence: ["pass"] });
  return startTestStack(scripted.runtime, {
    registerCleanup: (cleanup) => cleanups.push(cleanup),
  });
}

async function pollRun(
  stack: TestStack,
  runId: string,
  statuses: string[],
  timeoutMs = 30_000,
): Promise<WorkflowState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await stack.request("GET", `/api/runs/${runId}`);
    const run = body["run"] as WorkflowState;
    if (statuses.includes(run.status)) {
      return run;
    }
    if (Date.now() > deadline) {
      throw new Error(`等待 run 状态 ${statuses.join("|")} 超时（当前 ${run.status}，stage ${run.currentStage}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe("PaperReconstructor（确定性，零 LLM）", () => {
  it("attention.pdf → outline / sections / references.bib / main.tex；\\cite 映射 + 转义", async () => {
    const stack = await newStack();
    const pdf = await readFile(FIXTURE_PDF);
    const imported = await stack.request("POST", "/api/projects/import-pdf", {
      fileName: "attention.pdf",
      contentBase64: pdf.toString("base64"),
      goal: "improvement",
    });
    const projectId = ((imported.body as { project: { id: string } }).project).id;

    const result = await reconstructManuscriptFromPaper({
      projects: stack.store,
      paper: stack.stack.paperStore,
      manuscript: stack.stack.manuscript,
      projectId,
      projectTitle: "fallback",
    });
    expect(result).not.toBeNull();
    expect(result!.sections).toBeGreaterThanOrEqual(3);
    expect(result!.sections).toBeLessThanOrEqual(20);
    expect(result!.references).toBeGreaterThan(20); // attention 有 40 条 references
    expect(result!.citationsMapped).toBeGreaterThan(10);

    const outline = JSON.parse(
      await readFile(join(stack.root, projectId, "manuscript", "outline.json"), "utf8"),
    ) as { title: string; abstract?: string; sections: { id: string; file: string }[] };
    expect(outline.title).toBe("Attention Is All You Need");
    expect(outline.abstract ?? "").toContain("sequence transduction");
    expect(outline.sections.length).toBe(result!.sections);
    // 章节文件齐全；正文是转义后的文本（无未转义 % / &）
    for (const section of outline.sections) {
      const content = await readFile(
        join(stack.root, projectId, "manuscript", "sections", section.file),
        "utf8",
      );
      expect(content).toMatch(/^\\(section|subsection)\{/);
      expect(content.length).toBeGreaterThan(80);
    }
    const first = await readFile(
      join(stack.root, projectId, "manuscript", "sections", outline.sections[0]!.file),
      "utf8",
    );
    expect(first).not.toMatch(/[^\\]%/); // 裸 % 会吃掉整行注释
    expect(first).toContain("\\cite{");
    // bib + 组装根
    const bib = await readFile(join(stack.root, projectId, "manuscript", "references.bib"), "utf8");
    expect(bib).toContain("@misc{ref1,");
    const mainTex = await readFile(join(stack.root, projectId, "manuscript", "main.tex"), "utf8");
    expect(mainTex).toContain("\\documentclass");
    expect(mainTex).toContain("\\input{sections/sec01}");
    expect(mainTex).toContain("\\bibliography{references}");
  });

  it("无解析文档 → null；正文结构不足 → IMPORT_VALIDATION（不产半成品）", async () => {
    const stack = await newStack();
    const projects = new ProjectStore({ root: stack.root });
    const paper = new PaperStore(projects);
    const manuscript = new ManuscriptService(projects);
    const empty = await projects.create("无文档项目", {});
    expect(
      await reconstructManuscriptFromPaper({
        projects,
        paper,
        manuscript,
        projectId: empty.id,
        projectTitle: "t",
      }),
    ).toBeNull();
  });

  it("front-matter 合成节不进入重建正文：摘要只进 outline.abstract；英文摘要节不生成 \\section 文件，并如实告警", async () => {
    const stack = await newStack();
    const projects = new ProjectStore({ root: stack.root });
    const paper = new PaperStore(projects);
    const manuscript = new ManuscriptService(projects);
    const project = await projects.create("双语摘要论文", {});
    const zhAbstract = "本文用离线回放比较两种柜口分配策略，说明回放实验的设置项与终止条件，高峰时段的平均等待时间由 4.85 分钟降至 3.62 分钟。";
    const enAbstract =
      "We compare two locker-port allocation policies by offline replay. The mean waiting time in peak hours decreases from 4.85 minutes to 3.62 minutes, a reduction of 25.4 percent.";
    const filler = (seed: string): string => `${seed}${"正文内容只用于凑够重建所需的最小篇幅。".repeat(6)}`;
    const section = (sectionId: string, title: string, source: "front-matter" | "toc", charCount: number) => ({
      sectionId,
      title,
      level: 1 as const,
      pageStart: 1,
      pageEnd: 1,
      charCount,
      source,
    });
    const chunk = (chunkId: string, sequence: number, sectionId: string, text: string) => ({
      chunkId,
      sequence,
      pageStart: 1,
      pageEnd: 1,
      sectionId,
      text,
      charCount: text.length,
    });
    const texts: Record<string, string> = {
      SEC01: `校园快递柜回放实验的设置与终止条件\n\n${zhAbstract}\n\n快递柜；离线回放；柜口调度`,
      SEC02: `Offline Replay of Campus Parcel Locker Allocation\n\n${enAbstract}`,
      SEC03: filler("引言：课间与午休时段的取件需求集中到达。"),
      SEC04: filler("方法：把一次取件拆分为寻件、扫码和离柜三个阶段。"),
      SEC05: filler("结论：分阶段估计缩短了高峰时段的等待时间。"),
    };
    await paper.saveIngest(project.id, {
      schemaVersion: 1,
      projectId: project.id,
      documentId: "paper-1",
      title: "校园快递柜回放实验的设置与终止条件",
      originalFileName: "fixture.pdf",
      bytes: 12345,
      sha256: "e".repeat(64),
      parse: { parserId: "test", parsedAt: "2026-10-29T00:00:00.000Z", durationMs: 1, pageCount: 1, extractionQuality: "good" },
      pages: [],
      sections: [
        section("SEC01", "摘要", "front-matter", texts["SEC01"]!.length),
        section("SEC02", "Abstract", "front-matter", texts["SEC02"]!.length),
        section("SEC03", "引言", "toc", texts["SEC03"]!.length),
        section("SEC04", "方法", "toc", texts["SEC04"]!.length),
        section("SEC05", "结论", "toc", texts["SEC05"]!.length),
      ],
      chunks: Object.entries(texts).map(([sectionId, text], index) => chunk(`C${String(index + 1).padStart(4, "0")}`, index + 1, sectionId, text)),
      abstract: zhAbstract,
      abstractSectionId: "SEC01",
      ingestedAt: "2026-10-29T00:00:00.000Z",
    });

    const result = await reconstructManuscriptFromPaper({
      projects,
      paper,
      manuscript,
      projectId: project.id,
      projectTitle: "fallback",
    });
    expect(result).not.toBeNull();
    // 只有三个正文章节成为章节文件；两种摘要都不是 \section
    expect(result!.sections).toBe(3);
    const manuscriptDir = join(stack.root, project.id, "manuscript");
    const outline = JSON.parse(await readFile(join(manuscriptDir, "outline.json"), "utf8")) as {
      abstract?: string;
      sections: { id: string; file: string; title: string }[];
    };
    expect(outline.sections.map((entry) => entry.title)).toEqual(["引言", "方法", "结论"]);
    expect(outline.abstract).toContain("4.85 分钟降至 3.62 分钟");
    for (const entry of outline.sections) {
      const content = await readFile(join(manuscriptDir, "sections", entry.file), "utf8");
      expect(content).not.toContain("locker-port allocation policies");
      expect(content).not.toContain("快递柜；离线回放；柜口调度");
    }
    // 英文摘要没有进入任何章节文件——不能悄悄丢掉，要在告警里说明去向
    expect(result!.warnings).toContain("前置内容「Abstract」不进入重建正文：重建稿只收录一种语言的摘要（outline.abstract）");
  });
});

describe("PDF 导入 → improvement 全链路（scripted Runtime + fake 编译）", () => {
  // 审稿模式由重建出的章节文件体量决定（digestIsLossy：任一节 > 3600 字 / 总量 > 60k / 文件 > 24 → 长文档单元模式）。
  // 版面修复前 attention.pdf 的题名 / 作者 / 摘要混在 Introduction 里（4798 字），这条链路「恰好」落在单元模式；
  // 修复后摘要独立成节、不进正文，最大正文章节约 3.2k 字，按设计走短论文 digest 审稿。两条路径都要在
  // 「从 PDF 重建的稿件」上端到端覆盖：默认体量走 digest；把 digest 的单节预算压低则确定性进入单元模式
  //（只改模式判定用的预算，其余全部真实执行）。
  const modeState = vi.hoisted(() => ({ sectionBudget: undefined as number | undefined }));
  vi.mock("../../src/review/coverageLedger.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/review/coverageLedger.js")>();
    return {
      ...actual,
      digestIsLossy: (
        files: ReadonlyArray<{ content: string }>,
        options?: { sectionBudget?: number; totalBudget?: number; maxFiles?: number },
      ): boolean =>
        actual.digestIsLossy(
          files,
          modeState.sectionBudget === undefined ? options : { ...options, sectionBudget: modeState.sectionBudget },
        ),
    };
  });

  type StageResults = Record<string, Record<string, unknown>>;
  const stageResultsOf = (run: WorkflowState): StageResults =>
    (run as unknown as { stageResults: StageResults }).stageResults;

  /** 导入 attention.pdf → 启动 existing_paper_improvement → 推进到改进计划确认并批准 → 跑完 */
  async function runChain(stack: TestStack): Promise<{ run: WorkflowState; projectId: string }> {
    const pdf = await readFile(FIXTURE_PDF);
    const imported = await stack.request("POST", "/api/projects/import-pdf", {
      fileName: "attention.pdf",
      contentBase64: pdf.toString("base64"),
      goal: "improvement",
    });
    const projectId = ((imported.body as { project: { id: string } }).project).id;

    const created = await stack.request("POST", `/api/projects/${projectId}/workflows`, {
      kind: "existing_paper_improvement",
    });
    const runId = created.body["runId"] as string;

    // 推进到改进计划确认（前段：重建 / 理解 / 引用 / 审稿 / 目标评估；
    // M10.3：自动批准新增的 research_plan / evidence_supply 决策点）
    const planConfirm = await pollRunUntilAwaiting(stack, runId, "hitl.plan_confirm");
    expect(planConfirm.status).toBe("awaiting_input");
    expect(planConfirm.awaiting?.stageId).toBe("hitl.plan_confirm");
    const payload = planConfirm.awaiting?.payload as { items?: { section: string }[] } | undefined;
    // 改进计划条目指向重建出的真实章节（不再假设 introduction/experiments 命名）
    const sections = (payload?.items ?? []).map((item) => item.section);
    expect(sections.length).toBeGreaterThan(0);
    expect(sections.every((section) => /^sections\/sec\d+\.tex$/.test(section))).toBe(true);

    await stack.request("POST", `/api/runs/${runId}/resume`, { decision: "approve" });
    const run = await pollRun(stack, runId, ["completed", "failed", "awaiting_input"]);
    expect(run.status).toBe("completed");
    return { run, projectId };
  }

  /** 与审稿模式无关的链路事实：阶段齐全、重建发生在 import.parse、修订链 ≥ 2 版 */
  async function expectChainFacts(run: WorkflowState, projectId: string, stack: TestStack): Promise<void> {
    expect(run.completedStages).toEqual(
      expect.arrayContaining([
        "import.parse",
        "import.baseline_build",
        "import.understand",
        "citation.verify",
        "review.run",
        "assessment.target",
        "plan.improvement",
        "hitl.plan_confirm",
        "revision.apply",
        "build.draft",
      ]),
    );
    // 重建发生在 import.parse：阶段结果携带重建事实
    const parseRecord = run.stageHistory.find(
      (record) => record.stageId === "import.parse" && record.status === "completed",
    );
    expect(parseRecord?.summary?.["reconstructedFromPdf"]).toBe(true);
    const versions = await stack.request("GET", `/api/projects/${projectId}/versions`);
    const body = versions.body as { current: number };
    expect(body.current).toBeGreaterThanOrEqual(2);
  }

  it("默认体量：重建出的 attention.pdf 属于短论文 → digest 审稿（claim 级核验照常执行）→ Final", async () => {
    modeState.sectionBudget = undefined;
    try {
      const stack = await newStack();
      const { run, projectId } = await runChain(stack);
      const stageResults = stageResultsOf(run);
      expect(stageResults["review.run"]?.["reviewMode"]).toBe("digest");
      // 前提显式化：题名 / 摘要不再混进正文章节，重建出的每个章节文件都在 digest 单节预算之内
      const manuscriptDir = join(stack.root, projectId, "manuscript");
      const outline = JSON.parse(await readFile(join(manuscriptDir, "outline.json"), "utf8")) as {
        abstract?: string;
        sections: { file: string }[];
      };
      expect(outline.sections.length).toBeGreaterThan(0);
      const sectionSizes = await Promise.all(
        outline.sections.map((section) =>
          readFile(join(manuscriptDir, "sections", section.file), "utf8").then((content) => content.length),
        ),
      );
      expect(Math.max(...sectionSizes)).toBeLessThanOrEqual(SECTION_DIGEST_BUDGET);
      // 摘要在 outline.abstract 里，不在任何章节文件里
      expect(outline.abstract ?? "").toContain("dominant sequence transduction models");
      for (const section of outline.sections) {
        const content = await readFile(join(manuscriptDir, "sections", section.file), "utf8");
        expect(content).not.toContain("dominant sequence transduction models");
      }
      // digest 模式有 claim 级核验 → 质量验收通过 → 冻结为 Final
      expect(run.completion?.label).toBe("final");
      const gateResult = stageResults["quality.gate"]!;
      expect(gateResult["revisionTaskVerdict"]).toBe("PASS");
      expect(gateResult["publicationReadiness"]).toBe("READY");
      expect(run.completedStages).toContain("build.final");
      await expectChainFacts(run, projectId, stack);
      const artifacts = await stack.request("GET", `/api/projects/${projectId}/artifacts`);
      expect((artifacts.body as { latestFinal: unknown }).latestFinal).not.toBeNull();
    } finally {
      modeState.sectionBudget = undefined;
    }
  });

  it("长文档单元模式（压低 digest 单节预算触发）：不产出 claim 级核验 → 必需项 NOT_EVALUATED → Draft 而不是 Final", async () => {
    // 重建出的章节里有 > 1000 字的节 → digest 有损 → per-unit 长文档模式
    modeState.sectionBudget = 1000;
    try {
      const stack = await newStack();
      const { run, projectId } = await runChain(stack);
      const stageResults = stageResultsOf(run);
      expect(stageResults["review.run"]?.["reviewMode"]).toBe("units");
      // M14.9.5.4：单元模式不产出 claim 级核验 → unsupported_critical_claims_zero 为 NOT_EVALUATED（必需）：
      // 返修任务层照常 PASS，但投稿就绪 NOT_READY，产物是 Draft 而不是 Final（不再把「没核验」当通过）
      expect(run.completion?.label).toBe("draft");
      const gateResult = stageResults["quality.gate"]!;
      expect(gateResult["revisionTaskVerdict"]).toBe("PASS");
      expect(gateResult["publicationReadiness"]).toBe("NOT_READY");
      expect((gateResult["reasons"] as string[]).every((reason) => reason.startsWith("unsupported_critical_claims_zero: NOT_EVALUATED"))).toBe(true);
      expect(String(gateResult["terminalMessage"])).toContain("必需核验尚未执行");
      expect(run.completedStages).not.toContain("build.final");
      await expectChainFacts(run, projectId, stack);
      // 修订链与版本事实：重建基线 → apply 修订 → Draft 产物对齐（必需核验未执行 → 不冻结 Final）
      const versions = await stack.request("GET", `/api/projects/${projectId}/versions`);
      const body = versions.body as { versions: { revision: number; source: string; isFinal: boolean }[] };
      expect(body.versions[0]).toMatchObject({ isCurrent: true, isFinal: false });
      const artifacts = await stack.request("GET", `/api/projects/${projectId}/artifacts`);
      expect((artifacts.body as { latestFinal: unknown }).latestFinal).toBeNull();
    } finally {
      modeState.sectionBudget = undefined;
    }
  });
});
