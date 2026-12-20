/**
 * Model Settings 服务：Settings UI 的后端编排层。
 *
 * 职责（全部经 Pi 官方公开 API，不 deep import、不自建第二套 credential）：
 * - 状态读取：生效配置解析（env > stored）、provider 凭据就绪（不含 key 本体）
 * - 模型目录：providers / per-provider models 的安全 metadata DTO
 * - 保存：模型偏好 → ModelSettingsStore；API Key → ModelRuntime.login
 *   （官方 credential 写路径：RuntimeCredentials.modify → agentDir/auth.json，
 *   并同步 provider 快照；Key 不进日志）；Z.AI API 通道 → 存储绑定 +
 *   syncApiChannelRegistrations（Pi provider baseUrl override，Test 与
 *   真实 Runtime 共享同一 resolver，见 apiChannels.ts）
 * - 清除：ModelRuntime.logout（删 auth.json 条目 + 内存覆盖层 + 同步）
 * - Test Connection：completeSimple 最小真实调用（可携带未保存的 Key，
 *   经 options.apiKey 覆盖式注入，不落盘、不建 AgentSession、不写 Workspace）
 * - 生效：adapter.reconfigure（在途 run > 0 时拒绝，409；新 Run 用新配置）
 * - 自定义提供商：CustomProviderStore 持久化 + ModelRuntime.registerProvider
 *   注入 Pi 扩展层（启动时重放；Key 同样走 login/logout）
 *
 * 优先级（与 config.ts / 文档一致）：
 *   PAPERTEAM_PI_MODEL / PAPERTEAM_PI_API_KEY（env，最高）
 *   > Settings UI 保存的本地配置（model.json + auth.json）
 *   > 未配置
 * env 覆盖时保存仍被允许（持久化到本地，env 不存在时生效），但状态
 * configurationSource=environment 明确提示，避免「保存后看似生效实则被 env
 * 覆盖」的误导。
 */

import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";

import { BusinessError, ModelConfigBusyError, NotFoundError } from "../errors.js";
import { parseModelSpec } from "../runtime/PiRuntimeAdapter.js";
import { AGENT_DEFAULT_THINKING_LEVEL, AGENT_MODEL_THINKING_LEVELS } from "../runtime/pi/agentThinkingDefaults.js";
import { PI_RUNTIME_VERSION } from "../runtime/pi/version.js";
import type { RuntimeHealth } from "../runtime/types.js";
import { isImageCapable, resolveVisionModel } from "../vision/capabilities.js";
import type { VisionUnavailableReason } from "../vision/types.js";
import {
  type ApiChannel,
  isApiChannelValue,
  resolveApiChannelBaseUrl,
  supportsApiChannels,
  syncApiChannelRegistrations,
} from "./apiChannels.js";
import {
  type CustomProviderApi,
  type CustomProviderConfig,
  type CustomProviderStore,
  generateProviderId,
  toProviderConfigInput,
  validateCustomProviderInput,
} from "./CustomProviderStore.js";
import {
  type DiscoveryResult,
  discoverModels,
} from "./ModelDiscovery.js";
import {
  AGENT_MODEL_KEYS,
  type AgentModelKey,
  type ModelSettingsStore,
  type StoredModelSettings,
} from "./ModelSettingsStore.js";

/** Test Connection 的最小真实调用超时（毫秒） */
const TEST_CONNECTION_TIMEOUT_MS = 30_000;

/** Test Connection 的输出预算（提示词只要求回答 OK，压低以最小化按量计费成本） */
const TEST_CONNECTION_MAX_TOKENS = 64;

/** 返回给前端的错误详情截断上限（不透传 Pi/provider 原始长文本） */
const DETAIL_MAX_CHARS = 300;

/** Settings 需要的 Runtime 能力子集（PiRuntimeAdapter 结构满足；测试可注入 fake） */
export interface ModelSettingsRuntime {
  healthCheck(): Promise<RuntimeHealth>;
  modelStatusSnapshot(): Promise<{
    phase: "configured" | "not_configured" | "unknown";
    providers: string[];
    detail: string;
  }>;
  readonly resolvedModel?: string;
  reconfigure(modelSpec: string | undefined): Promise<unknown>;
  runtimeStats(): { activeRuns: number; managedSessions: number };
}

export interface ModelSettingsEnv {
  /** PAPERTEAM_PI_MODEL（已 trim；未设置为 undefined） */
  piModel?: string;
  /** PAPERTEAM_PI_API_KEY（已 trim；未设置为 undefined） */
  piApiKey?: string;
}

export interface ModelSettingsStatus {
  /** 生效模型的 provider 段（模型未配置时缺省） */
  provider?: string;
  /** 生效模型的 model-id 段（provider 之后整体；可含 "/"，如 openrouter 的 anthropic/claude-sonnet-4） */
  modelId?: string;
  /** 生效模型 "provider/model-id"（env 覆盖时为 env 值） */
  model?: string;
  /** Settings UI 保存的本地偏好（可能与生效值不同：env 覆盖时） */
  savedModel?: string;
  /** provider 是否有可用凭据（任何来源：env / auth.json / 标准环境变量） */
  apiKeyConfigured: boolean;
  /** 凭据来源（不含 key 本体） */
  apiKeySource: "environment" | "stored" | "none";
  /** 生效配置来源：环境变量 > 本地保存 > 未配置 */
  configurationSource: "environment" | "stored" | "not_configured";
  /** 是否存在 env 覆盖（PAPERTEAM_PI_MODEL / PAPERTEAM_PI_API_KEY 任一存在） */
  envOverride: boolean;
  runtimePhase: "healthy" | "unhealthy";
  runtimeVersion: string;
  modelPhase: "configured" | "not_configured" | "unknown";
  modelDetail: string;
  /** 人读状态说明（env 覆盖提示在此） */
  detail: string;
  /**
   * Z.AI API 通道（生效 provider 支持双通道时才有值）：
   * coding_plan（默认）/ general_api。Test Connection 与真实 Runtime
   * 共享同一通道 → 同一 endpoint；无 key 本体。
   */
  apiChannel?: ApiChannel;
  /** per-Agent 模型配置视图（M5.7；含 override 与生效值；无 key） */
  agents?: AgentModelView[];
  /** Vision 模型解析视图（M10.2：显式设置 > 默认模型复用；不可用时明确说明） */
  vision?: VisionModelStatusView;
}

/** Vision 模型状态视图（M10.2；不含任何 key） */
export interface VisionModelStatusView {
  /** Settings 保存的显式 Vision 模型规格（未设置时缺省） */
  savedModel?: string;
  /** 实际将用于图片分析的模型（不可用时缺省） */
  model?: string;
  source: "vision_setting" | "default_model" | "unavailable";
  /** source=unavailable 时的原因码 */
  reason?: VisionUnavailableReason;
  /** 解析到模型时其 provider 是否有凭据 */
  authConfigured?: boolean;
  detail: string;
}

/**
 * 单个业务 Agent 的模型配置视图（M5.7）。override 存在时 effective = override
 * （独立于 env 对默认模型的覆盖——env 只钉住默认），否则继承默认。
 */
export interface AgentModelView {
  key: AgentModelKey;
  /** 保存的 override 规格 "provider/model-id"（继承默认时缺省） */
  override?: string;
  /** override 的 provider 段（前端不拆字符串） */
  overrideProvider?: string;
  /** override 的 model-id 段（provider 之后整体；可含 "/"） */
  overrideModelId?: string;
  /** 该 Agent 实际使用的 "provider/model-id"（默认未配置且无 override 时缺省） */
  effective?: string;
  source: "agent_override" | "default";
  /** override provider 是否有可用凭据（不含 key 本体） */
  authConfigured?: boolean;
}

export interface ModelProviderOption {
  id: string;
  name: string;
  /** provider 是否已有可用凭据（不含 key 本体） */
  authConfigured: boolean;
  /** 是否支持经 Settings UI 保存 API Key（provider.auth.apiKey.login 存在） */
  apiKeyLoginSupported: boolean;
  /** 是否支持 Coding Plan / General API 双通道选择（Z.AI 家族 provider） */
  apiChannelSupported?: boolean;
  modelCount: number;
  /** builtin = Pi 内置或 agentDir/models.json；custom = Settings UI 添加的自定义提供商 */
  source: "builtin" | "custom";
}

/** 自定义提供商 DTO（配置本体 + 凭据是否就绪；不含 key） */
export interface CustomProviderView extends CustomProviderConfig {
  authConfigured: boolean;
}

export interface ModelOption {
  modelId: string;
  displayName: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: string[];
}

export type ModelTestResultCode =
  | "AUTH_FAILED"
  | "MODEL_NOT_FOUND"
  | "PROVIDER_UNAVAILABLE"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "BAD_REQUEST"
  | "THINKING_INCOMPATIBLE"
  | "UNKNOWN";

export interface ModelTestResult {
  ok: boolean;
  provider: string;
  model: string;
  latencyMs?: number;
  /** 失败分类（ok=true 时缺省） */
  code?: ModelTestResultCode;
  /** 失败详情（截断 + 脱敏；不含 key） */
  detail?: string;
}

export interface ModelSettingsServiceOptions {
  modelRuntime: ModelRuntime;
  runtime: ModelSettingsRuntime;
  store: ModelSettingsStore;
  customProviders: CustomProviderStore;
  env: ModelSettingsEnv;
  log?: (message: string) => void;
}

/**
 * 启动时把持久化的自定义提供商重放进 ModelRuntime（必须在 PiRuntimeAdapter
 * 解析启动模型之前调用，否则偏好指向自定义提供商时 Runtime 会判 not_configured）。
 * 单条注册失败只记日志、不阻塞启动。
 */
export async function registerStoredCustomProviders(
  modelRuntime: ModelRuntime,
  store: CustomProviderStore,
  log: (message: string) => void = () => {},
): Promise<number> {
  let registered = 0;
  for (const config of await store.load()) {
    try {
      modelRuntime.registerProvider(config.id, toProviderConfigInput(config));
      registered += 1;
    } catch (error) {
      log(`[model-settings] 自定义提供商 ${config.id} 注册失败：${errorText(error)}`);
    }
  }
  return registered;
}

export class ModelSettingsService {
  private readonly modelRuntime: ModelRuntime;
  private readonly runtime: ModelSettingsRuntime;
  private readonly store: ModelSettingsStore;
  private readonly customProviders: CustomProviderStore;
  private readonly env: ModelSettingsEnv;
  private readonly log: (message: string) => void;

  constructor(options: ModelSettingsServiceOptions) {
    this.modelRuntime = options.modelRuntime;
    this.runtime = options.runtime;
    this.store = options.store;
    this.customProviders = options.customProviders;
    this.env = options.env;
    this.log = options.log ?? (() => {});
  }

  // ---- 状态读取（GET /api/settings/model；不含任何 key） ----

  async getStatus(): Promise<ModelSettingsStatus> {
    const stored = await this.store.load();
    const envModel = this.env.piModel;
    const envOverride = envModel !== undefined || this.env.piApiKey !== undefined;
    const effectiveModel = envModel ?? stored.model;
    const parsed = effectiveModel !== undefined ? parseModelSpec(effectiveModel) : undefined;

    const [health, modelStatus] = await Promise.all([
      this.runtime.healthCheck(),
      this.runtime.modelStatusSnapshot(),
    ]);

    let apiKeyConfigured = false;
    let apiKeySource: ModelSettingsStatus["apiKeySource"] = "none";
    if (parsed !== undefined) {
      const auth = this.getAuthStatus(parsed.provider);
      apiKeyConfigured = auth.configured;
      apiKeySource = auth.source;
    }

    const configurationSource: ModelSettingsStatus["configurationSource"] = envOverride
      ? "environment"
      : stored.model !== undefined
        ? "stored"
        : "not_configured";

    // M10.2 Vision 解析视图：显式 visionModel > 默认模型（须 image-capable + 凭据）
    const vision = this.toVisionModelView(stored.visionModel, effectiveModel);

    // Z.AI API 通道视图（生效 provider 支持双通道时才有值；无 key 本体）
    const apiChannel = effectiveApiChannel(parsed?.provider, stored);

    return {
      ...(parsed !== undefined ? { provider: parsed.provider } : {}),
      ...(parsed !== undefined ? { modelId: parsed.modelId } : {}),
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(stored.model !== undefined ? { savedModel: stored.model } : {}),
      apiKeyConfigured,
      apiKeySource,
      configurationSource,
      envOverride,
      runtimePhase: health.ok ? "healthy" : "unhealthy",
      runtimeVersion: PI_RUNTIME_VERSION,
      modelPhase: modelStatus.phase,
      modelDetail: modelStatus.detail,
      detail: describeSource(configurationSource),
      ...(apiChannel !== undefined ? { apiChannel } : {}),
      agents: AGENT_MODEL_KEYS.map((key) => this.toAgentModelView(key, stored, effectiveModel)),
      vision,
    };
  }

  /** Vision 模型解析视图（无 key；不可用时给可行动的原因说明） */
  private toVisionModelView(
    savedVisionModel: string | undefined,
    defaultModel: string | undefined,
  ): VisionModelStatusView {
    const selection = resolveVisionModel(this.modelRuntime, {
      visionModel: savedVisionModel,
      defaultModel,
    });
    if (selection.available) {
      return {
        ...(savedVisionModel !== undefined ? { savedModel: savedVisionModel } : {}),
        model: selection.modelSpec,
        source: selection.source,
        authConfigured: true,
        detail:
          selection.source === "vision_setting"
            ? `图片分析使用显式配置的 Vision 模型 ${selection.modelSpec}`
            : `图片分析复用默认模型 ${selection.modelSpec}（目录已声明 image input）`,
      };
    }
    return {
      ...(savedVisionModel !== undefined ? { savedModel: savedVisionModel } : {}),
      source: "unavailable",
      reason: selection.reason,
      detail: `图片分析不可用：${selection.detail}。可在设置中显式选择支持图片输入的 Vision 模型（如目录中 input 含 image 的模型）`,
    };
  }

  /** per-Agent 配置视图（override > 默认；不含任何 key） */
  private toAgentModelView(
    key: AgentModelKey,
    stored: Awaited<ReturnType<ModelSettingsStore["load"]>>,
    defaultEffective: string | undefined,
  ): AgentModelView {
    const override = stored.agents?.[key];
    if (override !== undefined) {
      const parsed = parseModelSpec(override);
      return {
        key,
        override,
        ...(parsed !== undefined ? { overrideProvider: parsed.provider } : {}),
        ...(parsed !== undefined ? { overrideModelId: parsed.modelId } : {}),
        effective: override,
        source: "agent_override",
        ...(parsed !== undefined
          ? { authConfigured: this.getAuthStatus(parsed.provider).configured }
          : {}),
      };
    }
    return {
      key,
      ...(defaultEffective !== undefined ? { effective: defaultEffective } : {}),
      source: "default",
    };
  }

  // ---- 模型目录（GET /api/settings/model/options[?provider=]） ----

  /** provider 列表（含凭据/登录能力标记）；或单个 provider 的模型目录 */
  async getOptions(providerId?: string): Promise<
    | { providers: ModelProviderOption[] }
    | { provider: ModelProviderOption; models: ModelOption[] }
  > {
    const customIds = new Set((await this.customProviders.load()).map((config) => config.id));
    if (providerId === undefined || providerId === "") {
      const providers = this.modelRuntime
        .getProviders()
        .map((provider) => this.toProviderOption(provider.id, customIds))
        .sort((a, b) => a.id.localeCompare(b.id));
      return { providers };
    }
    const provider = this.modelRuntime.getProvider(providerId);
    if (provider === undefined) {
      throw new BusinessError("INVALID_REQUEST", `未知的 provider：${providerId}`);
    }
    const models = this.modelRuntime
      .getModels(providerId)
      .map((model) => this.toModelOption(model));
    return { provider: this.toProviderOption(providerId, customIds), models };
  }

  // ---- 自定义提供商（/api/settings/model/custom-providers） ----

  async listCustomProviders(): Promise<CustomProviderView[]> {
    return (await this.customProviders.load()).map((config) => this.toCustomProviderView(config));
  }

  /**
   * 新建或整体替换一个自定义提供商：校验 → 注入 ModelRuntime → 落盘 →
   * （可选）保存 Key。id 与内置 / models.json 提供商冲突时拒绝，避免遮蔽官方目录。
   *
   * M13.4：id 允许缺省 / 空串——由 generateProviderId 从名称（或 baseUrl
   * 主机名）自动生成，冲突自动加序号，绝不覆盖已有条目；编辑走 PUT 时
   * id 必填（路由已保证 path === body.id），保持不变。
   */
  async saveCustomProvider(
    raw: unknown,
    apiKey?: string,
  ): Promise<{ provider: CustomProviderView; settings: ModelSettingsStatus }> {
    this.assertIdle();
    let input = validateCustomProviderInput(raw);
    const stored = await this.customProviders.load();
    if (input.id === "") {
      input = {
        ...input,
        id: generateProviderId({
          name: input.name,
          baseUrl: input.baseUrl,
          taken: (id) =>
            stored.some((config) => config.id === id) || this.modelRuntime.getProvider(id) !== undefined,
        }),
      };
    }
    const existing = stored.find((config) => config.id === input.id);
    if (existing === undefined && this.modelRuntime.getProvider(input.id) !== undefined) {
      throw new BusinessError("INVALID_REQUEST", `id "${input.id}" 与已有提供商冲突，请换一个 id`);
    }
    if (apiKey !== undefined && apiKey.trim() === "") {
      throw new BusinessError("INVALID_REQUEST", "apiKey 不能为空字符串：不修改 Key 请省略该字段");
    }

    // 整体替换而不是合并：Pi 的重复注册会保留未提供的旧字段
    if (existing !== undefined) {
      this.modelRuntime.unregisterProvider(input.id);
    }
    try {
      this.modelRuntime.registerProvider(input.id, toProviderConfigInput(input));
    } catch (error) {
      if (existing !== undefined) {
        this.modelRuntime.registerProvider(existing.id, toProviderConfigInput(existing));
      }
      throw new BusinessError("INVALID_REQUEST", `提供商配置被 Runtime 拒绝：${errorText(error)}`);
    }

    const config: CustomProviderConfig = { ...input, updatedAt: new Date().toISOString() };
    const next = existing !== undefined
      ? stored.map((entry) => (entry.id === config.id ? config : entry))
      : [...stored, config];
    await this.customProviders.save(next);
    this.log(`[model-settings] 已${existing !== undefined ? "更新" : "添加"}自定义提供商 ${config.id}（${config.api}，${config.models.length} 个模型）`);

    if (apiKey !== undefined) {
      await this.storeApiKey(config.id, apiKey);
    }

    // 当前生效模型属于这个提供商时，让 Runtime 重新解析模型定义（baseUrl / 协议可能变了）
    const effective = this.env.piModel ?? (await this.store.load()).model;
    if (effective !== undefined && parseModelSpec(effective)?.provider === config.id) {
      await this.reconfigureSafely(effective, [apiKey]);
    }
    return { provider: this.toCustomProviderView(config), settings: await this.getStatus() };
  }

  /**
   * 删除自定义提供商：从 Runtime 注销、清掉它的本地凭据；若模型偏好指向它，
   * 一并清除偏好（否则重启后 Runtime 会解析到不存在的提供商）。
   */
  async deleteCustomProvider(id: string): Promise<ModelSettingsStatus> {
    this.assertIdle();
    const stored = await this.customProviders.load();
    if (!stored.some((config) => config.id === id)) {
      throw new NotFoundError("自定义提供商", id);
    }
    this.modelRuntime.unregisterProvider(id);
    try {
      await this.modelRuntime.logout(id);
    } catch {
      // 没有保存过凭据时 logout 无事可做
    }
    await this.customProviders.save(stored.filter((config) => config.id !== id));

    const preferences = await this.store.load();
    // 默认偏好 / Vision 模型 / agent override 指向被删 provider 时一并清除
    // （否则重启后 Runtime 会解析到不存在的提供商 / 模型）
    const keptAgents = Object.fromEntries(
      Object.entries(preferences.agents ?? {}).filter(
        ([, spec]) => parseModelSpec(spec)?.provider !== id,
      ),
    ) as Partial<Record<AgentModelKey, string>>;
    const agentOverridesCleared =
      Object.keys(keptAgents).length !== Object.keys(preferences.agents ?? {}).length;
    const preferenceCleared =
      preferences.model !== undefined && parseModelSpec(preferences.model)?.provider === id;
    const visionCleared =
      preferences.visionModel !== undefined && parseModelSpec(preferences.visionModel)?.provider === id;
    if (preferenceCleared || agentOverridesCleared || visionCleared) {
      await this.store.write({
        ...(preferenceCleared ? {} : preferences.model !== undefined ? { model: preferences.model } : {}),
        ...(visionCleared ? {} : preferences.visionModel !== undefined ? { visionModel: preferences.visionModel } : {}),
        ...(Object.keys(keptAgents).length > 0 ? { agents: keptAgents } : {}),
        // Z.AI 通道绑定与被删 provider 无关（custom id 不可能是 zai 家族），保留
        ...(preferences.apiChannel !== undefined ? { apiChannel: preferences.apiChannel } : {}),
      });
      this.log(`[model-settings] 指向自定义提供商 ${id} 的模型偏好已随删除一并清除`);
    }
    this.log(`[model-settings] 已删除自定义提供商 ${id}`);
    await this.reconfigureSafely(this.env.piModel ?? (await this.store.load()).model, []);
    return this.getStatus();
  }

  // ---- 模型目录发现（POST /api/settings/model/custom-providers/discover-models） ----

  /**
   * 通过 Backend 请求网关的模型目录（M13.4）。校验逻辑与 saveCustomProvider
   * 完全同源（复用 validateCustomProviderInput），保证「发现看到的」与
   * 「保存后的」是同一份配置语义。
   *
   * 凭据优先级：请求体 apiKey > 已保存凭据（providerId 已注册时经
   * ModelRuntime.getAuth 解析，含 PAPERTEAM_PI_API_KEY 内存覆盖层）> 无凭据
   * （部分本地网关免认证，仍允许尝试）。不为获取目录强迫用户重输 Key。
   * key 本体不进日志、不进返回值。
   */
  async discoverCustomProviderModels(input: {
    baseUrl: string;
    api?: CustomProviderApi;
    authHeader?: boolean;
    headers?: Record<string, string>;
    modelsPath?: string;
    apiKey?: string;
    /** 编辑已有提供商时传入：优先复用其已保存凭据 */
    providerId?: string;
  }): Promise<DiscoveryResult & { authSource: "request" | "stored" | "none" }> {
    if (input.providerId === "paperteam-chatgpt" || (input.providerId && this.modelRuntime.isUsingOAuth(input.providerId))) {
      throw new BusinessError("INVALID_REQUEST","订阅凭据不可用于自定义地址");
    }
    const normalized = validateCustomProviderInput({
      id: "discovery",
      name: "discovery",
      baseUrl: input.baseUrl,
      api: input.api ?? "anthropic-messages",
      authHeader: input.authHeader ?? true,
      headers: input.headers ?? {},
      modelsPath: input.modelsPath,
      models: [{ id: "probe" }],
    });

    const requestKey = input.apiKey !== undefined && input.apiKey.trim() !== "" ? input.apiKey.trim() : undefined;
    let authSource: "request" | "stored" | "none" = requestKey !== undefined ? "request" : "none";
    let apiKey = requestKey;
    if (apiKey === undefined && input.providerId !== undefined && input.providerId !== "") {
      const stored = await this.resolveStoredApiKey(input.providerId);
      if (stored !== undefined) {
        apiKey = stored;
        authSource = "stored";
      }
    }

    const result = await discoverModels({
      baseUrl: normalized.baseUrl,
      api: normalized.api,
      authHeader: normalized.authHeader,
      headers: normalized.headers,
      ...(normalized.modelsPath !== undefined ? { modelsPath: normalized.modelsPath } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
    if (result.ok) {
      this.log(
        `[model-settings] 模型目录发现成功：${safeHost(normalized.baseUrl)}${result.sourcePath}` +
          `（${result.models.length} 个模型${result.truncated ? "，已截断" : ""}，authSource=${authSource}）`,
      );
    } else {
      this.log(
        `[model-settings] 模型目录发现失败：${safeHost(normalized.baseUrl)} code=${result.code}` +
          ` paths=${result.attemptedPaths.join(",")}（detail 不含 key）`,
      );
    }
    return { ...result, authSource };
  }

  /** 从 Pi credential 体系解析已保存的 key（auth.json / env 注入的内存覆盖层）；失败/缺失 → undefined */
  private async resolveStoredApiKey(providerId: string): Promise<string | undefined> {
    try {
      const auth = await this.modelRuntime.getAuth(providerId);
      const key = auth?.auth.apiKey;
      if (key !== undefined && key !== "") {
        return key;
      }
      // authHeader=true 时 Pi 会把 Bearer 头合成进 auth.headers；取回裸 key
      const header =
        auth?.auth.headers?.["Authorization"] ?? auth?.auth.headers?.["authorization"];
      const bearer = /^Bearer (.+)$/.exec(header ?? "");
      return bearer?.[1];
    } catch {
      return undefined;
    }
  }

  // ---- 保存前 Test Connection（POST /api/settings/model/custom-providers/test） ----

  /**
   * 对尚未保存的自定义提供商配置做最小真实调用（M13.4）。技术实现：
   * 以（生成或既有的）id 临时注册进 ModelRuntime → completeSimple 真实探测
   * → finally 恢复原状。注册只存在于内存扩展层（不动 credential、不动
   * custom-providers.json），失败不会留下半配置；restore 失败时以存储为
   * 准重放既有条目并记录日志。
   *
   * 与 testConnection 的区别：这里 provider 可能尚未保存，因此凭据只来自
   * 请求体 apiKey 或既有 providerId 的已保存凭据。
   */
  async testCustomProvider(input: {
    provider: unknown;
    modelId: string;
    apiKey?: string;
  }): Promise<ModelTestResult> {
    const parsed = validateCustomProviderInput(input.provider);
    const modelId = input.modelId.trim();
    const model = parsed.models.find((entry) => entry.id === modelId);
    if (model === undefined) {
      return {
        ok: false,
        provider: parsed.id === "" ? "(未保存)" : parsed.id,
        model: modelId,
        code: "MODEL_NOT_FOUND",
        detail: `Model ID "${modelId}" 不在本次提交的模型列表中`,
      };
    }

    const stored = await this.customProviders.load();
    const testId =
      parsed.id !== ""
        ? parsed.id
        : generateProviderId({
            name: parsed.name,
            baseUrl: parsed.baseUrl,
            taken: (id) =>
              stored.some((config) => config.id === id) || this.modelRuntime.getProvider(id) !== undefined,
          });
    const existing = stored.find((config) => config.id === testId);
    if (existing === undefined && this.modelRuntime.getProvider(testId) !== undefined) {
      throw new BusinessError("INVALID_REQUEST", `id "${testId}" 与已有提供商冲突，请换一个 id`);
    }

    const apiKey = input.apiKey !== undefined && input.apiKey.trim() !== "" ? input.apiKey.trim() : undefined;
    if (apiKey === undefined && existing !== undefined && !this.getAuthStatus(testId).configured) {
      return {
        ok: false,
        provider: testId,
        model: modelId,
        code: "AUTH_FAILED",
        detail: "该提供商没有已保存的凭据：请填写 API Key 后再测试",
      };
    }

    // 临时注册 → 探测 → finally 恢复（内存扩展层；不动磁盘与凭据）
    if (existing !== undefined) {
      this.modelRuntime.unregisterProvider(testId);
    }
    let registered = false;
    try {
      this.modelRuntime.registerProvider(testId, toProviderConfigInput({ ...parsed, id: testId }));
      registered = true;
      const runtimeModel = this.modelRuntime.getModel(testId, modelId);
      if (runtimeModel === undefined) {
        return {
          ok: false,
          provider: testId,
          model: modelId,
          code: "MODEL_NOT_FOUND",
          detail: `模型 ${testId}/${modelId} 注册后仍不可见（Runtime 拒绝了该定义）`,
        };
      }
      return await this.probeModel(runtimeModel, `${testId}/${modelId}`, apiKey, `channel=custom`, { customProvider: true });
    } finally {
      if (registered) {
        this.modelRuntime.unregisterProvider(testId);
      }
      if (existing !== undefined) {
        try {
          this.modelRuntime.registerProvider(existing.id, toProviderConfigInput(existing));
        } catch (error) {
          this.log(
            `[model-settings] 测试后恢复提供商 ${existing.id} 注册失败（以 custom-providers.json 为准，重启重放）：${errorText(error)}`,
          );
        }
      }
    }
  }

  // ---- 保存（PUT /api/settings/model） ----

  /**
   * 保存模型偏好（必填）与 API Key（可选；省略 = 保持原 Key），
   * 以及 per-Agent override（可选；字段缺省 = 保持现有 override，字段存在时
   * 整体替换——键缺省 / null = 该 Agent 继承默认）。
   * Z.AI API 通道（可选）：字段缺省 = 保持现有绑定；coding_plan = 清除
   * baseUrl override（回到 Pi 默认 Coding endpoint）；general_api = 经
   * Pi provider baseUrl override 指向按量 endpoint。通道变更与模型变更
   * 一样视为 Runtime 配置变化（在途 run > 0 时 409 拒绝）。
   * 语义：先持久化，再重载 Runtime（在途 run > 0 时 409 拒绝，
   * 全部落盘但 Runtime 保持旧配置——下次空闲保存即可对齐；此处直接
   * 抛出，不产生半应用状态）。
   */
  async saveModel(input: {
    model: string;
    apiKey?: string;
    agents?: Record<string, string | null>;
    /**
     * Vision 模型（M10.2）：undefined = 保持现有；null / 空串 = 清除
     * （回落到「默认模型 image-capable 时复用」的解析规则）。
     */
    visionModel?: string | null;
    /** Z.AI API 通道：undefined = 保持现有；coding_plan / general_api 见上 */
    apiChannel?: ApiChannel;
  }): Promise<ModelSettingsStatus> {
    // 前置空闲检查：避免「已落盘但 Runtime 被拒」的半应用状态
    // （reconfigure 内部仍有一致性守卫，双保险）
    this.assertIdle();
    const spec = input.model.trim();
    const parsed = parseModelSpec(spec);
    if (parsed === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `模型规格非法："${spec}"（应为 provider/model-id，如 zai-coding-cn/glm-5.3）`,
      );
    }
    const { provider, modelId } = parsed;
    if (this.modelRuntime.getModel(provider, modelId) === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `模型 ${provider}/${modelId} 不在注册表（可在 GET /api/settings/model/options?provider=${provider} 查看可用模型）`,
      );
    }

    // Z.AI API 通道：字段缺省 = 保持现有绑定（旧客户端兼容）；
    // 显式提供时模型 provider 必须支持双通道（防止前端状态错位静默落盘）。
    // 先于任何写路径（含 apiKey 落盘）校验，避免「Key 已写、通道被拒」的半应用
    if (input.apiChannel !== undefined && !isApiChannelValue(input.apiChannel)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `apiChannel 必须是 "coding_plan" 或 "general_api"`,
      );
    }
    if (input.apiChannel !== undefined && !supportsApiChannels(provider)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `provider ${provider} 不支持 API 通道选择（仅 Z.AI 家族 provider：zai / zai-coding-cn）`,
      );
    }

    const apiKey = input.apiKey;
    if (provider === "paperteam-chatgpt" && apiKey !== undefined)
      throw new BusinessError("INVALID_REQUEST","订阅仅允许使用本人 OAuth 授权");
    if (apiKey !== undefined) {
      if (apiKey.trim() === "") {
        throw new BusinessError(
          "INVALID_REQUEST",
          "apiKey 不能为空字符串：不修改 Key 请省略该字段；清除 Key 请使用 DELETE /api/settings/model/key",
        );
      }
      await this.storeApiKey(provider, apiKey);
    }

    // M5.7 per-Agent override：逐条校验（规格合法 + 模型在注册表），
    // 全部通过才落盘——不产生半应用配置。不保存任何 API Key（credential
    // 按 provider 复用，见文件头）。字段缺省 = 保持现有 override 不变
    // （旧客户端只改默认模型时不误清空 per-Agent 配置）；字段存在时为
    // 整体替换（键缺省 / null = 该 Agent 继承默认）。
    const storedNow = await this.store.load();
    const agents =
      input.agents !== undefined ? this.validateAgentOverrides(input.agents) : storedNow.agents;

    // M10.2 Vision 模型：显式设置时必须已在注册表且目录声明 image input
    // （unknown 保守拒绝——「允许用户显式选择」的前提是能力已确认）。
    // 清除（null / 空串）与保持（undefined）语义同 agents。
    const visionModel = this.validateVisionModel(input.visionModel, storedNow.visionModel);

    // 通道绑定（provider 级）：general_api 落盘；coding_plan / 切换到其他
    // provider 的模型时清除，不残留 baseUrl override
    const apiChannel = resolveNextApiChannelBinding(input.apiChannel, provider, storedNow.apiChannel);

    await this.store.write({
      model: spec,
      ...(agents !== undefined ? { agents } : {}),
      // null（清除）/ undefined（保持且当前为空）都表现为字段缺省
      ...(visionModel != null ? { visionModel } : {}),
      ...(apiChannel !== undefined ? { apiChannel } : {}),
    });
    this.log(
      `[model-settings] 已保存模型偏好：${spec}` +
        (apiChannel !== undefined ? `（通道：general_api）` : "") +
        (visionModel !== undefined ? `（vision：${visionModel ?? "（未设置）"}）` : "") +
        (agents !== undefined && Object.keys(agents).length > 0
          ? `（per-Agent override：${Object.keys(agents).join(", ")}）`
          : ""),
    );

    // 通道注册（幂等；先于 reconfigure——applyModelConfig 重新 getModel
    // 时即取到 override 后的 baseUrl，真实 Agent 与 Test Connection 同源）
    syncApiChannelRegistrations(this.modelRuntime, { apiChannel }, this.log);

    // 生效值仍按优先级解析（env 覆盖时 Runtime 保持 env 配置）；
    // 同样收敛 SDK 错误对象（可能内嵌 credential）
    const effective = this.env.piModel ?? spec;
    await this.reconfigureSafely(effective, [apiKey].filter(Boolean));
    return this.getStatus();
  }

  /**
   * 校验并归一 per-Agent override 输入（整体替换语义）。
   * 返回 undefined = 清空全部 override；键集合只保留有值的键。
   */
  private validateAgentOverrides(
    raw: Record<string, string | null> | undefined,
  ): Partial<Record<AgentModelKey, string>> | undefined {
    if (raw === undefined) {
      return undefined;
    }
    const agents: Partial<Record<AgentModelKey, string>> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!(AGENT_MODEL_KEYS as readonly string[]).includes(key)) {
        throw new BusinessError("INVALID_REQUEST", `未知的 Agent 键："${key}"（可选：${AGENT_MODEL_KEYS.join(", ")}）`);
      }
      if (value === null || value.trim() === "") {
        continue; // 继承默认
      }
      const spec = value.trim();
      const parsed = parseModelSpec(spec);
      if (parsed === undefined) {
        throw new BusinessError(
          "INVALID_REQUEST",
          `Agent ${key} 的模型规格非法："${spec}"（应为 provider/model-id）`,
        );
      }
      if (this.modelRuntime.getModel(parsed.provider, parsed.modelId) === undefined) {
        throw new BusinessError(
          "INVALID_REQUEST",
          `Agent ${key} 的模型 ${parsed.provider}/${parsed.modelId} 不在注册表（可在 GET /api/settings/model/options?provider=${parsed.provider} 查看可用模型）`,
        );
      }
      agents[key as AgentModelKey] = spec;
    }
    return agents;
  }

  /**
   * 校验 Vision 模型输入（M10.2）。返回 undefined = 保持现有；null = 清除；
   * 字符串 = 校验通过的规格。显式设置必须：规格合法 + 在注册表 + 目录
   * 声明 image input（§7：unknown ≠ vision supported，保守拒绝）。
   */
  private validateVisionModel(
    raw: string | null | undefined,
    current: string | undefined,
  ): string | null | undefined {
    if (raw === undefined) {
      return current;
    }
    if (raw === null || raw.trim() === "") {
      return null;
    }
    const spec = raw.trim();
    const parsed = parseModelSpec(spec);
    if (parsed === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `Vision 模型规格非法："${spec}"（应为 provider/model-id）`,
      );
    }
    const entry = this.modelRuntime.getModel(parsed.provider, parsed.modelId);
    if (entry === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `Vision 模型 ${parsed.provider}/${parsed.modelId} 不在注册表（可在 GET /api/settings/model/options?provider=${parsed.provider} 查看可用模型）`,
      );
    }
    if (!isImageCapable(entry)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `Vision 模型 ${spec} 未声明 image input 能力（目录 input=${JSON.stringify(entry.input ?? null)}）；请选择支持图片输入的模型`,
      );
    }
    return spec;
  }

  // ---- 清除 Key（DELETE /api/settings/model/key） ----

  /**
   * 清除本地保存的 API Key（agentDir auth.json 条目 + 内存覆盖层）。
   * 若 env 仍提供凭据（PAPERTEAM_PI_API_KEY / 标准环境变量），模型保持
   * configured（reconfigure 会按优先级重新注入 startup env key）。
   */
  async clearApiKey(): Promise<ModelSettingsStatus> {
    this.assertIdle();
    const stored = await this.store.load();
    const effectiveModel = this.env.piModel ?? stored.model;
    const parsed = effectiveModel !== undefined ? parseModelSpec(effectiveModel) : undefined;
    if (parsed === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        "当前没有已配置的模型（无 provider 可清除 Key）；请先保存模型配置",
      );
    }
    const provider = parsed.provider;
    if(provider === "paperteam-chatgpt") throw new BusinessError("INVALID_REQUEST","请通过 ChatGPT 退出登录");
    try {
      await this.modelRuntime.logout(provider);
    } catch (error) {
      if (error instanceof BusinessError) {
        throw error;
      }
      // SDK 凭据错误对象可能内嵌 key：只保留消息文本，且不带 key 本体
      throw new BusinessError("INTERNAL_ERROR", `清除 ${provider} 凭据失败：${redact(errorText(error), this.knownSecrets())}`);
    }
    this.log(`[model-settings] 已清除 ${provider} 的本地保存 API Key`);
    // 重载：startup env key（如有）重新注入；auth.json 变化同步到快照
    await this.reconfigureSafely(effectiveModel, []);
    return this.getStatus();
  }

  // ---- Test Connection（POST /api/settings/model/test） ----

  /**
   * 最小真实 Provider 调用：验证 模型存在 / 凭据有效 / Provider 可达 / LLM 响应。
   * 携带用户当前填写但尚未保存的 Key 时经 options.apiKey 覆盖式注入
   * （不落盘）；不创建 AgentSession、不写 Workspace、不污染会话历史。
   * apiChannel（可选）与保存/真实 Runtime 共享同一 resolver：general_api 时
   * 对本次调用应用按量 endpoint（未保存也按所选通道测试，不会出现「测试
   * 走 A 通道、保存后真实调用走 B 通道」的错位）。日志不打印请求体（可能含 Key）。
   */
  async testConnection(input: {
    model: string;
    apiKey?: string;
    /** Z.AI API 通道（默认 coding_plan；与 saveModel 语义一致） */
    apiChannel?: ApiChannel;
  }): Promise<ModelTestResult> {
    const spec = input.model.trim();
    const parsed = parseModelSpec(spec);
    if (parsed === undefined) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `模型规格非法："${spec}"（应为 provider/model-id）`,
      );
    }
    const { provider, modelId } = parsed;
    if (input.apiChannel !== undefined && !isApiChannelValue(input.apiChannel)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `apiChannel 必须是 "coding_plan" 或 "general_api"`,
      );
    }
    if (input.apiChannel !== undefined && !supportsApiChannels(provider)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `provider ${provider} 不支持 API 通道选择（仅 Z.AI 家族 provider：zai / zai-coding-cn）`,
      );
    }
    // 通道缺省时回落到存储的绑定（与真实 Runtime 一致）；无绑定 / 旧客户端 = coding_plan
    const channel: ApiChannel =
      input.apiChannel ??
      effectiveApiChannel(provider, await this.store.load()) ??
      "coding_plan";
    if (provider === "paperteam-chatgpt" && input.apiKey !== undefined)
      throw new BusinessError("INVALID_REQUEST","订阅仅允许使用本人 OAuth 授权");
    let model = this.modelRuntime.getModel(provider, modelId);
    if (model === undefined) {
      return {
        ok: false,
        provider,
        model: spec,
        code: "MODEL_NOT_FOUND",
        detail: `模型 ${provider}/${modelId} 不在注册表`,
      };
    }
    // 与真实 Runtime 同一 resolver；仅 general_api 需要替换 baseUrl
    const baseUrlOverride = resolveApiChannelBaseUrl(provider, channel);
    if (baseUrlOverride !== undefined && model.baseUrl !== baseUrlOverride) {
      model = { ...model, baseUrl: baseUrlOverride };
    }

    const apiKey =
      input.apiKey !== undefined && input.apiKey.trim() !== "" ? input.apiKey : undefined;
    if (apiKey === undefined && !this.getAuthStatus(provider).configured) {
      return {
        ok: false,
        provider,
        model: spec,
        code: "AUTH_FAILED",
        detail: `provider ${provider} 无可用凭据（请填写 API Key，或先保存/设置环境变量）`,
      };
    }

    const customProvider = (await this.customProviders.load()).some((config) => config.id === provider);
    return this.probeModel(model, spec, apiKey, `channel=${channel}`, { customProvider });
  }

  /**
   * 最小真实调用的公共实现（testConnection 与 testCustomProvider 共享）：
   * completeSimple 一次 "Reply with exactly: OK"，失败分类 + 脱敏 + 截断。
   * 日志不打印请求体（可能含 Key）。
   */
  private async probeModel(
    model: Model<Api>,
    spec: string,
    apiKey: string | undefined,
    logContext: string,
    options: { customProvider?: boolean } = {},
  ): Promise<ModelTestResult> {
    const provider = model.provider;
    const modelId = model.id;
    const reasoning = testConnectionReasoning(model, options.customProvider === true);

    const startedAt = Date.now();
    let message: { stopReason?: string; errorMessage?: string; content?: readonly {type:string;text?:string}[] };
    let aborted = false;
    const signal = AbortSignal.timeout(TEST_CONNECTION_TIMEOUT_MS);
    try {
      message = await this.modelRuntime.completeSimple(
        model,
        {
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "Connection test. Reply with exactly: OK" }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens: TEST_CONNECTION_MAX_TOKENS,
          // GLM-5.3 等不支持 thinking=off 的模型必须显式给最低档位，
          // 否则 Pi 的 zai thinkingFormat 会编码成 thinking.disabled → 400
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          signal,
        },
      );
    } catch (error) {
      aborted = signal.aborted;
      message = {
        stopReason: "error" as const,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    const latencyMs = Date.now() - startedAt;

    const stopReason = message.stopReason;
    if (stopReason === "error" || stopReason === "aborted") {
      const rawDetail = message.errorMessage ?? `stopReason=${stopReason}`;
      const code = aborted || signal.aborted ? "TIMEOUT" : classifyFailure(rawDetail, model);
      const hint = code === "THINKING_INCOMPATIBLE"
        ? "；探针对推理模型会携带 thinking 字段（未请求档位时为 disabled），该错误通常意味着当前网关没有支持 thinking 的渠道——可在自定义提供商中把该模型的 thinking 参数设为「不发送」后重试"
        : "";
      const detail = provider === "paperteam-chatgpt"
        ? (code === "RATE_LIMITED" ? "检查 ChatGPT 用量 https://chatgpt.com/settings/usage" : "ChatGPT 请求失败，请检查授权与模型选择")
        : redact(truncate(rawDetail, DETAIL_MAX_CHARS), [apiKey, ...this.knownSecrets()]) + hint;
      this.log(
        `[model-settings] Test Connection 失败：${provider}/${modelId} ${logContext}` +
          ` code=${code} detail=${detail}（不打印请求体与 key）`,
      );
      return { ok: false, provider, model: spec, code, detail };
    }

    if (provider === "paperteam-chatgpt" && (stopReason !== "stop" ||
        message.content?.filter(c=>c.type==="text").map(c=>c.text).join("").trim() !== "OK")) {
      return {ok:false,provider,model:spec,code:"UNKNOWN",detail:"未收到预期的完整 OK 响应"};
    }
    this.log(
      `[model-settings] Test Connection 成功：${provider}/${modelId} ${logContext}（${latencyMs}ms）`,
    );
    return { ok: true, provider, model: spec, latencyMs };
  }

  // ---- 内部 ----

  /**
   * Pi 官方写路径：credentials.modify → agentDir/auth.json + provider 快照同步。
   * interaction 只应答唯一的 secret prompt；key 本体不进日志。
   * 同步失败时 SDK 抛 CredentialSynchronizationError（.credential 携带 key
   * 对象）——此处收敛为脱敏 BusinessError，杜绝 key 随错误对象进任何日志。
   */
  private async storeApiKey(provider: string, apiKey: string): Promise<void> {
    if (!this.supportsApiKeyLogin(provider)) {
      throw new BusinessError(
        "INVALID_REQUEST",
        `provider ${provider} 不支持经 Settings UI 保存 API Key（仅环境变量凭据）`,
      );
    }
    try {
      await this.modelRuntime.login(provider, "api_key", {
        prompt: async (prompt) => {
          if (prompt.type !== "secret") {
            throw new BusinessError(
              "INVALID_REQUEST",
              `provider ${provider} 的登录流程需要额外输入（${prompt.type}），不支持经 Settings UI 保存`,
            );
          }
          return apiKey;
        },
        notify: () => {},
      });
    } catch (error) {
      if (error instanceof BusinessError) {
        throw error;
      }
      throw new BusinessError(
        "INTERNAL_ERROR",
        `保存 ${provider} 的凭据失败：${redact(errorText(error), [apiKey, ...this.knownSecrets()])}`,
      );
    }
    this.log(`[model-settings] 已保存 ${provider} 的 API Key（写入 agentDir auth.json）`);
  }

  private toCustomProviderView(config: CustomProviderConfig): CustomProviderView {
    return { ...config, authConfigured: this.getAuthStatus(config.id).configured };
  }

  /**
   * Runtime 重载的防泄漏包装：SDK 凭据同步错误（如
   * CredentialSynchronizationError）的错误对象可能内嵌 credential（含 key），
   * 绝不让原始对象逃逸到 HTTP 层的对象级日志；消息文本也先脱敏。
   */
  private async reconfigureSafely(
    modelSpec: string | undefined,
    secrets: (string | undefined)[],
  ): Promise<void> {
    try {
      await this.runtime.reconfigure(modelSpec);
    } catch (error) {
      if (error instanceof BusinessError) {
        throw error;
      }
      throw new BusinessError(
        "INTERNAL_ERROR",
        `Runtime 模型配置重载失败：${redact(errorText(error), secrets)}`,
      );
    }
  }

  /** 进程内已知的 secret（env 注入的 key）：错误文本脱敏时一并抹除 */
  private knownSecrets(): (string | undefined)[] {
    return [this.env.piApiKey];
  }

  /** 存在在途 Agent Run 时拒绝配置变更（409；不中断活跃任务） */
  private assertIdle(): void {
    const { activeRuns } = this.runtime.runtimeStats();
    if (activeRuns > 0) {
      throw new ModelConfigBusyError(activeRuns);
    }
  }

  private getAuthStatus(providerId: string): {
    configured: boolean;
    source: ModelSettingsStatus["apiKeySource"];
  } {
    const status = this.modelRuntime.getProviderAuthStatus(providerId);
    if (!status.configured) {
      return { configured: false, source: "none" };
    }
    // "runtime"（PAPERTEAM_PI_API_KEY 注入的内存覆盖层）与 "environment"
    // （标准环境变量）对用户都是「环境变量提供」
    if (status.source === "stored") {
      return { configured: true, source: "stored" };
    }
    return { configured: true, source: "environment" };
  }

  private supportsApiKeyLogin(providerId: string): boolean {
    const provider = this.modelRuntime.getProvider(providerId);
    const login = (
      provider as { auth?: { apiKey?: { login?: unknown } } } | undefined
    )?.auth?.apiKey?.login;
    return typeof login === "function";
  }

  private toProviderOption(providerId: string, customIds: ReadonlySet<string>): ModelProviderOption {
    const provider = this.modelRuntime.getProvider(providerId);
    return {
      id: providerId,
      name: provider?.name ?? providerId,
      authConfigured: this.getAuthStatus(providerId).configured,
      apiKeyLoginSupported: this.supportsApiKeyLogin(providerId),
      ...(supportsApiChannels(providerId) ? { apiChannelSupported: true } : {}),
      modelCount: this.modelRuntime.getModels(providerId).length,
      source: customIds.has(providerId) ? "custom" : "builtin",
    };
  }

  private toModelOption(model: {
    id: string;
    name: string;
    contextWindow?: number;
    reasoning?: boolean;
    input?: string[];
  }): ModelOption {
    return {
      modelId: model.id,
      displayName: model.name,
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(Array.isArray(model.input) ? { input: [...model.input] } : {}),
    };
  }
}

function describeSource(source: ModelSettingsStatus["configurationSource"]): string {
  switch (source) {
    case "environment":
      return "当前模型配置由环境变量提供（PAPERTEAM_PI_MODEL / PAPERTEAM_PI_API_KEY 优先）。仍可保存本地配置：将在环境变量不存在时生效。";
    case "stored":
      return "模型配置来自 Settings UI 保存的本地配置（模型偏好 model.json + API Key agentDir/auth.json）。";
    case "not_configured":
      return "模型未配置：在 Settings 页面保存，或设置 PAPERTEAM_PI_MODEL / PAPERTEAM_PI_API_KEY 环境变量。";
  }
}

/** Provider 错误文本 → 稳定失败分类（只看 HTTP 状态与关键词，不透传原始栈） */
function classifyFailure(rawDetail: string, model?: Model<Api>): ModelTestResultCode {
  const text = rawDetail.toLowerCase();
  if (/\b401\b|\b403\b|unauthorized|forbidden|invalid[_ ]api[_ ]key|invalid_api_key|authentication/.test(text)) {
    return "AUTH_FAILED";
  }
  if (/\b429\b|rate[_ ]limit|too many requests|quota/.test(text)) {
    return "RATE_LIMITED";
  }
  if (/\b404\b|model_not_found|does not exist|not found/.test(text)) {
    return "MODEL_NOT_FOUND";
  }
  // thinking 不兼容（M13.5）：探针对 reasoning 模型必然携带 thinking 字段
  // （未请求档位时为 {type:"disabled"}）。网关按「字段存在」路由渠道时，
  // 无 thinking 渠道即报 500 渠道不存在 / 400 thinking 不支持——受控 A/B
  // 已实证同一配置仅翻转 thinking 字段存在性即稳定翻转结果。
  if (model?.reasoning === true && isThinkingIncompatError(text)) {
    return "THINKING_INCOMPATIBLE";
  }
  // 400 家族（含 thinking 参数不被模型支持等请求级拒绝）：与认证/限流/5xx 区分开
  if (/\b400\b|bad[_ ]request|invalid[_ ]request|invalid_request_error/.test(text)) {
    return "BAD_REQUEST";
  }
  if (/abort|timeout|timed out|etimedout/.test(text)) {
    return "TIMEOUT";
  }
  // 5xx 与网络层失败（OpenAI SDK 的 "Connection error." 等）都归「服务不可达」
  if (
    /\b5\d\d\b|internal server error|bad gateway|service unavailable|econnrefused|enotfound|econnreset|socket hang up|fetch failed|network|connection error|connection refused|connection closed/.test(
      text,
    )
  ) {
    return "PROVIDER_UNAVAILABLE";
  }
  return "UNKNOWN";
}

/** thinking 字段触发的网关路由失败特征（脱敏文本匹配；只做分类提示，不断言网关内部行为） */
function isThinkingIncompatError(text: string): boolean {
  const thinkingRejected = /thinking|reasoning[_ ](?:param|field|token)/.test(text) &&
    /\b400\b|bad[_ ]request|not[_ ]support|不支持|invalid[_ ]request/.test(text);
  const channelMissing = /渠道/.test(text) && /不存在|不可用|无可用/.test(text);
  const channelMissingEn = /(?:no\s+)?available\s+channel/.test(text);
  return thinkingRejected || channelMissing || channelMissingEn;
}

/**
 * Test Connection 的 reasoning 档位（模型 metadata 驱动，不维护第二份模型
 * 能力表，也不按模型 id 硬编码）：
 * - 模型不支持 reasoning / thinkingRequest=omit（注册时 reasoning=false）
 *   → undefined（探针不请求任何 thinking 档位）
 * - 支持 off → undefined。注意（M13.5 实证修正）：undefined 在 Pi 选项层
 *   就是「本次不请求 thinking」的唯一合法编码（SimpleStreamOptions.reasoning
 *   不接受 "off"，传 "off" 会因真值性反而走 enabled 编码）；但 anthropic
 *   协议下 Pi 对 reasoning:true 的模型仍会发送 thinking:{type:"disabled"}——
 *   字段本身仍在请求体里。网关按字段存在性路由渠道时（new-api 类），
 *   这依然会 500；此类网关兼容性必须经 thinkingRequest="omit"（注册层
 *   reasoning=false）解决，不能靠选项层表达。
 * - 不支持 off（如 GLM-5.3：thinkingLevelMap.off=null）→ 最低可用档位
 *   （GLM-5.3 → low）。这类模型若不显式给档位，Pi 的 zai thinkingFormat
 *   会发送 thinking.type=disabled，服务端 400 拒绝。
 */
function testConnectionReasoning(model: Model<Api>, customProvider = false): ThinkingLevel | undefined {
  if (model.reasoning !== true) {
    return undefined;
  }
  const levels = getSupportedThinkingLevels(model);
  if (customProvider) {
    // M17.3：自定义模型没有内置 thinkingLevelMap，「off 可用」只是 Pi 的假定，并非 metadata；
    // 按真实 Agent Run 的同一档位探测（模型级覆盖 > Pi 缺省 medium），使测试与真实任务一致。
    const agentLevel = AGENT_MODEL_THINKING_LEVELS[`${model.provider}/${model.id}`] ?? AGENT_DEFAULT_THINKING_LEVEL;
    if (levels.includes(agentLevel)) {
      return agentLevel;
    }
  }
  if (levels.includes("off")) {
    return undefined;
  }
  return levels.find((level) => level !== "off");
}

/**
 * 计算 saveModel 后的通道绑定：字段缺省 = 保持现有；general_api = 绑定
 * 本次保存的 provider；coding_plan = 清除该 provider 的绑定（切回 Coding
 * endpoint，不残留 override）。其他 provider 的既有绑定不受影响。
 */
function resolveNextApiChannelBinding(
  input: ApiChannel | undefined,
  provider: string,
  current: StoredModelSettings["apiChannel"],
): StoredModelSettings["apiChannel"] {
  if (input === undefined) {
    return current;
  }
  if (input === "general_api") {
    return { provider, channel: "general_api" };
  }
  return current?.provider === provider ? undefined : current;
}

/** 生效 provider 的通道视图（不支持双通道 → undefined；否则 coding_plan/general_api） */
function effectiveApiChannel(
  provider: string | undefined,
  stored: StoredModelSettings,
): ApiChannel | undefined {
  if (provider === undefined || !supportsApiChannels(provider)) {
    return undefined;
  }
  return stored.apiChannel?.provider === provider && stored.apiChannel.channel === "general_api"
    ? "general_api"
    : "coding_plan";
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 日志友好的主机名（baseUrl 无效时给占位符，绝不抛错） */
function safeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "(无效地址)";
  }
}

/** 把已知 secret（如用户提交的 key）从文本中抹除后再返回/落日志 */
function redact(text: string, secrets: (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.trim() !== "" && result.includes(secret)) {
      result = result.split(secret).join("***");
    }
  }
  return result;
}
