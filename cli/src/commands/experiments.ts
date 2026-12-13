/**
 * paperteam experiments —— 实验材料目录 / 实验包 / 事实快照（M18.2）。
 *
 * 全部映射既有后端 API（docs/API_CONTRACT.md §1.2 experiment-packages 组）：
 * CLI 不重写 Fact Guard、不代作者做科学事实决定；冻结走后端真实约束
 * （空事实 / 未裁决冲突会被后端拒绝）。
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { ApiError, type BackendClient } from "../client.js";
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js";
import { buildOk, type JsonEnvelope, type Reporter } from "../output.js";
import { scanExperimentDirectory, scanResultToView } from "../scandir.js";
import { buildDeterministicZip } from "../zip.js";

export interface ExperimentsOptions {
  readonly cwd?: string;
  readonly reporter: Reporter;
}

/** 与后端一致的实验文件角色枚举（PATCH edit-file 校验） */
const EXPERIMENT_ROLES: ReadonlySet<string> = new Set([
  "main_result", "baseline_result", "ablation_result", "experiment_config", "training_log",
  "evaluation_log", "dataset_description", "figure_asset", "notebook", "source_code", "documentation", "unknown",
]);

function apiErrorToCli(operation: string): (error: unknown) => never {
  return (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.httpStatus === 404) {
        throw new CliError({
          code: "PROJECT_NOT_FOUND",
          message: `${operation}失败：${error.message}`,
          exitCode: EXIT_FAILURE,
          detail: { backendCode: error.code },
        });
      }
      throw new CliError({
        code: "BACKEND_ERROR",
        message: `${operation}失败：${error.message}`,
        exitCode: EXIT_FAILURE,
        detail: { backendCode: error.code, httpStatus: error.httpStatus },
      });
    }
    throw error;
  };
}

/** inspect-dir：纯本地只读扫描（不连服务、不写项目） */
export async function inspectDirCommand(
  dir: string,
  options: ExperimentsOptions & { extraExcludeDirs?: readonly string[] },
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const result = await scanExperimentDirectory(dir, {
    cwd: options.cwd,
    ...(options.extraExcludeDirs !== undefined ? { extraExcludeDirs: options.extraExcludeDirs } : {}),
  });
  options.reporter.info(`目录：${result.root}`);
  options.reporter.info(`可选文件 ${result.files.length} 个（共 ${(result.totalBytes / 1024).toFixed(1)} KiB）；排除 ${result.excluded.length} 项`);
  for (const file of result.files) {
    options.reporter.info(`  + ${file.relativePath}（${file.bytes} bytes，sha256 ${file.sha256.slice(0, 12)}…）`);
  }
  for (const entry of result.excluded) {
    options.reporter.info(`  - ${entry.path}（${entry.reason}）`);
  }
  if (result.manifestProposal) {
    options.reporter.info("注：发现 experiment-manifest.yaml（外部 Agent 的材料提议，仅登记存在性，不代表作者核准）");
  }
  if (result.files.length === 0) {
    throw new CliError({
      code: "SCAN_REJECTED",
      message: "扫描结果为空：没有可导入的支持类型文件",
      exitCode: EXIT_USAGE,
      hint: "支持类型：csv / xlsx / json / jsonl / ndjson / yaml / yml / md / txt / ipynb",
    });
  }
  return {
    exitCode: 0,
    envelope: buildOk("experiments inspect-dir", { directory: scanResultToView(result) }),
  };
}

/** import-dir：扫描 → 确定性 ZIP → POST /experiment-packages（application/zip） */
export async function importDirCommand(
  client: BackendClient,
  dir: string,
  projectId: string,
  options: ExperimentsOptions & { packageName?: string },
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const result = await scanExperimentDirectory(dir, { cwd: options.cwd });
  if (result.files.length === 0) {
    throw new CliError({
      code: "SCAN_REJECTED",
      message: "扫描结果为空：没有可导入的支持类型文件",
      exitCode: EXIT_USAGE,
    });
  }
  // 同一份内存字节打包：扫描与打包之间无「源已变化」窗口
  const zip = buildDeterministicZip(
    result.files.map((file) => ({ path: file.relativePath, data: file.data })),
  );
  options.reporter.diag(`ZIP：${zip.length} bytes（${result.files.length} 文件，确定性构建）`);
  const packageName = options.packageName ?? `${result.root.split(/[\\/]/).pop() ?? "experiment"}.zip`;
  let response: { package: Record<string, unknown>; created: boolean };
  try {
    response = await client.postBuffer<{ package: Record<string, unknown>; created: boolean }>(
      `/api/projects/${projectId}/experiment-packages`,
      zip,
      "application/zip",
      { "X-Package-Name": encodeURIComponent(packageName) },
    );
  } catch (error) {
    return apiErrorToCli("实验包导入")(error);
  }
  const pkg = response.package;
  const summary = packageSummary(pkg);
  options.reporter.info(`实验包：${String(pkg["packageId"] ?? "?")}（${response.created ? "新建" : "已存在（同内容幂等）"}，状态 ${String(pkg["status"] ?? "?")}）`);
  options.reporter.info(`文件 ${String(summary["fileCount"])} 个；分组 ${String(summary["groupCount"])} 个；冲突 ${String(summary["conflictCount"])} 处`);
  for (const warning of (pkg["warnings"] as string[] | undefined) ?? []) {
    options.reporter.diag(`警告：${warning}`);
  }
  options.reporter.info(`下一步：paperteam experiments status --project ${projectId} --json`);
  return {
    exitCode: 0,
    envelope: buildOk("experiments import-dir", {
      projectId,
      packageName,
      package: summary,
      created: response.created,
      scan: scanResultToView(result),
    }),
  };
}

function packageSummary(pkg: Record<string, unknown>): Record<string, unknown> {
  const files = Array.isArray(pkg["files"]) ? (pkg["files"] as Record<string, unknown>[]) : [];
  const groups = Array.isArray(pkg["groups"]) ? (pkg["groups"] as Record<string, unknown>[]) : [];
  return {
    packageId: pkg["packageId"] ?? null,
    status: pkg["status"] ?? null,
    importedAt: pkg["importedAt"] ?? null,
    originalName: pkg["originalName"] ?? null,
    fileCount: files.length,
    parseFailures: files.filter((file) => file["parseStatus"] === "failed").length,
    unsupported: files.filter((file) => file["parseStatus"] === "unsupported").length,
    groupCount: groups.length,
    conflictCount: groups.filter((group) => group["status"] === "conflict").length,
    warnings: pkg["warnings"] ?? [],
  };
}

/** status：包列表 + 当前快照状态 + 方法事实状态（一次聚合视图） */
export async function statusCommand(
  client: BackendClient,
  projectId: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const rethrow = apiErrorToCli("实验包状态查询");
  const [packagesResponse, activeResponse, methodResponse] = await Promise.all([
    client.getJson<{ packages: Record<string, unknown>[] }>(`/api/projects/${projectId}/experiment-packages`).catch(rethrow),
    client.getJson<{ active: Record<string, unknown> | null }>(`/api/projects/${projectId}/experiment-packages/snapshots/active`).catch(rethrow),
    client.getJson<{ state: Record<string, unknown> | null }>(`/api/projects/${projectId}/experiment-packages/method-facts`).catch(rethrow),
  ]);
  const packages = packagesResponse.packages.map(packageSummary);
  options.reporter.info(`项目 ${projectId}：${packages.length} 个实验包`);
  for (const pkg of packages) {
    options.reporter.info(`  ${String(pkg["packageId"])}  ${String(pkg["status"])}  分组 ${String(pkg["groupCount"])} 冲突 ${String(pkg["conflictCount"])}`);
  }
  const active = activeResponse.active;
  options.reporter.info(
    active === null
      ? "当前事实快照：无（未冻结）"
      : `当前事实快照：${snapshotIdOf(active)}（${String(active["status"])}）`,
  );
  return {
    exitCode: 0,
    envelope: buildOk("experiments status", {
      projectId,
      packages,
      activeSnapshot: active === null ? null : { status: active["status"] ?? null, snapshotId: snapshotIdOf(active) },
      methodFacts: methodResponse.state ?? null,
    }),
  };
}

function snapshotIdOf(active: Record<string, unknown>): string | null {
  const snapshot = active["snapshot"];
  if (snapshot !== null && typeof snapshot === "object") {
    const id = (snapshot as Record<string, unknown>)["snapshotId"];
    return typeof id === "string" ? id : null;
  }
  return null;
}

/** packages show：单包视图（文件 / 分组 / 冲突全量） */
export async function packageShowCommand(
  client: BackendClient,
  projectId: string,
  packageId: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let pkg: Record<string, unknown>;
  try {
    const response = await client.getJson<{ package?: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/${packageId}`,
    );
    pkg = response.package ?? (response as unknown as Record<string, unknown>);
  } catch (error) {
    return apiErrorToCli("实验包查询")(error);
  }
  const groups = Array.isArray(pkg["groups"]) ? (pkg["groups"] as Record<string, unknown>[]) : [];
  for (const group of groups) {
    const conflicts = Array.isArray(group["conflicts"]) ? (group["conflicts"] as string[]) : [];
    if (group["status"] === "conflict" || conflicts.length > 0) {
      options.reporter.info(`冲突分组 ${String(group["id"])}：${conflicts.join("；") || "（见结构化输出）"}`);
    }
  }
  options.reporter.info(`包 ${packageId}：状态 ${String(pkg["status"] ?? "?")}`);
  return { exitCode: 0, envelope: buildOk("experiments packages show", { projectId, package: pkg }) };
}

/** packages edit-file：元数据修正（角色 / 分组；作者或 Agent 的整理动作） */
export async function packageEditFileCommand(
  client: BackendClient,
  projectId: string,
  packageId: string,
  input: { path: string; role: string; groupId: string },
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  if (!EXPERIMENT_ROLES.has(input.role)) {
    throw usageRoleError();
  }
  let pkg: Record<string, unknown>;
  try {
    const response = await client.patchJson<{ package?: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/${packageId}`,
      { path: input.path, role: input.role, groupId: input.groupId },
    );
    pkg = response.package ?? (response as unknown as Record<string, unknown>);
  } catch (error) {
    return apiErrorToCli("实验包文件修正")(error);
  }
  options.reporter.info(`已更新 ${input.path} → role=${input.role}, groupId=${input.groupId}`);
  return { exitCode: 0, envelope: buildOk("experiments packages edit-file", { projectId, packageId, package: packageSummary(pkg) }) };
}

/** packages confirm：作者确认实验组 / 评测范围（事实进入快照前置条件；显式作者动作） */
export async function packageConfirmCommand(
  client: BackendClient,
  projectId: string,
  packageId: string,
  input: { groupIds?: string[]; scopeIds?: string[] },
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  if ((input.groupIds ?? []).length === 0 && (input.scopeIds ?? []).length === 0) {
    throw new CliError({
      code: "USAGE",
      message: "需要至少一个 --groups <id,…> 或 --scopes <id,…>（要确认的实验组 / 评测范围）",
      exitCode: EXIT_USAGE,
      hint: "组/范围 id 见 paperteam experiments packages show --project <id> --package <packageId> --json",
    });
  }
  let pkg: Record<string, unknown>;
  try {
    const response = await client.postJson<{ package?: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/${packageId}/confirm`,
      {
        ...(input.groupIds !== undefined ? { groupIds: input.groupIds } : { groupIds: [] }),
        ...(input.scopeIds !== undefined ? { scopeIds: input.scopeIds } : { scopeIds: [] }),
      },
    );
    pkg = response.package ?? (response as unknown as Record<string, unknown>);
  } catch (error) {
    return apiErrorToCli("实验组确认")(error);
  }
  options.reporter.info(`已确认包 ${packageId} 的 ${input.groupIds?.length ?? 0} 个组 / ${input.scopeIds?.length ?? 0} 个范围（作者动作，记录真实 ≠ 外部核验）`);
  return { exitCode: 0, envelope: buildOk("experiments packages confirm", { projectId, packageId, package: packageSummary(pkg) }) };
}

function usageRoleError(): CliError {
  return new CliError({
    code: "USAGE",
    message: `--role 只能是 ${[...EXPERIMENT_ROLES].join(" | ")}`,
    exitCode: EXIT_USAGE,
  });
}

/** snapshot preview：只读预览（不冻结） */
export async function snapshotPreviewCommand(
  client: BackendClient,
  projectId: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let preview: Record<string, unknown>;
  try {
    const response = await client.getJson<{ preview: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/snapshot-preview`,
    );
    preview = response.preview;
  } catch (error) {
    return apiErrorToCli("事实快照预览")(error);
  }
  const conflicts = Array.isArray(preview["conflicts"]) ? (preview["conflicts"] as Record<string, unknown>[]) : [];
  options.reporter.info(
    `预览：事实 ${String(preview["factCount"] ?? "?")} 条；未裁决冲突 ${conflicts.length} 处；可冻结=${String(preview["freezable"] ?? "?")}`,
  );
  for (const conflict of conflicts.slice(0, 10)) {
    options.reporter.info(`  冲突 ${String(conflict["code"])}：${String(conflict["detail"] ?? "")}`);
  }
  if (Array.isArray(preview["blockingReasons"]) && (preview["blockingReasons"] as string[]).length > 0) {
    for (const reason of preview["blockingReasons"] as string[]) {
      options.reporter.info(`  阻断：${reason}`);
    }
  }
  return { exitCode: 0, envelope: buildOk("experiments snapshot preview", { projectId, preview }) };
}

/** snapshot freeze：显式作者动作（后端强制：空事实 / 未裁决冲突 → 拒绝） */
export async function snapshotFreezeCommand(
  client: BackendClient,
  projectId: string,
  options: ExperimentsOptions & { note?: string },
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  options.reporter.diag("冻结前提示：后端会在冻结时强制校验（空事实 / 未裁决冲突将被拒绝）");
  let response: { snapshot: Record<string, unknown> };
  try {
    response = await client.postJson<{ snapshot: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/snapshots`,
      options.note !== undefined ? { note: options.note } : {},
    );
  } catch (error) {
    return apiErrorToCli("事实快照冻结")(error);
  }
  const snapshot = response.snapshot;
  options.reporter.info(`已冻结快照：${String(snapshot["snapshotId"] ?? "?")}（版本 ${String(snapshot["version"] ?? "?")}）`);
  return { exitCode: 0, envelope: buildOk("experiments snapshot freeze", { projectId, snapshot }) };
}

/** snapshot list */
export async function snapshotListCommand(
  client: BackendClient,
  projectId: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let snapshots: Record<string, unknown>[];
  try {
    ({ snapshots } = await client.getJson<{ snapshots: Record<string, unknown>[] }>(
      `/api/projects/${projectId}/experiment-packages/snapshots`,
    ));
  } catch (error) {
    return apiErrorToCli("快照列表")(error);
  }
  options.reporter.info(`项目 ${projectId}：${snapshots.length} 个已冻结快照`);
  for (const snapshot of snapshots) {
    options.reporter.info(`  ${String(snapshot["snapshotId"])}  v${String(snapshot["version"])}  ${String(snapshot["createdAt"])}`);
  }
  return { exitCode: 0, envelope: buildOk("experiments snapshot list", { projectId, snapshots }) };
}

/** facts decide：作者对实验事实的授权决定（exclude / include） */
export async function factsDecideCommand(
  client: BackendClient,
  projectId: string,
  input: { exclude?: string[]; include?: string[]; reason?: string },
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  if (input.exclude === undefined && input.include === undefined) {
    throw new CliError({
      code: "USAGE",
      message: "至少给出 --exclude <ids> 或 --include <ids> 之一（逗号分隔的事实范围 id）",
      exitCode: EXIT_USAGE,
    });
  }
  let response: { excludedCount: number; excluded: Record<string, unknown> };
  try {
    response = await client.postJson<{ excludedCount: number; excluded: Record<string, unknown> }>(
      `/api/projects/${projectId}/experiment-packages/fact-decisions`,
      {
        ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
    );
  } catch (error) {
    return apiErrorToCli("事实授权决定")(error);
  }
  options.reporter.info(`已记录：排除 ${response.excludedCount} 项实验事实范围`);
  return { exitCode: 0, envelope: buildOk("experiments facts decide", { projectId, ...response }) };
}

/** method-facts status */
export async function methodFactsStatusCommand(
  client: BackendClient,
  projectId: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let response: { state: Record<string, unknown> | null; sheets: Record<string, unknown>[] };
  try {
    response = await client.getJson<{ state: Record<string, unknown> | null; sheets: Record<string, unknown>[] }>(
      `/api/projects/${projectId}/experiment-packages/method-facts`,
    );
  } catch (error) {
    return apiErrorToCli("方法事实查询")(error);
  }
  options.reporter.info(`方法事实状态：${response.state === null ? "无" : JSON.stringify(response.state).slice(0, 200)}`);
  return { exitCode: 0, envelope: buildOk("experiments method-facts status", { projectId, ...response }) };
}

/** method-facts confirm：显式作者确认（facts 来自本地 JSON 文件） */
export async function methodFactsConfirmCommand(
  client: BackendClient,
  projectId: string,
  input: { factsFile: string; methodVersion?: string; note?: string },
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const cwd = options.cwd ?? process.cwd();
  const absolutePath = isAbsolute(input.factsFile) ? input.factsFile : resolve(cwd, input.factsFile);
  const raw = await readFile(absolutePath, "utf8").catch(() => {
    throw new CliError({ code: "FILE_NOT_FOUND", message: `事实文件不存在：${absolutePath}`, exitCode: EXIT_USAGE });
  });
  let facts: unknown;
  try {
    facts = JSON.parse(raw);
  } catch (error) {
    throw new CliError({
      code: "USAGE",
      message: `事实文件不是合法 JSON：${absolutePath}（${error instanceof Error ? error.message : String(error)}）`,
      exitCode: EXIT_USAGE,
    });
  }
  let response: { sheet: Record<string, unknown>; state: Record<string, unknown> | null };
  try {
    response = await client.putJson<{ sheet: Record<string, unknown>; state: Record<string, unknown> | null }>(
      `/api/projects/${projectId}/experiment-packages/method-facts`,
      {
        facts,
        ...(input.methodVersion !== undefined ? { methodVersion: input.methodVersion } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
    );
  } catch (error) {
    return apiErrorToCli("方法事实确认")(error);
  }
  options.reporter.info(`已确认方法事实（${String(response.sheet["methodVersion"] ?? "?")}）`);
  return { exitCode: 0, envelope: buildOk("experiments method-facts confirm", { projectId, ...response }) };
}

/** method-facts revoke：显式作者撤销（必须给原因） */
export async function methodFactsRevokeCommand(
  client: BackendClient,
  projectId: string,
  reason: string,
  options: ExperimentsOptions,
): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  let response: { state: Record<string, unknown> | null };
  try {
    response = await client.postJson<{ state: Record<string, unknown> | null }>(
      `/api/projects/${projectId}/experiment-packages/method-facts/revoke`,
      { reason },
    );
  } catch (error) {
    return apiErrorToCli("方法事实撤销")(error);
  }
  options.reporter.info("已撤销方法事实确认");
  return { exitCode: 0, envelope: buildOk("experiments method-facts revoke", { projectId, ...response }) };
}
