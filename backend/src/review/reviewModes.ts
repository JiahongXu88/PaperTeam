import type { WorkflowState } from "../workflow/types.js";

export function reviewLimit(
  request: Record<string, unknown> | undefined,
  configured: number,
) {
  const max = request?.["reviewProfile"] === "submission" ? 80 : 40;
  return configured > 0 ? Math.min(configured, max) : max;
}

export function describeReviewModes(
  state: WorkflowState,
  configured: number,
  citationSemanticMode: string,
  records: number,
) {
  const fullpaperResult = state.stageResults["review.fullpaper"];
  return {
    profile: state.request?.["reviewProfile"] ?? "custom",
    sectionLimit: reviewLimit(state.request, configured),
    global: !fullpaperResult
      ? "off"
      : fullpaperResult["extractParseFailed"] ||
          fullpaperResult["critiqueParseFailed"]
        ? "parse_failed"
        : "executed",
    citationRequested: citationSemanticMode,
    citationRecords: records,
    citationGap:
      state.stageResults["citation.metadata"]?.["notEvaluated"] ?? null,
    visual: "not_evaluated",
    experiment: state.request?.["evidenceBinding"]
      ? "partial"
      : "not_requested",
  };
}
