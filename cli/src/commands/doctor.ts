/**
 * paperteam doctor —— 服务面自检（区别于 `npm run doctor` 的部署环境自检）。
 *
 * 检查项全部来自后端真实自述（GET /health、/api/runtime/status、
 * /api/settings/model）：不做任何真实模型调用，不读取任何凭据本体。
 */

import { BackendClient, backendUnreachable } from "../client.js";
import { buildOk, type JsonEnvelope, type Reporter } from "../output.js";

export interface DoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly hint?: string;
}

interface HealthView {
  readonly status?: string;
  readonly runtime?: { ok?: boolean; status?: string; detail?: string };
}

interface RuntimeStatusView {
  readonly runtime?: { phase?: string; version?: string; detail?: string };
  readonly model?: { phase?: string; model?: string; detail?: string };
  readonly tools?: { pdfParser?: { phase?: string; detail?: string } };
}

interface ModelSettingsView {
  readonly model?: string;
  readonly configurationSource?: string;
  readonly apiKeyConfigured?: boolean;
  readonly apiKeySource?: string;
  readonly modelPhase?: string;
}

export async function runDoctor(client: BackendClient, reporter: Reporter): Promise<{ exitCode: number; envelope: JsonEnvelope }> {
  const checks: DoctorCheck[] = [];

  // 1. Node 兼容性（本地事实；根 package.json engines.node）
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  checks.push(
    nodeMajor === 22 || nodeMajor === 24 || nodeMajor === 25
      ? { id: "node", label: "Node 版本", status: "pass", detail: `v${process.versions.node}` }
      : {
          id: "node",
          label: "Node 版本",
          status: "fail",
          detail: `v${process.versions.node}（要求 22.22.3+ / 24.15+ / 25.9+）`,
          hint: "安装 Node 22 LTS 或更新版本后重试",
        },
  );

  // 2. 后端可达性（真实连接；不可达即失败，后续项跳过）
  let health: HealthView | null = null;
  try {
    health = await client.getJson<HealthView>("/health");
    checks.push({
      id: "backend",
      label: "后端可达",
      status: "pass",
      detail: `GET /health → ok（runtime ${health.runtime?.status ?? "?"}）`,
    });
  } catch (error) {
    checks.push({
      id: "backend",
      label: "后端可达",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      hint: "启动后端：仓库根目录 npm run dev（或 npm --prefix backend run dev）；自定义端口用 --base-url",
    });
  }

  if (health !== null) {
    // 3. 运行时就绪（Pi Runtime 健康）
    try {
      const { status } = await client.getJson<{ status: RuntimeStatusView }>("/api/runtime/status");
      const phase = status.runtime?.phase ?? "unknown";
      checks.push({
        id: "runtime",
        label: "Pi Runtime",
        status: phase === "healthy" ? "pass" : "fail",
        detail: `phase=${phase}${status.runtime?.version !== undefined ? ` · ${status.runtime.version}` : ""}${status.runtime?.detail !== undefined ? ` · ${status.runtime.detail}` : ""}`,
      });
      // 4. 模型配置（配置状态 ≠ 真实连通；不做模型探针）
      const modelPhase = status.model?.phase ?? "unknown";
      checks.push({
        id: "model",
        label: "模型配置",
        status: modelPhase === "configured" ? "pass" : modelPhase === "unknown" ? "warn" : "fail",
        detail: `phase=${modelPhase}${status.model?.model !== undefined ? ` · ${status.model.model}` : ""}${status.model?.detail !== undefined ? ` · ${status.model.detail}` : ""}`,
        hint: modelPhase === "configured" ? undefined : "在 Web UI（设置 → 模型）或后端环境变量 PAPERTEAM_PI_MODEL/PAPERTEAM_PI_API_KEY 配置",
      });
      // 5. PDF 解析工具链（后端自述：python + pymupdf）
      const pdf = status.tools?.pdfParser?.phase ?? "unknown";
      checks.push({
        id: "pdf-parser",
        label: "PDF 解析工具链（python + pymupdf）",
        status: pdf === "ready" ? "pass" : pdf === "unknown" ? "warn" : "fail",
        detail: `phase=${pdf}${status.tools?.pdfParser?.detail !== undefined ? ` · ${status.tools.pdfParser.detail}` : ""}`,
        hint: pdf === "ready" ? undefined : "pip install 'pymupdf>=1.24,<2'（Python 3 可执行）后重启后端",
      });
    } catch (error) {
      checks.push({
        id: "runtime",
        label: "Pi Runtime / 模型 / PDF 工具链",
        status: "fail",
        detail: `GET /api/runtime/status 失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // 6. 凭据来源（无 key 本体；configured 才能真实审稿）
    try {
      const { settings } = await client.getJson<{ settings: ModelSettingsView }>("/api/settings/model");
      const configured = settings.apiKeyConfigured === true;
      checks.push({
        id: "model-auth",
        label: "模型凭据状态",
        status: configured ? "pass" : "fail",
        detail: `apiKeyConfigured=${String(configured)}（来源 ${settings.apiKeySource ?? "?"}，配置来源 ${settings.configurationSource ?? "?"}）`,
        hint: configured ? undefined : "凭据存在 ≠ 真实连通；doctor 不做模型调用，可在 Web UI 用 Test Connection 验证",
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === "ApiError")) {
        throw backendUnreachable(error);
      }
      checks.push({
        id: "model-auth",
        label: "模型凭据状态",
        status: "warn",
        detail: `GET /api/settings/model 失败：${error.message}`,
      });
    }
  }

  const failed = checks.some((check) => check.status === "fail");
  const warned = checks.some((check) => check.status === "warn");
  const summary = failed ? "FAIL" : warned ? "WARN" : "PASS";
  for (const check of checks) {
    const mark = check.status === "pass" ? "OK  " : check.status === "warn" ? "WARN" : "FAIL";
    reporter.info(`[${mark}] ${check.label}：${check.detail}`);
    if (check.hint !== undefined && check.status !== "pass") {
      reporter.info(`       → ${check.hint}`);
    }
  }
  reporter.info(`结论：${summary}`);

  const envelope = buildOk("doctor", {
    checks,
    summary,
    failedChecks: checks.filter((check) => check.status === "fail").map((check) => check.id),
  });
  return { exitCode: failed ? 1 : 0, envelope };
}
