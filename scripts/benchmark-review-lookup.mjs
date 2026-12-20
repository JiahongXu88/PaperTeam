import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ReviewArtifactStore } from "../backend/dist/review/reviewArtifacts.js";
import { ProjectStore } from "../backend/dist/project/ProjectStore.js";

const root = await mkdtemp(join(tmpdir(), "pt-lookup-"));
try {
  const projects = new ProjectStore({ root });
  const store = new ReviewArtifactStore(projects);
  const project = "p-synthetic";
  const dir = projects.reviewsDir(project);
  await mkdir(dir, { recursive: true });
  const count = 120;
  for (let n = 1; n <= count; n++) {
    const report = { runId: "w-" + n, findings: [], round: n, synthetic: "x".repeat(32768) };
    await writeFile(join(dir, store.existingReviewFileName(n)), JSON.stringify(report));
  }
  const samples = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    assert.equal((await store.findExistingReviewByRunId(project, "w-1"))?.round, 1);
    samples.push(performance.now() - start);
  }
  const coldMs = samples.shift();
  samples.sort((a,b)=>a-b);
  console.log(JSON.stringify({count,coldMs, warmMedianMs:samples[9],warmP95Ms:samples[18],modelCalls:0}));
  await store.saveExistingReview(project, 1, {runId:"w-changed"});
  assert.equal(await store.findExistingReviewByRunId(project, "w-1"), null);
} finally {
  await rm(root,{recursive:true,force:true});
}
