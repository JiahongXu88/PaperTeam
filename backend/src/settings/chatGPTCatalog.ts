import { computeOutputReserve } from "../runtime/pi/contextBudget.js";

export type ListedModel = {
  id: string;
  name: string;
  context?: number;
  input?: ("text" | "image")[];
  efforts?: string[];
  restricted?: boolean;
};

// Persist only declarative capabilities. Never use instructions, tools, URLs,
// headers or arbitrary provider parameters supplied by discovery.
export function readListedModel(row: Record<string, unknown>): ListedModel[] {
  if (row.visibility !== "list" || typeof row.slug !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(row.slug)) return [];
  const input = row.input_modalities;
  const levels = row.supported_reasoning_levels;
  const context = row.context_window;
  const model: ListedModel = {
    id: row.slug,
    name: typeof row.display_name === "string" ? row.display_name : row.slug,
  };
  if (row.allow_only_codex_cloud_agent_orchestrator === true ||
      row.allow_only_chatgpt_workspace_executor === true) model.restricted = true;
  if (Number.isSafeInteger(context) && typeof context === "number" && context >= 1024 && context <= 100_000_000)
    model.context = context;
  if (Array.isArray(input) && input.includes("text"))
    model.input = input.includes("image") ? ["text","image"] : ["text"];
  if (Array.isArray(levels)) model.efforts = levels.flatMap(level => {
    const value = typeof level === "string" ? level : level?.effort;
    return typeof value === "string" ? [value] : [];
  });
  return [model];
}

export function liveCapabilities(model: ListedModel) {
  const {context, input, efforts} = model;
  if (!context || !input?.includes("text") || model.restricted) return;
  const level = (name: string) => efforts?.includes(name) ? name : null;
  const thinkingLevelMap = {
    off:level("none"), minimal:level("minimal"), low:level("low"), medium:level("medium"),
    high:level("high"), xhigh:level("xhigh"), max:level("max"),
  };
  if (efforts?.length && !Object.values(thinkingLevelMap).some(Boolean)) return;
  const reasoning = Boolean(efforts?.length);
  return {
    input, reasoning, ...(reasoning ? {thinkingLevelMap} : {}),
    contextWindow:context,
    // Local output reservation, never sent to the subscription endpoint.
    maxTokens: computeOutputReserve(context,0),
    // No API-key dollar billing for this provider. Token and call budgets still apply.
    cost: {input:0,output:0,cacheRead:0,cacheWrite:0},
  };
}
