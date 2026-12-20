import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ModelSettingsPage } from "../src/pages/ModelSettingsPage.js";
import type {
  CustomProviderView,
  ModelProviderOptionView,
  ModelOptionsView,
  ModelSettingsView,
  ModelTestResultView,
} from "../src/types/api.js";
import { renderWithProviders } from "./helpers.js";

/**
 * 模型设置页测试（M4.3.7.5 / UX Polish 2026-09；vi.mock api 层，不发真实请求）。
 *
 * 断言 Key 输入永不回填、payload 不携带空 Key、env 覆盖提示、清除确认、
 * 模型搜索选择器（筛选 / 键盘 / 截断提示），以及 modelId 含「/」的回归：
 * openrouter/anthropic/claude-sonnet-4 重新加载后仍选中完整 modelId。
 */

vi.mock("../src/api/settings.js", () => ({
  getModelSettings: vi.fn(),
  getModelOptions: vi.fn(),
  saveModelSettings: vi.fn(),
  clearModelApiKey: vi.fn(),
  testModelConnection: vi.fn(),
  getCustomProviders: vi.fn(),
  createCustomProvider: vi.fn(),
  saveCustomProvider: vi.fn(),
  deleteCustomProvider: vi.fn(),
  discoverCustomProviderModels: vi.fn(),
  testCustomProviderModel: vi.fn(),
}));

const {
  getModelSettings,
  getModelOptions,
  saveModelSettings,
  clearModelApiKey,
  testModelConnection,
  getCustomProviders,
  createCustomProvider,
  discoverCustomProviderModels,
  deleteCustomProvider,
} = await import("../src/api/settings.js");

const storedSettings: ModelSettingsView = {
  provider: "zai-coding-cn",
  modelId: "glm-5.3",
  model: "zai-coding-cn/glm-5.3",
  savedModel: "zai-coding-cn/glm-5.3",
  apiKeyConfigured: true,
  apiKeySource: "stored",
  configurationSource: "stored",
  envOverride: false,
  runtimePhase: "healthy",
  runtimeVersion: "0.84.4",
  modelPhase: "configured",
  modelDetail: "模型 zai-coding-cn/glm-5.3 已配置",
  detail: "模型配置来自设置页保存的本地配置。",
  apiChannel: "coding_plan",
};

const providers: { providers: ModelProviderOptionView[] } = {
  providers: [
    { id: "zai-coding-cn", name: "Z.AI Coding CN", authConfigured: true, apiKeyLoginSupported: true, apiChannelSupported: true, modelCount: 2, source: "builtin" },
    { id: "anthropic", name: "Anthropic", authConfigured: false, apiKeyLoginSupported: true, modelCount: 1, source: "builtin" },
    { id: "openrouter", name: "OpenRouter", authConfigured: false, apiKeyLoginSupported: true, modelCount: 2, source: "builtin" },
    // 小众提供商：默认折叠进「其他」
    { id: "baseten", name: "Baseten", authConfigured: false, apiKeyLoginSupported: true, modelCount: 3, source: "builtin" },
    { id: "cerebras", name: "Cerebras", authConfigured: false, apiKeyLoginSupported: true, modelCount: 1, source: "builtin" },
  ],
};

const customGateway: CustomProviderView = {
  id: "my-gateway",
  name: "My Gateway",
  baseUrl: "https://gw.example.test",
  api: "anthropic-messages",
  authHeader: true,
  headers: {},
  models: [{ id: "claude-x", name: "Claude X", reasoning: false, contextWindow: 200000, maxTokens: 8192, input: ["text"] }],
  updatedAt: "2026-09-07T00:00:00.000Z",
  authConfigured: false,
};

const zaiModels: ModelOptionsView = {
  provider: providers.providers[0]!,
  models: [
    { modelId: "glm-5.3", displayName: "GLM-5.3", contextWindow: 200000, reasoning: true },
    { modelId: "glm-5.2", displayName: "GLM-5.2", contextWindow: 1000000 },
  ],
};

const anthropicModels: ModelOptionsView = {
  provider: providers.providers[1]!,
  models: [{ modelId: "claude-opus-x", displayName: "Claude Opus X", contextWindow: 200000 }],
};

/** openrouter 的 modelId 本身含「/」（Pi 注册表真实形态） */
const openrouterModels: ModelOptionsView = {
  provider: providers.providers[2]!,
  models: [
    { modelId: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", contextWindow: 200000 },
    { modelId: "openai/gpt-5.2", displayName: "GPT-5.2", contextWindow: 400000 },
  ],
};

function mockApi(overrides?: { settings?: Partial<ModelSettingsView>; customProviders?: CustomProviderView[] }) {
  vi.mocked(getModelSettings).mockResolvedValue({ ...storedSettings, ...overrides?.settings });
  vi.mocked(getCustomProviders).mockResolvedValue(overrides?.customProviders ?? []);
  vi.mocked(getModelOptions).mockImplementation(async (provider?: string) => {
    if (provider === "zai-coding-cn") {
      return zaiModels;
    }
    if (provider === "anthropic") {
      return anthropicModels;
    }
    if (provider === "openrouter") {
      return openrouterModels;
    }
    return providers;
  });
}

/** 打开提供商搜索选择器并点选一个提供商（按名称匹配） */
async function selectProvider(user: ReturnType<typeof userEvent.setup>, namePattern: RegExp) {
  const input = await screen.findByTestId("provider-combobox-input");
  await waitFor(() => expect(input).toBeEnabled());
  await user.click(input);
  const option = await screen.findByRole("option", { name: namePattern });
  await user.click(option);
}

/** 打开模型搜索选择器并点选一个选项（按 displayName 匹配）；等模型目录就绪 */
async function selectModel(user: ReturnType<typeof userEvent.setup>, optionPattern: RegExp) {
  const input = await screen.findByTestId("model-combobox-input");
  await waitFor(() => expect(input).toBeEnabled());
  await user.click(input);
  const option = await screen.findByRole("option", { name: optionPattern });
  await user.click(option);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ModelSettingsPage", () => {
  it("页面加载：渲染当前状态（Runtime/来源/模型/API Key 已配置）", async () => {
    mockApi();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    expect(await screen.findByText("模型设置")).toBeInTheDocument();
    expect(await screen.findByText(/Pi 0\.84\.4/)).toBeInTheDocument();
    expect(screen.getByText("本地存储")).toBeInTheDocument();
    expect(screen.getByTestId("api-key-configured")).toHaveTextContent("已配置");
    expect(screen.getByText("zai-coding-cn/glm-5.3")).toBeInTheDocument();
  });

  it("API Key 输入框永不回填：初始为空（type=password）", async () => {
    mockApi();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });
    const input = await screen.findByTestId("api-key-input");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
    // 已配置提示走文案，不回填值
    expect(screen.getByTestId("api-key-hint")).toHaveTextContent("API Key 已配置");
  });

  it("modelId 含「/」回归：openrouter 重新加载后正确选中完整 modelId", async () => {
    mockApi({
      settings: {
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4",
        model: "openrouter/anthropic/claude-sonnet-4",
        savedModel: "openrouter/anthropic/claude-sonnet-4",
      },
    });
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    // 种子值来自后端 DTO 的 provider/modelId 字段（前端不 split 猜测）
    await waitFor(() =>
      expect(screen.getByTestId("model-combobox-input")).toHaveValue("Claude Sonnet 4"),
    );
    expect(screen.getByTestId("provider-combobox-input")).toHaveValue("OpenRouter（openrouter）");

    // 不重新选模型直接保存：payload 是完整 spec（provider + 含斜杠 modelId）
    fireEvent.click(screen.getByTestId("save-model"));
    await waitFor(() => {
      expect(saveModelSettings).toHaveBeenCalledWith({
        model: "openrouter/anthropic/claude-sonnet-4",
      });
    });
  });

  it("切换 Provider 并经搜索选择器选模型：Save 不携带空 apiKey 字段", async () => {
    mockApi();
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    await screen.findByText("模型设置");
    await selectProvider(user, /Anthropic/);
    await selectModel(user, /Claude Opus X/);
    fireEvent.click(screen.getByTestId("save-model"));

    await waitFor(() => {
      expect(saveModelSettings).toHaveBeenCalledWith({ model: "anthropic/claude-opus-x" });
    });
    expect(screen.getByTestId("save-success")).toBeInTheDocument();
  });

  it("搜索选择器：输入过滤 modelId/displayName，无匹配显示空态", async () => {
    mockApi({ settings: { provider: "zai-coding-cn", modelId: "glm-5.3", model: "zai-coding-cn/glm-5.3" } });
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const input = await screen.findByTestId("model-combobox-input");
    await user.click(input);
    // 默认展开全部选项
    expect(await screen.findByRole("option", { name: /GLM-5\.3/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /GLM-5\.2/ })).toBeInTheDocument();

    // 按 displayName 片段过滤
    await user.type(input, "5.2");
    expect(await screen.findByRole("option", { name: /GLM-5\.2/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /GLM-5\.3（/ })).not.toBeInTheDocument();

    // 无匹配 → 空态提示
    await user.clear(input);
    await user.type(input, "不存在的模型");
    expect(await screen.findByText(/没有匹配/)).toBeInTheDocument();
  });

  it("搜索选择器：键盘 ↑↓ + Enter 选择", async () => {
    mockApi({ settings: { provider: "zai-coding-cn", modelId: "glm-5.3", model: "zai-coding-cn/glm-5.3" } });
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const input = await screen.findByTestId("model-combobox-input");
    await user.click(input);
    // 展开时高亮从当前选中项（GLM-5.3，第 0 项）出发；↓ 移到 GLM-5.2，Enter 选中
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() =>
      expect(screen.getByTestId("model-combobox-input")).toHaveValue("GLM-5.2"),
    );
  });

  it("输入 Key 后 Save：payload 携带新 Key；成功后清空输入框", async () => {
    mockApi();
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const input = await screen.findByTestId("api-key-input");
    fireEvent.change(input, { target: { value: "sk-test-new-key" } });
    // 等 provider 目录就绪（Z.AI 通道选择器出现），payload 才携带当前通道
    await screen.findByTestId("api-channel-field");
    fireEvent.click(screen.getByTestId("save-model"));

    await waitFor(() => {
      expect(saveModelSettings).toHaveBeenCalledWith({
        model: "zai-coding-cn/glm-5.3",
        apiKey: "sk-test-new-key",
        apiChannel: "coding_plan",
      });
    });
    await waitFor(() => {
      expect(input).toHaveValue("");
    });
  });

  it("Save 失败（MODEL_CONFIG_BUSY）：显示中文转换后的错误", async () => {
    mockApi();
    const { ApiError } = await import("../src/api/client.js");
    vi.mocked(saveModelSettings).mockRejectedValue(
      new ApiError(409, "MODEL_CONFIG_BUSY", "当前有 1 个 Agent Run 正在执行，暂不能变更模型配置"),
    );
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    fireEvent.click(await screen.findByTestId("save-model"));
    expect(await screen.findByTestId("save-error")).toHaveTextContent("等待任务结束");
  });

  it("测试连接成功：显示连接正常 + 延迟", async () => {
    mockApi();
    const result: ModelTestResultView = {
      ok: true,
      provider: "zai-coding-cn",
      model: "zai-coding-cn/glm-5.3",
      latencyMs: 812,
    };
    vi.mocked(testModelConnection).mockResolvedValue(result);
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    // 等 provider 目录就绪（通道选择器出现）再点击，payload 才携带当前通道
    await screen.findByTestId("api-channel-field");
    fireEvent.click(screen.getByTestId("test-connection"));
    expect(await screen.findByTestId("test-result")).toHaveTextContent("连接正常");
    expect(screen.getByTestId("test-result")).toHaveTextContent("812ms");
    // 未输入 Key → 不携带 apiKey；Z.AI 家族 provider 携带当前通道
    expect(testModelConnection).toHaveBeenCalledWith({
      model: "zai-coding-cn/glm-5.3",
      apiChannel: "coding_plan",
    });
  });

  it("测试连接失败：显示稳定失败分类的中文文案", async () => {
    mockApi();
    vi.mocked(testModelConnection).mockResolvedValue({
      ok: false,
      provider: "zai-coding-cn",
      model: "zai-coding-cn/glm-5.3",
      code: "AUTH_FAILED",
      detail: "invalid key",
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    fireEvent.click(await screen.findByTestId("test-connection"));
    expect(await screen.findByTestId("test-result")).toHaveTextContent("API Key 无效或认证失败");
  });

  it("清除 Key：需确认；取消不调用，确认后调用并显示结果", async () => {
    mockApi();
    vi.mocked(clearModelApiKey).mockResolvedValue({
      ...storedSettings,
      apiKeyConfigured: false,
      apiKeySource: "none",
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const clearButton = await screen.findByTestId("clear-key");
    expect(clearButton).toHaveTextContent("清除已保存的 API Key");
    fireEvent.click(clearButton);
    // 行内确认（不用系统 confirm 弹窗）
    fireEvent.click(await screen.findByTestId("clear-key-confirm"));
    await waitFor(() => {
      expect(clearModelApiKey).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByTestId("clear-success")).toBeInTheDocument();
  });

  it("清除 Key 取消：不调用 API", async () => {
    mockApi();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    fireEvent.click(await screen.findByTestId("clear-key"));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(clearModelApiKey).not.toHaveBeenCalled();
    expect(await screen.findByTestId("clear-key")).toBeInTheDocument();
  });

  it("环境变量覆盖：显示覆盖提示与本地保存值差异", async () => {
    mockApi({
      settings: {
        configurationSource: "environment",
        envOverride: true,
        model: "zai-coding-cn/glm-5.2",
        modelId: "glm-5.2",
        apiKeySource: "environment",
      },
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    expect(await screen.findByTestId("env-override-note")).toHaveTextContent("环境变量");
    expect(screen.getByText("环境变量")).toBeInTheDocument();
    expect(screen.getByText(/本地保存值/)).toHaveTextContent("glm-5.3");
  });

  it("Key 来源为环境变量时：清除按钮禁用（本地无可清除 Key）", async () => {
    mockApi({
      settings: {
        configurationSource: "environment",
        envOverride: true,
        apiKeySource: "environment",
      },
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });
    expect(await screen.findByTestId("clear-key")).toBeDisabled();
  });

  it("提供商选择器：分组 + 小众提供商折叠进「其他」，一键展开", async () => {
    mockApi();
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const input = await screen.findByTestId("provider-combobox-input");
    await user.click(input);
    expect(await screen.findByText("已有凭据")).toBeInTheDocument();
    expect(screen.getByText("常用提供商")).toBeInTheDocument();
    // 折叠：Baseten / Cerebras 不在列表里，只有展开入口
    expect(screen.queryByRole("option", { name: /Baseten/ })).not.toBeInTheDocument();
    const toggle = screen.getByTestId("provider-show-other");
    expect(toggle).toHaveTextContent("显示其他 2 个提供商");
    await user.click(toggle);
    expect(await screen.findByRole("option", { name: /Baseten/ })).toBeInTheDocument();
    expect(screen.getByText("其他提供商")).toBeInTheDocument();
  });

  it("提供商选择器：输入首字母按前缀筛选（折叠组也参与），Enter 选中", async () => {
    mockApi();
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const input = await screen.findByTestId("provider-combobox-input");
    await user.click(input);
    await user.type(input, "a");
    // 前缀匹配：Anthropic 命中；OpenRouter / Z.AI 不命中；"a" 太短不做包含匹配
    expect(await screen.findByRole("option", { name: /Anthropic/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /OpenRouter/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Z\.AI/ })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "c");
    // 折叠组的 Cerebras 在有输入时自动参与匹配
    expect(await screen.findByRole("option", { name: /Cerebras/ })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("provider-combobox-input")).toHaveValue("Cerebras（cerebras）"));

    await user.click(screen.getByTestId("provider-combobox-input"));
    await user.type(screen.getByTestId("provider-combobox-input"), "不存在");
    expect(await screen.findByText(/没有匹配/)).toBeInTheDocument();
  });

  it("自定义提供商：新流程（名称/地址/Key → 获取模型 → 选择 → 保存）payload 形状正确，成功后选中新提供商", async () => {
    mockApi();
    vi.mocked(discoverCustomProviderModels).mockResolvedValue({
      ok: true,
      models: [
        { id: "claude-x", name: "Claude X" },
        { id: "glm-5.3", ownedBy: "zhipu", contextWindow: 128000 },
      ],
      sourcePath: "/v1/models",
      total: 2,
      truncated: false,
      authSource: "request",
    });
    vi.mocked(createCustomProvider).mockResolvedValue({ provider: customGateway, settings: storedSettings });
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    expect(await screen.findByTestId("custom-providers-empty")).toBeInTheDocument();
    await user.click(screen.getByTestId("add-custom-provider"));
    const form = await screen.findByTestId("custom-provider-form");
    expect(form).toBeInTheDocument();

    // 不再要求用户填写 Provider ID（高级设置只读显示「保存时自动生成」）
    expect(screen.getByTestId("custom-provider-id")).toHaveValue("保存时自动生成");

    // 缺必填项：前端即时提示，不发请求
    await user.click(screen.getByTestId("save-custom-provider"));
    expect(await screen.findByTestId("custom-provider-error")).toHaveTextContent("请填写服务名称与 API 地址");
    expect(createCustomProvider).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText(/服务名称/), "My Gateway");
    await user.type(screen.getByLabelText(/API 地址/), "https://gw.example.test");
    await user.type(screen.getByTestId("custom-provider-api-key"), "sk-custom-key");
    await user.click(screen.getByTestId("discover-models"));
    expect(await screen.findByTestId("model-catalog")).toBeInTheDocument();

    await user.click(screen.getByTestId("catalog-model-claude-x"));
    // 勾选带目录上下文的模型：数值来自上游；未提供上下文的模型用保守默认并标记未验证
    await user.click(screen.getByTestId("catalog-model-glm-5.3"));
    expect(screen.getAllByText("未验证").length).toBeGreaterThan(0);

    await user.click(screen.getByTestId("save-custom-provider"));

    await waitFor(() => {
      expect(createCustomProvider).toHaveBeenCalledWith({
        provider: {
          id: "",
          name: "My Gateway",
          baseUrl: "https://gw.example.test",
          api: "anthropic-messages",
          authHeader: true,
          headers: {},
          models: [
            { id: "claude-x", name: "Claude X", reasoning: false, contextWindow: 200000, maxTokens: 8192, input: ["text"] },
            { id: "glm-5.3", name: "glm-5.3", reasoning: false, contextWindow: 128000, maxTokens: 8192, input: ["text"], metadataVerified: true },
          ],
        },
        apiKey: "sk-custom-key",
      });
    });
    // 保存成功：表单关闭，「模型提供商」切到新提供商
    await waitFor(() => expect(screen.queryByTestId("custom-provider-form")).not.toBeInTheDocument());
    // 目录 mock 里没有 my-gateway，选择器显示原始 id
    expect(screen.getByTestId("provider-combobox-input")).toHaveValue("my-gateway");
  });

  it("自定义提供商：列表行 → 编辑回填（不回显 Key、模型保留）→ 取消脏改动需确认 → 删除需行内确认", async () => {
    mockApi({ customProviders: [customGateway] });
    vi.mocked(deleteCustomProvider).mockResolvedValue(storedSettings);
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const row = await screen.findByTestId("custom-provider-my-gateway");
    expect(row).toHaveTextContent("Anthropic Messages");
    expect(row).toHaveTextContent("未配置");

    await user.click(screen.getByTestId("edit-my-gateway"));
    const form = await screen.findByTestId("custom-provider-form");
    expect(form).toHaveTextContent("编辑 My Gateway");
    expect(screen.getByLabelText(/API 地址/)).toHaveValue("https://gw.example.test");
    expect(screen.getByTestId("custom-provider-api-key")).toHaveValue("");
    expect(screen.getByTestId("selected-models")).toHaveTextContent("claude-x");
    // 编辑时高级设置默认展开，Provider ID 只读且保持不变
    expect(screen.getByTestId("custom-provider-id")).toHaveValue("my-gateway");

    // 未修改直接取消：不弹确认
    await user.click(screen.getByTestId("cancel-edit"));
    await waitFor(() => expect(screen.queryByTestId("custom-provider-form")).not.toBeInTheDocument());

    // 修改后取消：需要确认放弃
    await user.click(screen.getByTestId("edit-my-gateway"));
    await user.type(screen.getByLabelText(/服务名称/), "!");
    await user.click(screen.getByTestId("cancel-edit"));
    expect(await screen.findByTestId("confirm-discard")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByTestId("confirm-discard")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("cancel-edit"));
    await user.click(await screen.findByTestId("confirm-discard"));
    await waitFor(() => expect(screen.queryByTestId("custom-provider-form")).not.toBeInTheDocument());

    await user.click(screen.getByTestId("delete-my-gateway"));
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("confirm-delete-my-gateway"));
    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith("my-gateway"));
  });
  it("危险操作区：中文标题与说明", async () => {
    mockApi();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });
    expect(await screen.findByText("危险操作")).toBeInTheDocument();
    expect(screen.getByText("清除本地保存的 API Key")).toBeInTheDocument();
  });
});

describe("ModelSettingsPage：Z.AI API 通道", () => {
  it("Z.AI provider 显示 API 通道选择器：默认 Coding Plan，当前配置区同步显示", async () => {
    mockApi();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    const field = await screen.findByTestId("api-channel-field");
    expect(field).toHaveTextContent("API 通道");
    expect(screen.getByTestId("api-channel-coding_plan")).toBeChecked();
    expect(screen.getByTestId("api-channel-general_api")).not.toBeChecked();
    expect(screen.getByTestId("active-api-channel")).toHaveTextContent("Coding Plan");
  });

  it("其他 provider（anthropic）不显示 API 通道选择器", async () => {
    mockApi();
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    await screen.findByTestId("api-channel-field"); // Z.AI 默认 provider 有
    await selectProvider(user, /Anthropic/);
    await selectModel(user, /Claude Opus X/);
    expect(screen.queryByTestId("api-channel-field")).not.toBeInTheDocument();
    // 非 Z.AI provider：Save 不携带 apiChannel 字段
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    fireEvent.click(screen.getByTestId("save-model"));
    await waitFor(() => {
      expect(saveModelSettings).toHaveBeenCalledWith({ model: "anthropic/claude-opus-x" });
    });
  });

  it("切到按量 API：Test 与 Save 请求携带 apiChannel=general_api", async () => {
    mockApi();
    vi.mocked(saveModelSettings).mockResolvedValue({ ...storedSettings });
    vi.mocked(testModelConnection).mockResolvedValue({
      ok: true,
      provider: "zai-coding-cn",
      model: "zai-coding-cn/glm-5.3",
      latencyMs: 500,
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    fireEvent.click(await screen.findByTestId("api-channel-general_api"));
    expect(screen.getByTestId("api-channel-general_api")).toBeChecked();

    fireEvent.click(screen.getByTestId("test-connection"));
    await waitFor(() => {
      expect(testModelConnection).toHaveBeenCalledWith({
        model: "zai-coding-cn/glm-5.3",
        apiChannel: "general_api",
      });
    });

    fireEvent.click(screen.getByTestId("save-model"));
    await waitFor(() => {
      expect(saveModelSettings).toHaveBeenCalledWith({
        model: "zai-coding-cn/glm-5.3",
        apiChannel: "general_api",
      });
    });
  });

  it("重新打开 Settings：存储的 general_api 通道恢复选中", async () => {
    mockApi({ settings: { apiChannel: "general_api" } });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    expect(await screen.findByTestId("api-channel-general_api")).toBeChecked();
    expect(screen.getByTestId("api-channel-coding_plan")).not.toBeChecked();
    expect(screen.getByTestId("active-api-channel")).toHaveTextContent("按量 API");
  });

  it("切换 provider 后通道回到默认 Coding Plan", async () => {
    mockApi({ settings: { apiChannel: "general_api" } });
    const user = userEvent.setup();
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    expect(await screen.findByTestId("api-channel-general_api")).toBeChecked();
    // 切到 anthropic（选择器消失），再切回 Z.AI Coding CN：通道重置为默认。
    // combobox 已聚焦时二次点击不重开列表（onFocus 只触发一次），走输入筛选路径
    await selectProvider(user, /Anthropic/);
    expect(screen.queryByTestId("api-channel-field")).not.toBeInTheDocument();
    const input = screen.getByTestId("provider-combobox-input");
    await user.clear(input);
    await user.type(input, "z");
    await user.click(await screen.findByRole("option", { name: /Z\.AI Coding CN/ }));
    expect(screen.getByTestId("api-channel-field")).toBeInTheDocument();
    expect(screen.getByTestId("api-channel-coding_plan")).toBeChecked();
    expect(screen.getByTestId("api-channel-general_api")).not.toBeChecked();
  });

  it("Test Connection 失败（BAD_REQUEST）：显示稳定的中文分类文案", async () => {
    mockApi();
    vi.mocked(testModelConnection).mockResolvedValue({
      ok: false,
      provider: "zai-coding-cn",
      model: "zai-coding-cn/glm-5.3",
      code: "BAD_REQUEST",
      detail: "400 thinking type disabled is not supported",
    });
    renderWithProviders(<ModelSettingsPage />, { route: "/settings/model" });

    fireEvent.click(await screen.findByTestId("test-connection"));
    expect(await screen.findByTestId("test-result")).toHaveTextContent("请求被服务拒绝");
    expect(screen.getByTestId("test-result")).toHaveTextContent("thinking type disabled");
  });
});

it("shows role overrides and clears them only when explicitly requested",async () => {
  mockApi({settings:{agents:[{key:"academicReviewer",override:"anthropic/claude-opus-x",source:"agent_override",effective:"anthropic/claude-opus-x"}]}});
  vi.mocked(saveModelSettings).mockResolvedValue({...storedSettings});
  renderWithProviders(<ModelSettingsPage/>);
  const check = await screen.findByLabelText(/让全部角色跟随默认模型/);
  expect(check).not.toBeChecked();
  expect(screen.getByText(/1 个角色单独指定了模型/)).toBeInTheDocument();
  fireEvent.click(check);
  fireEvent.click(screen.getByTestId("save-model"));
  await waitFor(()=>expect(saveModelSettings).toHaveBeenCalledWith(expect.objectContaining({agents:{}})));
});
