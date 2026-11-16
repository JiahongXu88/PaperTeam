import type { ThinkingLevel } from "@earendil-works/pi-ai";

/**
 * 真实 Agent Run 的 thinking 档位缺省（PiRuntimeAdapter 与 Test Connection 共用，M17.3）。
 *
 * - Pi SettingsManager 的全局缺省档位是 medium：没有模型级覆盖时，真实 Agent Run 按 medium 编码。
 * - GLM-5.3 不支持 disabled：两个官方 provider slot 显式设为 low。
 *
 * Test Connection 对**自定义提供商**的推理模型使用同一缺省档位探测：自定义模型没有 Pi 内置的
 * thinkingLevelMap，Pi 会假定 off 可用并发送 off / none；部分网关模型（实测某 OpenAI Responses
 * 推理模型只接受 low…max）因此 400，而真实 Agent Run（medium）是可用的——测试结果与真实任务
 * 不一致。内置模型仍按 Pi metadata（off 可用 → off）探测，行为不变。
 */
export const AGENT_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

export const AGENT_MODEL_THINKING_LEVELS: Readonly<Record<string, ThinkingLevel>> = Object.freeze({
  "zai/glm-5.3": "low",
  "zai-coding-cn/glm-5.3": "low",
});
