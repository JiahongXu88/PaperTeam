import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { scanExperimentDirectory, scanResultToView } from "../src/scandir.js";
import { CliError } from "../src/errors.js";

let root: string;
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "paperteam-cli-scan-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "results"), { recursive: true });
  await mkdir(join(root, "output"), { recursive: true });
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, "results", "main-results.csv"), "metric,value\nmota,72.3\n", "utf8");
  await writeFile(join(root, "results", "消融 实验结果.xlsx"), "binaryish", "utf8");
  await writeFile(join(root, "metrics.json"), JSON.stringify({ idfp: 1145 }), "utf8");
  await writeFile(join(root, "experiment-manifest.yaml"), "dataset: synthetic\n", "utf8");
  await writeFile(join(root, "model.bin"), "binary", "utf8");
  await writeFile(join(root, ".git", "config"), "[core]", "utf8");
  await writeFile(join(root, "output", "run-abc.md"), "# 自己的报告", "utf8");
  // Windows 符号链接可能需要特权：失败则跳过该夹具（测试内按存在性断言）
  await symlink(join(root, "metrics.json"), join(root, "link.json"), "file").catch(() => undefined);
});

describe("scanExperimentDirectory", () => {
  it("收集支持类型文件（含中文名/空格），排除 output/、隐藏、不支持扩展名", async () => {
    const result = await scanExperimentDirectory(root);
    const paths = result.files.map((file) => file.relativePath);
    expect(paths).toContain("results/main-results.csv");
    expect(paths).toContain("results/消融 实验结果.xlsx");
    expect(paths).toContain("metrics.json");
    expect(paths).toContain("experiment-manifest.yaml");
    expect(paths).not.toContain("model.bin");
    expect(paths).not.toContain("output/run-abc.md");
    expect(paths).not.toContain(".git/config");
    const reasons = new Map(result.excluded.map((entry) => [entry.path, entry.reason]));
    expect(reasons.get("model.bin")).toBe("unsupported-extension");
    // output/ 目录整体排除（登记目录本身，不递归登记其内容）
    expect(reasons.get("output")).toBe("excluded-output-dir");
    expect(reasons.get(".git")).toBe("hidden-entry");
    expect(result.manifestProposal).toBe(true);
    // sha256 与内容一致
    const csv = result.files.find((file) => file.relativePath === "results/main-results.csv")!;
    expect(csv.sha256).toBe(createHash("sha256").update("metric,value\nmota,72.3\n").digest("hex"));
    expect(csv.bytes).toBe(Buffer.byteLength("metric,value\nmota,72.3\n", "utf8"));
  });

  it("符号链接被排除（若平台可创建）", async () => {
    const result = await scanExperimentDirectory(root);
    const link = result.excluded.find((entry) => entry.path === "link.json");
    if (link !== undefined) {
      expect(link.reason).toBe("symlink");
      expect(result.files.some((file) => file.relativePath === "link.json")).toBe(false);
    }
  });

  it("不存在的目录 → FILE_NOT_FOUND；空目录扫描返回空集（拒绝发生在命令层）", async () => {
    await expect(scanExperimentDirectory(join(root, "nope"))).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
    const empty = await mkdtemp(join(tmpdir(), "paperteam-cli-empty-"));
    cleanups.push(() => rm(empty, { recursive: true, force: true }));
    const emptyResult = await scanExperimentDirectory(empty);
    expect(emptyResult.files).toHaveLength(0);
  });

  it("视图投影不含文件字节", async () => {
    const result = await scanExperimentDirectory(root);
    const view = scanResultToView(result) as Record<string, unknown>;
    expect(JSON.stringify(view)).not.toContain('"data"');
    expect((view["files"] as Array<Record<string, unknown>>)[0]!["sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("额外排除目录生效（--exclude-dir）", async () => {
    const result = await scanExperimentDirectory(root, { extraExcludeDirs: ["results"] });
    expect(result.files.some((file) => file.relativePath.startsWith("results/"))).toBe(false);
    expect(result.excluded.find((entry) => entry.path === "results")?.reason).toBe("excluded-output-dir");
  });

  it("扫描拒绝错误是 CliError（exitCode=USAGE）", async () => {
    try {
      await scanExperimentDirectory(join(root, "nope"));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(2);
    }
  });
});
