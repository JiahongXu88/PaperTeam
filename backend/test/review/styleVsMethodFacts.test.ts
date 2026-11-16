/**
 * M17.1B P3：风格治理不得掩盖科研事实错误（零模型；全部为人工构造的 SYNTHETIC 夹具，与任何真实实验无关）。
 *   - 同一段同时有「作用域外扩展的方法参数」与「样板自谦」：风格定点修订只删样板句，方法事实冲突在改后稿中照常被检出；
 *   - 想借风格改写顺手改动参数句（删数值 / 改配置名）的越权改写被锚内守卫拒绝；
 *   - Gate：方法事实 major 照常硬阻断，风格审查 COMPLETE / SKIPPED_BUDGET 都不改变该判定；
 *   - 正确的「早期包含、现已移除」不误报。
 */

import { describe, expect, it } from "vitest";

import type { ReviewIssue } from "../../src/agents/ReviewerService.js";
import { aggregateReviews } from "../../src/review/ReviewAggregator.js";
import { checkStyleRewrite, styleAuditSummaryOf, type StyleAuditReport, type StyleFinding } from "../../src/review/academicStyleAudit.js";
import { runAcademicStyleAudit } from "../../src/review/academicStyleAuditRunner.js";
import { finalizeStyleRevisions, prepareStyleRevisions, styleRewriteCheckItems } from "../../src/review/academicStyleRevision.js";
import { evaluateQualityGate } from "../../src/quality/gates.js";
import { auditMethodFacts, buildMethodFactSheet, evaluateMethodFactState, type MethodFactInput } from "../../src/experiments/methodFacts.js";

const IDEA = "SYNTHETIC：主配置 cfg_main 取 ρ=0.55、窗口 w=20；消融 cfg_short 只缩短窗口 w=8；早期的缓冲门组件已移除。";
const FACTS: MethodFactInput[] = [
  { factKind: "parameter", subject: "ρ", aliases: ["\\rho"], valueText: "0.55", scope: ["cfg_main"], sourceLocator: "author:form" },
  { factKind: "parameter", subject: "w", valueText: "20", scope: ["cfg_main"], sourceLocator: "author:form" },
  { factKind: "parameter", subject: "w", valueText: "8", scope: ["cfg_short"], sourceLocator: "author:form" },
  { factKind: "component", subject: "缓冲门", status: "REMOVED", sourceLocator: "author:form" },
];
const sheet = buildMethodFactSheet({ sheetId: "mfs-0001", version: 1, createdAt: "2026-01-01T00:00:00Z", facts: FACTS, researchIdea: IDEA });
const state = evaluateMethodFactState({ sheet, pointerHash: sheet.contentHash, researchIdea: IDEA });
const methodCodes = (content: string) => auditMethodFacts([{ file: "sections/method.tex", content }], state, { stage: "review", researchIdea: IDEA }).findings.map((finding) => finding.code);

const APOLOGY = "本文仅是一次粗浅的尝试，敬请读者批评指正。";
const CONFLICT = "主配置 cfg\\_main 取 $w=20$、$\\rho=0.55$；消融配置 cfg\\_short 取 $w=8$、$\\rho=0.55$。";
const HISTORY = "早期版本曾包含缓冲门，该缓冲门组件已从当前方法中移除，仅作历史说明。";
const CONTENT = `\\section{方法}\n${CONFLICT}${HISTORY}\n${APOLOGY}\n`;

const finding = (partial: Partial<StyleFinding>): StyleFinding => ({
  id: "sty-a", unitId: "u", file: "sections/method.tex", logicalSection: "s1", heading: "方法", originalQuote: APOLOGY,
  styleCategory: "repeated_modesty_apology", candidateReason: "", necessityJudgment: "UNNECESSARY", evidenceConstraints: [],
  suggestedAction: "MINIMAL_REWRITE", proposedRewrite: "", disposition: "AUTO_REWRITE_ELIGIBLE", dispositionReason: "",
  candidateSignals: [], reviewStatus: "REVIEWED", revisionStatus: "NOT_DISPATCHED", lineage: { round: 1, unitFingerprint: "f" },
  ...partial,
});

describe("M17.1B P3：风格修订不掩盖方法事实冲突", () => {
  it("基线：作用域外扩展（cfg_short 的 ρ 作者未给出）被检出；「早期包含、现已移除」不误报（句中 / 括注 / LaTeX 配置名）", () => {
    expect(methodCodes(CONFLICT)).toEqual(["METHOD_PARAM_CONFLICT"]);
    expect(methodCodes("消融（cfg\\_short，$w=8$、$\\rho=0.55$）。")).toEqual(["METHOD_PARAM_CONFLICT"]);
    expect(methodCodes("消融配置 cfg_short 取 $\\rho=0.55$。")).toEqual(["METHOD_PARAM_CONFLICT"]);
    // 合法对照：作用域内取值、括注绑定、明确写「未给出」
    expect(methodCodes("主配置（cfg\\_main，$w=20$、$\\rho=0.55$）；消融 cfg\\_short 取 $w=8$，其 $\\rho$ 未给出。")).toEqual([]);
    expect(methodCodes(HISTORY)).toEqual([]);
    expect(methodCodes("本方法使用缓冲门过滤候选。")).toEqual(["METHOD_COMPONENT_CONFLICT"]);
  });

  it("同段有样板自谦 + 方法冲突：风格修订只删自谦句，改后稿方法冲突仍被检出（不被风格改写掩盖）", () => {
    const target = { target: "sections/method.tex", carrier: "file" as const, content: CONTENT };
    const prepared = prepareStyleRevisions({ findings: [finding({})], attempted: new Set(), maxAutoRewrites: 5, resolveTarget: () => target });
    const ids = styleRewriteCheckItems(prepared.candidates).map((item) => item.id);
    const result = finalizeStyleRevisions({ projectId: "p", runId: "r", candidates: prepared.candidates, verdicts: new Map(ids.map((id) => [id, { verdict: "EQUIVALENT", fluency: "FLUENT", reason: "只删样板" }])) });
    expect(result.items.map((item) => item.status)).toEqual(["AUTO_FIXED"]);
    const after = result.writes[0]!.after;
    expect(after).not.toContain("粗浅的尝试");
    expect(after).toContain(CONFLICT);
    expect(after).toContain(HISTORY);
    expect(methodCodes(after)).toEqual(["METHOD_PARAM_CONFLICT"]);
  });

  it("借风格改写改动参数句（删去 ρ 值、改配置名）→ 锚内守卫拒绝，不落盘", () => {
    const target = { target: "sections/method.tex", carrier: "file" as const, content: CONTENT };
    for (const rewrite of ["主配置 cfg\\_main 取 $w=20$；消融配置 cfg\\_short 取 $w=8$。", "主配置 cfg\\_main 取 $w=20$、$\\rho=0.55$；消融配置 cfg\\_main 取 $w=8$、$\\rho=0.55$。"]) {
      const prepared = prepareStyleRevisions({
        findings: [finding({ id: "sty-b", originalQuote: CONFLICT, styleCategory: "unnatural_wording", proposedRewrite: rewrite })],
        attempted: new Set(), maxAutoRewrites: 5, resolveTarget: () => target,
      });
      expect(prepared.candidates).toHaveLength(0);
      expect(prepared.settled.map((item) => item.status)).toEqual(["GUARD_REJECTED"]);
    }
  });

  it("负控制：保留全部行内公式与标识符、只删冗余对冲的改写仍可通过（新守卫不误杀合法修订）", () => {
    const before = "在 cfg\\_main 下取 $w=20$ 时，该设置或许可能在一定程度上提高 HOTA。";
    const after = "在 cfg\\_main 下取 $w=20$ 时，该设置可能提高 HOTA。";
    expect(checkStyleRewrite(before, after, "uninformative_hedge")).toEqual({ ok: true, violations: [] });
    const rules = (rewrite: string) => checkStyleRewrite(before, rewrite, "uninformative_hedge").violations.map((violation) => violation.rule);
    expect(rules("在 cfg\\_main 下取 $w=21$ 时，该设置可能提高 HOTA。")).toContain("inline_math");
    expect(rules("在 cfg\\_short 下取 $w=20$ 时，该设置可能提高 HOTA。")).toContain("identifiers");
    expect(rules("在 cfg\\_main 下取 $w=20$ 时，该设置可能提高 IDF1。")).toContain("identifiers");
  });

  it("Gate：方法事实 major 照常硬阻断；风格审查 COMPLETE 或 SKIPPED_BUDGET 都不改变 Gate 判定", async () => {
    const methodIssue: ReviewIssue = { category: "fact", severity: "major", section: "方法", description: "METHOD_PARAM_CONFLICT", blocking: false, file: "sections/method.tex" } as ReviewIssue;
    const gateFor = (styleAudit?: StyleAuditReport) => {
      const review = aggregateReviews([{ mode: "fact", taskId: "t", issues: [methodIssue], summary: "" }, { mode: "academic", taskId: "a", issues: [], overallScore: 90, summary: "" }, { mode: "style", taskId: "s", issues: [], riskScore: 10, summary: "" }], 1);
      if (styleAudit !== undefined) review.styleAudit = styleAuditSummaryOf(styleAudit);
      return evaluateQualityGate({ review, citation: null, evidence: { total: 0, verified: 0 } as never, feasibility: null });
    };
    const units = [{ unitId: "u", file: "sections/method.tex", spanId: "s1", heading: "方法", unitIndex: 1, unitCount: 1, chars: CONTENT.length, contentHash: "h", text: CONTENT }];
    const base = { projectId: "p", round: 1, previous: null, previousRevision: null, isHeadingOnly: () => false, concurrency: 1, maxCalls: 10, units };
    const complete = await runAcademicStyleAudit({ ...base, admitCall: () => true, callAudit: async () => ({ parsed: { findings: [], unanchored: [], truncated: 0, unitNote: "" }, taskId: "t", promptSha256: "p" }) });
    const skipped = await runAcademicStyleAudit({ ...base, admitCall: () => "BUDGET_RESERVED_FOR_REQUIRED_STAGES：测试", callAudit: async () => { throw new Error("不应调用"); } });
    expect(skipped.coverage.state).toBe("SKIPPED_BUDGET");
    for (const gate of [gateFor(), gateFor(complete), gateFor(skipped)]) {
      expect(gate.passed).toBe(false);
      expect(gate.rules.find((rule) => rule.rule === "open_critical_major_zero")?.status).toBe("FAIL");
    }
    expect(gateFor(skipped).rules.find((rule) => rule.rule === "academic_style_audit_reported")).toMatchObject({ status: "NOT_EVALUATED", required: false });
  });
});

describe("M17.1B 真实负例形态（句子为人工构造，形态取自有界真实实验中被放行的改写）", () => {
  const rules = (before: string, after: string, category: Parameters<typeof checkStyleRewrite>[2] = "uninformative_hedge") =>
    checkStyleRewrite(before, after, category).violations.map((violation) => violation.rule);

  it("删去证据来源归属（据文献报告 / 按摘要所述）→ source_attribution_removed；「综上所述」等自指过渡不算", () => {
    expect(rules("据文献报告，该检测器在夜间场景下漏检增多。", "该检测器在夜间场景下漏检增多。")).toContain("source_attribution_removed");
    expect(rules("按各工作摘要所述，该框架的部署成本较高。", "该框架的部署成本较高。")).toContain("source_attribution_removed");
    expect(rules("综上所述，两类方法各有适用场景。", "两类方法各有适用场景。", "empty_summary_transition")).toEqual([]);
  });

  it("把模糊数量改成更强的量（一定 → 较多 / 大量）→ strength_quantifier_added", () => {
    expect(rules("该方向已有一定研究积累。", "该方向已有较多研究积累。")).toContain("strength_quantifier_added");
    expect(rules("该方向已有一定研究积累。", "该方向已有大量研究积累。")).toContain("strength_quantifier_added");
  });

  it("把关联改写成派生（关联到 → 引出 / 催生）→ causal_added；保持关联措辞的改写放行", () => {
    expect(rules("这一现象关联到两类改进思路。", "这一现象引出两类改进思路。", "unnatural_wording")).toContain("causal_added");
    expect(rules("这一现象关联到两类改进思路。", "这一现象与两类改进思路相关。", "unnatural_wording")).toEqual([]);
  });

  it("合法的样板删除不受新规则影响", () => {
    expect(rules("本文仅是一次粗浅的尝试，敬请读者批评指正。", "", "repeated_modesty_apology")).toEqual([]);
    expect(rules("该结果在一定程度上似乎可能表明延迟降低。", "该结果可能表明延迟降低。")).toEqual([]);
  });
});
