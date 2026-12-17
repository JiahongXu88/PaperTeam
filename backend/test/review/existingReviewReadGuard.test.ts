/**
 * 读取守卫上线前落盘的旧报告（没有标记字段）时同样打「待视觉核查」标签：
 * Web / CLI / Markdown 导出读的是同一份文件；磁盘上的原报告不被改写（只读）。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ProjectStore } from "../../src/project/ProjectStore.js";
import { ReviewArtifactStore } from "../../src/review/reviewArtifacts.js";
import { createFinding, type ReviewFinding } from "../../src/review/finding.js";

const NOW = "2026-12-17T00:00:00.000Z";
const layout = createFinding({
  findingId: "f-legacy-layout",
  category: "style",
  severity: "major",
  message: "Algorithm 1 的行号与正文粘连，缺少换行。",
  source: "section-review",
  now: NOW,
  sectionId: "SEC03",
});
const plain = createFinding({
  findingId: "f-legacy-plain",
  category: "style",
  severity: "major",
  message: "术语在首次出现时没有定义。",
  source: "section-review",
  now: NOW,
  sectionId: "SEC03",
});
/** 旧版报告：没有任何认识状态字段 */
const report = {
  schemaVersion: 1,
  kind: "existing_paper_review",
  round: 1,
  runId: "w-legacy-0001",
  generatedAt: NOW,
  citationSemanticMode: "off",
  paper: { title: "合成旧报告" },
  review: { sectionsReviewed: 3, sectionsTotal: 3, findingsTotal: 2, bySeverity: { critical: 0, major: 2, minor: 0, info: 0 } },
  citationIntegrity: {},
  findings: [layout, plain],
};

let root: string;
let projectId: string;
let store: ReviewArtifactStore;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "paperteam-existing-review-read-"));
  const projects = new ProjectStore({ root });
  projectId = (await projects.create("旧报告读取守卫测试", {})).id;
  store = new ReviewArtifactStore(projects);
  await store.saveExistingReview(projectId, 1, report);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("旧报告读取时的待视觉核查标签", () => {
  it("latestExistingReview / findExistingReviewByRunId：版式判断带标记，其余意见不带", async () => {
    const latest = await store.latestExistingReview(projectId);
    expect(latest).not.toBeNull();
    const findings = latest!["findings"] as ReviewFinding[];
    expect(findings[0]!.visualCheckPending).toBe(true);
    expect(findings[0]!.visualCheckBasis).toEqual(["layout-claim"]);
    expect(findings[1]!.visualCheckPending).toBeUndefined();
    const byRun = await store.findExistingReviewByRunId(projectId, "w-legacy-0001");
    expect(byRun).not.toBeNull();
    expect((byRun!["report"]["findings"] as ReviewFinding[])[0]!.visualCheckPending).toBe(true);
    expect(await store.findExistingReviewByRunId(projectId, "w-other")).toBeNull();
  });

  it("磁盘上的原报告不被改写", async () => {
    const onDisk = JSON.parse(await readFile(join(root, projectId, "reviews", "existing-review-r1.json"), "utf8")) as unknown;
    expect(onDisk).toEqual(report);
  });
});
