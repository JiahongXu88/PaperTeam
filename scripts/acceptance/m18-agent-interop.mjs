#!/usr/bin/env node
/**
 * M18.2 Agent 互操作验收脚本（合成材料；不含任何真实科研数据）。
 *
 * 模拟「数据整理 Agent 交付材料目录 → 外部编排脚本只通过 CLI 与 PaperTeam 协作」：
 *   材料目录 → inspect-dir → import-dir → 包状态 → 作者确认组
 *   → snapshot preview（冲突场景：第二个包制造 SAME_KEY_DIFFERENT_VALUE）
 *   → 冻结被拒（冲突未裁决）→ 作者 facts decide 排除一方 → 合法冻结
 *   → 冲突未被自动升级为事实的证明
 *
 * 运行（本地；真实后端 + scripted runtime 保证离线可复现）：
 *   node scripts/acceptance/m18-agent-interop.mjs --base-url http://127.0.0.1:3100
 * 缺省自己拉起一个临时 scripted 后端（需要 backend/dist 已构建）。
 * 真实模型验收单独执行，见 docs/research/M18_CLI_IMPLEMENTATION_AND_ACCEPTANCE.md。
 *
 * 退出码：0 = 全部编排步骤按预期完成；1 = 任何一步偏离预期。
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cliDist = join(repoRoot, "cli", "dist", "index.js");
const backendDist = join(repoRoot, "backend", "dist", "index.js");

// ---- 参数 ----
const args = process.argv.slice(2);
function argValue(name) {
  const index = args.indexOf(`--${name}`);
  return index !== -1 ? args[index + 1] : undefined;
}
const externalBaseUrl = argValue("base-url");
const keepOnFinish = args.includes("--keep");

if (!existsSync(cliDist)) {
  console.error(`[m18-interop] 缺少 CLI 构建产物：${cliDist}（先 npm --prefix cli run build）`);
  process.exit(1);
}

/** 运行 CLI；JSON 模式；返回 { exitCode, json, stdout, stderr } */
function cli(base, cliArgs) {
  const result = spawnSync(process.execPath, [cliDist, ...cliArgs, "--base-url", base, "--json"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // 非 JSON（不应发生）：保留 null 供诊断
  }
  return { exitCode: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function step(label, outcome, expect) {
  const ok = expect(outcome);
  const mark = ok ? "PASS" : "FAIL";
  console.log(`[${mark}] ${label}${outcome.json !== null && outcome.json.error !== null && outcome.json.error.message !== undefined && !ok ? ` — ${outcome.json.error.message}` : ""}`);
  if (!ok) {
    console.error(`      stdout: ${String(outcome.stdout).slice(0, 600)}`);
    console.error(`      stderr: ${String(outcome.stderr).slice(0, 600)}`);
    process.exitCode = 1;
  }
  return ok;
}

async function main() {
  // ---- 0. 后端（外部给定 or 临时 scripted）----
  let backend;
  let baseUrl = externalBaseUrl;
  let runtimeRoot;
  let port;
  if (baseUrl === undefined) {
    if (!existsSync(backendDist)) {
      console.error(`[m18-interop] 缺少后端构建产物：${backendDist}（先 npm --prefix backend run build）`);
      process.exit(1);
    }
    runtimeRoot = await mkdtemp(join(tmpdir(), "m18-interop-root-"));
    const probe = spawnSync(process.execPath, ["-e", "require('node:net').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port);process.exit(0);})"], { encoding: "utf8" });
    port = Number.parseInt(probe.stdout.trim(), 10);
    baseUrl = `http://127.0.0.1:${port}`;
    backend = spawn(process.execPath, [backendDist], {
      cwd: runtimeRoot,
      env: {
        ...process.env,
        PAPERTEAM_PORT: String(port),
        PAPERTEAM_RUNTIME_ROOT: runtimeRoot,
        PROJECTS_ROOT: join(runtimeRoot, "projects"),
        PAPERTEAM_TEST_RUNTIME: "scripted",
        CITATION_METADATA_ENABLED: "0",
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let log = "";
    backend.stdout.on("data", (chunk) => { log += chunk.toString("utf8"); });
    backend.stderr.on("data", (chunk) => { log += chunk.toString("utf8"); });
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        const response = await fetch(`${baseUrl}/health`);
        if (response.ok) break;
      } catch { /* 未就绪 */ }
      if (Date.now() > deadline) throw new Error(`后端未就绪：\n${log.slice(-1500)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  console.log(`[m18-interop] 后端：${baseUrl}${backend !== undefined ? "（临时 scripted）" : "（外部）"}`);

  // ---- 1. 合成材料目录（外部 Agent 交付物）----
  const workRoot = await mkdtemp(join(tmpdir(), "m18-interop-work-"));
  const materialDir = join(workRoot, "submission-synthetic-01");
  await mkdir(join(materialDir, "results"), { recursive: true });
  await mkdir(join(materialDir, "output"), { recursive: true });
  await writeFile(
    join(materialDir, "experiment-manifest.yaml"),
    [
      "schema: paperteam.experiment-manifest/v1",
      "dataset:",
      "  name: synthetic-mot-subset",
      "  split: train-val-test（test 为留出集）",
      "protocol:",
      "  evaluation: MOTA/IDF1，逐帧匹配 IoU 0.5",
      "  seed: 2026",
      "method:",
      "  name: synthetic-track",
      "  version: v1",
      "files:",
      "  - path: results/main-results.csv",
      "    role: main_result",
      "    groupId: main",
      "notes: >",
      "  合成验收材料；清单只是提议，数值以文件为准。",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(materialDir, "results", "main-results.csv"),
    ["method,dataset,split,MOTA,IDF1", "synthetic-track,synthetic-mot-subset,test,72.3,68.1", ""].join("\n"),
    "utf8",
  );
  await writeFile(join(materialDir, "results", "run-notes.md"), "合成运行说明（documentation 角色）。", "utf8");
  await writeFile(join(materialDir, "output", "run-internal.md"), "# 不应被导入的自产报告", "utf8");
  await writeFile(join(materialDir, "model.bin"), "binary-blob", "utf8");

  // 冲突目录：同名指标不同数值（SAME_KEY_DIFFERENT_VALUE 场景）
  const conflictDir = join(workRoot, "submission-synthetic-conflict");
  await mkdir(join(conflictDir, "results"), { recursive: true });
  await writeFile(
    join(conflictDir, "results", "main-results.csv"),
    ["method,dataset,split,MOTA,IDF1", "synthetic-track,synthetic-mot-subset,test,73.9,69.4", ""].join("\n"),
    "utf8",
  );

  try {
    // ---- 2. 项目 ----
    const projectResponse = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M18 互操作验收（合成）", workflowKind: "existing_paper_review" }),
    });
    const project = await projectResponse.json();
    const projectId = project.project.id;
    console.log(`[m18-interop] 项目：${projectId}`);

    // ---- 3. inspect-dir（只读；排除 output/ 与不支持类型）----
    const inspect = cli(baseUrl, ["experiments", "inspect-dir", materialDir]);
    step("inspect-dir 只读扫描成功", inspect, (o) => o.exitCode === 0 && o.json.ok === true);
    const directory = inspect.json.directory;
    const included = directory.files.map((file) => file.relativePath);
    console.log(`      收录 ${included.length} 文件：${included.join("、")}`);
    step("排除 output/ 自产报告", inspect, (o) => !o.json.directory.files.some((f) => f.relativePath.startsWith("output/")));
    step("排除不支持扩展名 model.bin", inspect, (o) => o.json.directory.excluded.some((e) => e.path === "model.bin" && e.reason === "unsupported-extension"));
    step("manifest 提议已登记", inspect, (o) => o.json.directory.manifestProposal === true);
    step("逐文件 sha256", inspect, (o) => o.json.directory.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));

    // ---- 4. import-dir → 包状态 ----
    const imported = cli(baseUrl, ["experiments", "import-dir", materialDir, "--project", projectId]);
    step("import-dir 成功导入", imported, (o) => o.exitCode === 0 && o.json.created === true && typeof o.json.package.packageId === "string");
    const packageId = imported.json.package.packageId;
    console.log(`      包：${packageId}（状态 ${imported.json.package.status}）`);

    const status = cli(baseUrl, ["experiments", "status", "--project", projectId]);
    step("status 聚合视图", status, (o) => o.exitCode === 0 && Array.isArray(o.json.packages) && o.json.packages.length === 1);

    // ---- 5. 作者确认组 → preview 有事实 ----
    const confirmed = cli(baseUrl, ["experiments", "packages", "confirm", "--project", projectId, "--package", packageId, "--groups", "main"]);
    step("作者确认组 main（显式终端动作）", confirmed, (o) => o.exitCode === 0);

    const preview1 = cli(baseUrl, ["experiments", "snapshot", "preview", "--project", projectId]);
    step("preview 出现可冻结事实（确认后才进入）", preview1, (o) => o.exitCode === 0 && o.json.preview.factCount > 0 && (o.json.preview.conflicts ?? []).length === 0);
    console.log(`      事实 ${preview1.json.preview.factCount} 条，冲突 0`);

    // ---- 6. 冲突包：导入 → 冲突可见 → 冻结被拒 ----
    const conflictImport = cli(baseUrl, ["experiments", "import-dir", conflictDir, "--project", projectId]);
    step("冲突包导入成功（partial 成功如实）", conflictImport, (o) => o.exitCode === 0 && o.json.created === true);
    const conflictPackageId = conflictImport.json.package.packageId;
    const conflictConfirm = cli(baseUrl, ["experiments", "packages", "confirm", "--project", projectId, "--package", conflictPackageId, "--groups", "main"]);
    step("作者确认冲突包（冲突数据不自动升级为事实，只进入裁决视野）", conflictConfirm, (o) => o.exitCode === 0);

    const preview2 = cli(baseUrl, ["experiments", "snapshot", "preview", "--project", projectId]);
    step("preview 检出未裁决冲突（SAME_KEY_DIFFERENT_VALUE）", preview2, (o) => o.exitCode === 0 && (o.json.preview.conflicts ?? []).some((c) => c.code === "SAME_KEY_DIFFERENT_VALUE"));
    console.log(`      冲突 ${(preview2.json.preview.conflicts ?? []).length} 处：${(preview2.json.preview.conflicts ?? []).map((c) => c.code).join("、")}`);

    const freezeBlocked = cli(baseUrl, ["experiments", "snapshot", "freeze", "--project", projectId, "--note", "不应成功"]);
    step("冻结被拒（冲突未裁决；CLI 无旁路）", freezeBlocked, (o) => o.exitCode === 1 && o.json.error.code === "BACKEND_ERROR" && String(o.json.error.message).includes("冲突"));

    // ---- 7. 作者裁决 → 合法冻结 ----
    // 每个 SAME_KEY_DIFFERENT_VALUE 冲突：排除「旧包」一侧（保留 conflict 目录一侧；合成场景任意明确选择均可）
    const toExclude = [];
    for (const conflict of preview2.json.preview.conflicts ?? []) {
      if (conflict.code !== "SAME_KEY_DIFFERENT_VALUE") continue;
      const oldSides = (conflict.sides ?? []).filter((side) => side.packageId !== conflictPackageId);
      if (oldSides.length > 0) {
        for (const side of oldSides) if (side.factId) toExclude.push(side.factId);
      } else if ((conflict.sides ?? []).length > 1 && conflict.sides[0].factId) {
        toExclude.push(conflict.sides[0].factId);
      }
    }
    if (toExclude.length > 0) {
      const decided = cli(baseUrl, ["experiments", "facts", "decide", "--project", projectId, "--exclude", [...new Set(toExclude)].join(","), "--reason", "合成冲突裁决：保留新口径"]);
      step("作者 facts decide 排除冲突一方", decided, (o) => o.exitCode === 0);
    } else {
      console.log("[WARN] 未定位到可裁决的冲突侧；跳过裁决步骤");
    }

    const preview3 = cli(baseUrl, ["experiments", "snapshot", "preview", "--project", projectId]);
    const freeze = cli(baseUrl, ["experiments", "snapshot", "freeze", "--project", projectId, "--note", "合成验收基线"]);
    step("裁决后合法冻结", freeze, (o) => o.exitCode === 0 && typeof o.json.snapshot.snapshotId === "string");
    if (freeze.exitCode === 0) {
      console.log(`      快照：${freeze.json.snapshot.snapshotId}（v${freeze.json.snapshot.version}）`);
    }

    const snapshotList = cli(baseUrl, ["experiments", "snapshot", "list", "--project", projectId]);
    step("快照列表可查", snapshotList, (o) => o.exitCode === 0 && o.json.snapshots.length >= 1);

    // ---- 8. 状态再确认 ----
    const statusFinal = cli(baseUrl, ["experiments", "status", "--project", projectId]);
    step("最终 status：active snapshot 指向冻结版本", statusFinal, (o) => o.exitCode === 0 && o.json.activeSnapshot !== null && o.json.activeSnapshot.status !== "stale");

    console.log(process.exitCode === 1 ? "\n[m18-interop] 存在失败步骤（见上）" : "\n[m18-interop] 全部编排步骤按预期完成（合成场景）");
  } finally {
    if (backend !== undefined && backend.exitCode === null) {
      backend.kill();
      await new Promise((resolve) => { backend.once("exit", resolve); setTimeout(resolve, 5000).unref(); });
    }
    if (!keepOnFinish) {
      await rm(workRoot, { recursive: true, force: true });
      if (runtimeRoot !== undefined) await rm(runtimeRoot, { recursive: true, force: true });
    } else {
      console.log(`[m18-interop] --keep：保留 ${workRoot}${runtimeRoot !== undefined ? ` 与 ${runtimeRoot}` : ""}`);
    }
  }
}

main().catch((error) => {
  console.error(`[m18-interop] 异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
});
