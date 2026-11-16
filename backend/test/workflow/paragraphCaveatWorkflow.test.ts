/**
 * M17.1C：段落级重复限定通道的工作流接线（scripted runtime，零模型；夹具为人工构造的 SYNTHETIC 段落）。
 *   - 开关 on：review.run 记录零模型候选数 → planner 进入 revision.style_audit_apply → 提案 / 守卫 / 复核 → 提交边界
 *     → 复审 → Final；重复限定被合并，独立限定 / 数值 / 引用逐字保留，Gate 风格规则仍只是 INFO；
 *   - 开关 off（产品缺省）：不出现任何段落通道字段与调用，行为与 M17.1B 相同。
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { WorkflowState } from "../../src/workflow/types.js";
import type { StyleRevisionRecord } from "../../src/review/academicStyleAudit.js";
import { scriptedIdeaRuntime, startTestStack, pollRunUntilAwaiting, type TestStack } from "../helpers/testStack.js";

vi.setConfig({ testTimeout: 30_000 });

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, compressed);
    const centralEntry = Buffer.alloc(46);
    centralEntry.writeUInt32LE(0x02014b50, 0);
    centralEntry.writeUInt16LE(20, 4);
    centralEntry.writeUInt16LE(20, 6);
    centralEntry.writeUInt16LE(8, 10);
    centralEntry.writeUInt32LE(compressed.length, 20);
    centralEntry.writeUInt32LE(entry.data.length, 24);
    centralEntry.writeUInt16LE(nameBytes.length, 28);
    centralEntry.writeUInt32LE(offset, 42);
    central.push(centralEntry, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

const KEEP = "该结论只适用于合成夹具的离线设置。";
const DISTINCT = "由于未在夜间场景数据上验证，结论能否推广到低照度条件尚不确定。";
const REPEAT = "上述结论仍只适用于合成夹具的离线设置。";
const DISCUSSION = `\\section{讨论}\n在两个数据集上验证，MOTA 为 71.3 \\cite{a}。${KEEP}${DISTINCT}${REPEAT}`;

const ARCHIVE = buildZip([
  { name: "main.tex", data: Buffer.from(["\\documentclass[UTF8]{ctexart}", "\\begin{document}", "\\input{sections/introduction}", "\\input{sections/experiments}", "\\input{sections/discussion}", "\\bibliographystyle{unsrt}", "\\bibliography{references}", "\\end{document}"].join("\n"), "utf8") },
  { name: "sections/introduction.tex", data: Buffer.from("\\section{引言}\n准确率提升 12.4% \\cite{a}。", "utf8") },
  { name: "sections/experiments.tex", data: Buffer.from("\\section{实验}\n在两个数据集上验证。", "utf8") },
  { name: "sections/discussion.tex", data: Buffer.from(DISCUSSION, "utf8") },
  { name: "references.bib", data: Buffer.from("@article{a, title={A Good Paper}, year={2020}}", "utf8") },
]);

async function pollRun(stack: TestStack, runId: string, statuses: string[], timeoutMs = 30_000): Promise<WorkflowState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = (await stack.request("GET", `/api/runs/${runId}`)).body["run"] as WorkflowState;
    if (statuses.includes(run.status)) return run;
    if (run.status === "failed") throw new Error(`run 失败：${run.error?.code} ${run.error?.message}（${run.error?.stageId ?? "?"}）`);
    if (Date.now() > deadline) throw new Error(`等待 ${statuses.join("|")} 超时（${run.status} / ${run.currentStage}）`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function runImprovement(paragraphCaveat: "on" | "off"): Promise<{ stack: TestStack; projectId: string; finished: WorkflowState; scopes: string[] }> {
  const scripted = scriptedIdeaRuntime({ reviewSequence: ["pass"] });
  const scopes: string[] = [];
  const runtime = { ...scripted.runtime, runAgent: async (input: Parameters<typeof scripted.runtime.runAgent>[0]) => {
    scopes.push(String(input.contextScope ?? ""));
    return scripted.runtime.runAgent(input);
  } } as typeof scripted.runtime;
  const stack = await startTestStack(runtime, { registerCleanup: (cleanup) => cleanups.push(cleanup), review: { academicStyleParagraphCaveat: paragraphCaveat } });
  const project = await stack.store.create(`段落重复限定 ${paragraphCaveat}`);
  expect((await stack.request("POST", `/api/projects/${project.id}/import`, { archiveBase64: ARCHIVE.toString("base64") })).status).toBe(200);
  const runId = (await stack.request("POST", `/api/projects/${project.id}/workflows`, { kind: "existing_paper_improvement" })).body["runId"] as string;
  await pollRunUntilAwaiting(stack, runId, "hitl.plan_confirm");
  await stack.request("POST", `/api/runs/${runId}/resume`, { decision: "approve" });
  const finished = await pollRun(stack, runId, ["completed"]);
  return { stack, projectId: project.id, finished, scopes };
}

describe("M17.1C 段落级重复限定通道：工作流接线", () => {
  it("开关 on：重复限定在提交边界内被合并；独立限定 / 数值 / 引用逐字保留；复审后 Final；风格不进科学硬门", async () => {
    const { stack, projectId, finished, scopes } = await runImprovement("on");
    expect(finished.completion?.label).toBe("final");
    const review = finished.stageResults["review.run"] ?? {};
    // 最后一轮 review.run 是合并后的复审：字段存在（开关 on），重复已被合并 → 不再是候选
    expect(review["styleParagraphCaveatCandidates"]).toBe(0);
    expect(finished.stageResults["revision.style_audit_apply"]).toMatchObject({ status: "applied", changed: true, paragraph: { applied: 1, proposeCalls: 1, checkCalls: 1 } });
    expect(scopes.filter((scope) => scope === "review/style/paragraph-caveat")).toHaveLength(1);
    expect(scopes.filter((scope) => scope === "review/style/paragraph-check")).toHaveLength(1);

    const reviewsDir = join(stack.root, projectId, "reviews");
    const revisionFile = (await readdir(reviewsDir)).find((name) => /^style-revision-r\d+\.json$/.test(name))!;
    const record = JSON.parse(await readFile(join(reviewsDir, revisionFile), "utf8")) as StyleRevisionRecord;
    const item = record.paragraphItems!.find((entry) => entry.status === "AUTO_FIXED")!;
    expect(item).toMatchObject({ file: "sections/discussion.tex", history: ["PROPOSED", "AUTO_FIXED"], removeQuotes: [REPEAT.replace(/。$/, "")] });
    expect(item.lineage.proposalTaskId).toBeTruthy();
    expect(item.lineage.checkTaskId).toBeTruthy();

    const discussion = await readFile(join(stack.root, projectId, "manuscript", "sections", "discussion.tex"), "utf8");
    expect(discussion).not.toContain("仍只适用于");
    expect(discussion).toContain(KEEP);
    expect(discussion).toContain(DISTINCT);
    expect(discussion).toContain("71.3");
    expect(discussion).toContain("\\cite{a}");

    // 合并后照常重走复审 + Gate（style 风格规则仍为非必需 INFO；科学硬门不受风格通道影响）
    const applyIndex = finished.stageHistory.findIndex((record) => record.stageId === "revision.style_audit_apply");
    expect(finished.stageHistory.slice(applyIndex + 1).some((record) => record.stageId === "review.run" && record.status === "completed")).toBe(true);
    const gate = (await stack.request("GET", `/api/projects/${projectId}/quality-gate`)).body as { gate?: { passed?: boolean; rules?: Array<{ rule: string; status?: string; required?: boolean }> } };
    expect(gate.gate?.rules?.find((rule) => rule.rule === "academic_style_audit_reported")).toMatchObject({ required: false });
  });

  it("开关 off（产品缺省）：不计算候选、不进入段落通道、零新增调用；稿件中的重复限定保持原文", async () => {
    const { stack, projectId, finished, scopes } = await runImprovement("off");
    expect(finished.completion?.label).toBe("final");
    expect(finished.stageResults["review.run"]?.["styleParagraphCaveatCandidates"]).toBeUndefined();
    expect(scopes.some((scope) => scope.startsWith("review/style/paragraph"))).toBe(false);
    // 没有单句可改写条目 → 风格修订阶段不进入（与 M17.1B 相同）
    expect(finished.stageHistory.some((record) => record.stageId === "revision.style_audit_apply")).toBe(false);
    const discussion = await readFile(join(stack.root, projectId, "manuscript", "sections", "discussion.tex"), "utf8");
    expect(discussion).toContain(REPEAT);
  });
});
