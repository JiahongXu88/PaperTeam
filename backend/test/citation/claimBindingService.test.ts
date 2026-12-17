/**
 * 语义核验服务层的绑定正确性（Fake Runtime：judge / 拆解全部脚本化，不调用真实模型）。
 *
 * 锁定：
 *   - 拆解不可用 / 模型绑定站不住时，受影响的引用组只得到「未定」记录，零 judge 调用，
 *     不会产出无锚点的 UNSUPPORTED / CONTRADICTED；
 *   - 有证据但绑定未定 ≠ 没有证据（reasonCode 区分）；
 *   - 资源出处引用（本文实验所用数据 / 工具的来源）跳过语义核验；关于资源本身的外部论断、
 *     以及真实不支持的论断仍照常核验并保留结论；
 *   - 重新规划后，上一轮留下的未定记录被清掉。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentRuntime, AgentTask, RuntimeHealth } from "../../src/runtime/types.js";
import { CitationIntegrityService } from "../../src/citation/CitationIntegrityService.js";
import { groupCalloutsBySentence } from "../../src/citation/claimDecomposition.js";
import type {
  CanonicalRecordType,
  CitationCallout,
  CitationVerificationRecord,
  ClaimCitationRecord,
  ReferenceEntry,
} from "../../src/citation/integrity.js";
import type { PaperDocument } from "../../src/paper/types.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";

const RP1_ABSTRACT =
  "We present an encoder that builds entity representations by aggregating signals from each entity's multi-hop neighborhood, and show that the aggregation improves linking accuracy.";
const RP2_ABSTRACT =
  "We describe a decoder that emits relation paths one step at a time; during training the decoder is optimized with a step-wise objective on knowledge graph question answering benchmarks.";
const RP3_ABSTRACT =
  "Residual connections are studied in deep stacked encoders; adding them eases optimization and yields lower training loss on several public benchmarks.";
const RD1_ABSTRACT =
  "We release a synthetic benchmark of 12 annotated clips recorded at four intersections, together with an evaluation server and a public leaderboard.";

/** 句内两个引用组：拆解不可用时归属不清 */
const TWO_GROUPS = "编码器通过邻域聚合生成实体表示[1]，解码器把关系路径当作序列逐步生成，训练时使用教师强制[2]。";
/** 单引用的复合句，标记在句中 */
const MID_MARKER = "实验设置如下：编码器采用残差连接[3]，解码器把关系路径当作序列逐步生成，训练时使用教师强制。";
const RESOURCE_USE = "本文在合成场景数据上训练模型，并按官方划分评估[4]。";
const RESOURCE_CLAIM = "该数据集包含 20 段人工标注的视频[5]。";
const SIMPLE = "本文采用残差连接缓解梯度消失[6]。";
/** 一组有证据、一组没有证据 */
const MIXED_EVIDENCE = "门控单元按上下文调节信息流[7]，全注意力会带来平方级开销[8]。";

class FakeRuntime implements AgentRuntime {
  readonly provider = "pi" as const;
  readonly calls: Array<{ scope: string; task: string }> = [];
  readonly scripted = new Map<string, string>();
  decomposeOutput = "not json";
  failDecompose = false;
  private counter = 0;

  async healthCheck(): Promise<RuntimeHealth> {
    return { ok: true, provider: "pi", status: "healthy", detail: "fake", latencyMs: 1, checkedAt: new Date().toISOString() };
  }

  async runAgent(input: { agentId: string; contextScope?: string; task: string }): Promise<AgentTask> {
    this.counter += 1;
    const scope = input.contextScope ?? "";
    this.calls.push({ scope, task: input.task });
    const now = new Date().toISOString();
    if (scope.startsWith("citation/decompose/")) {
      if (this.failDecompose) {
        throw new Error("fake decomposer unavailable");
      }
      return { taskId: `fake-${this.counter}`, agentId: input.agentId, status: "completed", createdAt: now, updatedAt: now, output: this.decomposeOutput, metadata: { model: "fake-decomposer" } };
    }
    const claimId = scope.replace("citation/semantic/", "").toUpperCase();
    return {
      taskId: `fake-${this.counter}`,
      agentId: input.agentId,
      status: "completed",
      createdAt: now,
      updatedAt: now,
      output: this.scripted.get(claimId) ?? JSON.stringify({ verdict: "INSUFFICIENT_EVIDENCE", reason: "未脚本化" }),
      metadata: { model: "fake-judge" },
    };
  }

  async startAgent(input: Parameters<AgentRuntime["startAgent"]>[0]) {
    const task = await this.runAgent(input);
    return { taskId: task.taskId, sessionKey: "fake", events: async function* () {}, cancel: async () => {}, result: async () => task };
  }

  async getTask(): Promise<AgentTask> {
    throw new Error("not implemented");
  }

  async close() {}
}

function document(projectId: string): PaperDocument {
  const chunk = (id: string, sequence: number, sectionId: string, text: string) => ({
    chunkId: id,
    sequence,
    pageStart: 1,
    pageEnd: 1,
    sectionId,
    text,
    charCount: text.length,
  });
  return {
    schemaVersion: 1,
    projectId,
    documentId: "paper-binding",
    originalFileName: "synthetic.pdf",
    bytes: 1,
    sha256: "d".repeat(64),
    parse: { parserId: "test", parsedAt: "2026-12-17T00:00:00.000Z", durationMs: 1, pageCount: 1, extractionQuality: "good" },
    pages: [{ pageId: "P001", pageNumber: 1, text: "", charCount: 0 }],
    sections: [
      { sectionId: "SEC01", title: "引言", level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source: "toc" },
      { sectionId: "SEC02", title: "实验设置", level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source: "toc" },
      { sectionId: "REF", title: "参考文献", level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source: "toc" },
    ],
    chunks: [chunk("C0001", 1, "SEC01", "intro"), chunk("C0002", 2, "SEC02", "setup"), chunk("C0003", 3, "SEC01", "related"), chunk("CREF", 4, "REF", "refs")],
    referencesSectionId: "REF",
    ingestedAt: "2026-12-17T00:00:00.000Z",
  };
}

function callout(id: string, chunkId: string, sectionId: string, rawText: string, label: string, referenceId: string, sentence: string): CitationCallout {
  return { citationId: id, style: "numeric", references: [{ label, referenceId, status: "resolved" }], rawText, page: 1, sectionId, chunkId, sentence };
}

function metadata(
  referenceId: string,
  options: { abstract?: string; kind?: CitationVerificationRecord["kind"]; recordType?: CanonicalRecordType } = {},
): CitationVerificationRecord {
  return {
    referenceId,
    status: "VERIFIED",
    probableFabrication: false,
    kind: options.kind ?? "scholarly_paper",
    canonical: {
      provider: "openalex",
      recordId: `w-${referenceId}`,
      title: `Synthetic record ${referenceId}`,
      authors: ["A. Author"],
      year: 2021,
      doi: `10.1000/synthetic.${referenceId.toLowerCase()}`,
      ...(options.recordType !== undefined ? { recordType: options.recordType } : {}),
      ...(options.abstract !== undefined ? { abstract: options.abstract } : {}),
      retrievedAt: "2026-12-17T00:00:00.000Z",
    },
    attempts: [{ provider: "openalex", outcome: "match" }],
    checkedAt: "2026-12-17T00:00:00.000Z",
    fingerprint: `fp-${referenceId}`,
  };
}

describe("语义核验：绑定未定 / 资源出处 / 真实问题保留（Fake Runtime）", () => {
  let root: string;
  let store: PaperStore;
  let projectId: string;
  let runtime: FakeRuntime;
  let service: CitationIntegrityService;
  const keyOf = (sentence: string): string =>
    groupCalloutsBySentence(callouts).find((group) => group.sentence === sentence)!.sentenceKey;

  const callouts: CitationCallout[] = [
    callout("CT001", "C0001", "SEC01", "[1]", "1", "RP1", TWO_GROUPS),
    callout("CT002", "C0001", "SEC01", "[2]", "2", "RP2", TWO_GROUPS),
    callout("CT003", "C0002", "SEC02", "[3]", "3", "RP3", MID_MARKER),
    callout("CT004", "C0002", "SEC02", "[4]", "4", "RD1", RESOURCE_USE),
    callout("CT005", "C0002", "SEC02", "[5]", "5", "RD1", RESOURCE_CLAIM),
    callout("CT006", "C0002", "SEC02", "[6]", "6", "RP3", SIMPLE),
    callout("CT007", "C0003", "SEC01", "[7]", "7", "RP3", MIXED_EVIDENCE),
    callout("CT008", "C0003", "SEC01", "[8]", "8", "RP4", MIXED_EVIDENCE),
  ];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-binding-"));
    const projects = new ProjectStore({ root });
    store = new PaperStore(projects);
    projectId = (await projects.create("绑定正确性")).id;
    await store.saveIngest(projectId, document(projectId));
    const references: ReferenceEntry[] = ["RP1", "RP2", "RP3", "RD1", "RP4"].map((referenceId, index) => ({
      referenceId,
      number: index + 1,
      rawText: `[${index + 1}] synthetic reference ${index + 1}`,
      fingerprint: `fp-${referenceId}`,
      page: 1,
      sectionId: "REF",
    }));
    await store.saveExtraction(projectId, { references, callouts });
    const records = [
      metadata("RP1", { abstract: RP1_ABSTRACT }),
      metadata("RP2", { abstract: RP2_ABSTRACT }),
      metadata("RP3", { abstract: RP3_ABSTRACT }),
      metadata("RD1", { abstract: RD1_ABSTRACT, kind: "dataset", recordType: "dataset" }),
      metadata("RP4"), // 只有书目，没有摘要
    ];
    for (const record of records) {
      await store.saveRecord(projectId, "metadata", record.referenceId, record);
    }
    await store.saveStage(projectId, { stage: "metadata", status: "ok", inputFingerprint: "preseeded", updatedAt: "2026-12-17T00:00:00.000Z" });

    runtime = new FakeRuntime();
    // 拆解成功时的模型输出：第一条论断被错误地同时绑到 [1] 与 [2]（[2] 离它很远），
    // 第二条论断模型没有给任何标记
    runtime.decomposeOutput = JSON.stringify({
      sentences: [
        {
          id: keyOf(TWO_GROUPS),
          claims: [
            { text: "编码器通过邻域聚合生成实体表示。", markers: ["CT001", "CT002"] },
            { text: "解码器把关系路径当作序列逐步生成，训练时使用教师强制。", markers: [] },
          ],
        },
        { id: keyOf(MID_MARKER), claims: [{ text: "编码器采用残差连接。", markers: ["CT003"] }] },
        {
          id: keyOf(MIXED_EVIDENCE),
          claims: [
            { text: "门控单元按上下文调节信息流。", markers: ["CT007"] },
            { text: "全注意力会带来平方级开销。", markers: ["CT008"] },
          ],
        },
      ],
    });
    runtime.scripted.set("CT001-AC1", JSON.stringify({ verdict: "SUPPORTED", reason: "证据描述了用邻域聚合构建实体表示的编码器。", keyQuote: "aggregating signals from each entity's multi-hop neighborhood" }));
    runtime.scripted.set("CT002-AC1", JSON.stringify({ verdict: "UNSUPPORTED", reason: "旧口径下这条论断会被拿去要求 [2] 支撑。", relevance: "irrelevant" }));
    runtime.scripted.set("CT003-AC1", JSON.stringify({ verdict: "PARTIALLY_SUPPORTED", reason: "证据支持残差连接的作用，但未涉及本文的解码器。", keyQuote: "adding them eases optimization" }));
    runtime.scripted.set("CT005-AC1", JSON.stringify({ verdict: "CONTRADICTED", reason: "证据写明只有 12 段，与「20 段」相反。", keyQuote: "12 annotated clips" }));
    runtime.scripted.set("CT006-AC1", JSON.stringify({ verdict: "UNSUPPORTED", reason: "证据讨论的是深层堆叠编码器，与缓解梯度消失无关。", relevance: "irrelevant" }));
    service = new CitationIntegrityService({ projects, store, runtime, citationAgentId: "citation", scholarly: { providers: [] } });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("拆解不可用：归属不清的引用组只得到未定记录，零 judge 调用", async () => {
    runtime.failDecompose = true;
    const result = await service.verifyClaims(projectId, { force: true });
    runtime.failDecompose = false;
    const byId = new Map(result.records.map((record) => [record.claimCitationId, record]));
    const called = (id: string): boolean => runtime.calls.some((call) => call.scope.toLowerCase().endsWith(id.toLowerCase()));

    for (const id of ["CT001-AC0", "CT002-AC0", "CT003-AC0", "CT007-AC0"]) {
      const record = byId.get(id)!;
      expect(record, id).toBeDefined();
      expect(record.verdict, id).toBe("INSUFFICIENT_EVIDENCE");
      expect(record.reasonCode, id).toBe("CITATION_BINDING_UNRESOLVED");
      expect(record.binding, id).toEqual({ method: "unresolved" });
      expect(record.status, id).toBe("verified");
      expect(record.severity, id).toBe("info");
      expect(called(id), `${id} 不应调用 judge`).toBe(false);
    }
    // 未定记录保留出处整句，不含引用标记
    expect(byId.get("CT001-AC0")!.claimText).not.toContain("[1]");
    expect(byId.get("CT001-AC0")!.sourceSentence).toBe(TWO_GROUPS);
    // 站不住的那条绑定：旧口径会生成 CT002-AC1 并交给 judge（脚本给的是 UNSUPPORTED）
    expect(byId.has("CT002-AC1")).toBe(false);
    expect(called("CT002-AC1")).toBe(false);

    // 有证据但绑定未定 ≠ 没有证据：[8] 没有摘要 → NO_EVIDENCE，绑定状态仍是未定
    const noEvidence = byId.get("CT008-AC0")!;
    expect(noEvidence.reasonCode).toBe("NO_EVIDENCE");
    expect(noEvidence.binding).toEqual({ method: "unresolved" });

    // 实质结论只来自绑定明确的记录
    const substantive = result.records.filter((record) => record.verdict === "UNSUPPORTED" || record.verdict === "CONTRADICTED");
    expect(substantive.map((record) => record.claimCitationId).sort()).toEqual(["CT005-AC1", "CT006-AC1"]);

    expect(result.telemetry.unresolvedBindings).toBe(4);
    expect(result.summary.binding).toEqual({ model: 0, sentence: 3, unresolved: 5, legacy: 0 });
    expect(result.summary.byReasonCode.CITATION_BINDING_UNRESOLVED).toBe(4);
  });

  it("资源出处引用跳过；关于资源本身的外部论断与真实不支持的论断照常核验", async () => {
    runtime.failDecompose = true;
    const result = await service.verifyClaims(projectId, { force: true });
    runtime.failDecompose = false;
    const byId = new Map(result.records.map((record) => [record.claimCitationId, record]));

    const resource = byId.get("CT004-AC1")!;
    expect(resource.verdict).toBe("SKIPPED");
    expect(resource.status).toBe("skipped");
    expect(resource.reasonCode).toBe("OWN_EXPERIMENT_RESOURCE_CITATION");
    expect(resource.severity).toBe("info");
    expect(resource.binding).toEqual({ method: "sentence" });
    expect(runtime.calls.some((call) => call.scope.toLowerCase().endsWith("ct004-ac1"))).toBe(false);

    // 同一个数据集文献：外部论断（包含 20 段）照常核验，带逐字引文的矛盾保留
    const external = byId.get("CT005-AC1")!;
    expect(external.verdict).toBe("CONTRADICTED");
    expect(external.keyQuote).toBe("12 annotated clips");
    expect(external.severity).toBe("critical"); // 实验节 = obligatory

    // 真实不支持：被引对象是论文，不是资源 → 结论保留（obligatory → critical）
    const unsupported = byId.get("CT006-AC1")!;
    expect(unsupported.verdict).toBe("UNSUPPORTED");
    expect(unsupported.severity).toBe("critical");

    expect(result.telemetry.resourceAttributionSkipped).toBe(1);
    expect(result.summary.byReasonCode.OWN_EXPERIMENT_RESOURCE_CITATION).toBe(1);
    expect(result.summary.byVerdict.SKIPPED).toBe(1);
    expect(result.summary.gate.unsupportedCritical).toBe(2);
  });

  it("拆解成功：站不住的模型绑定被剔除，未绑定的引用组保留为未定", async () => {
    const result = await service.verifyClaims(projectId, { force: true });
    const byId = new Map(result.records.map((record) => [record.claimCitationId, record]));
    const called = (id: string): boolean => runtime.calls.some((call) => call.scope.toLowerCase().endsWith(id.toLowerCase()));

    // 模型把「编码器…」论断绑到 [1] 与 [2]：[2] 离它的原文片段很远 → 只保留 [1]
    const encoder = byId.get("CT001-AC1")!;
    expect(encoder.binding).toEqual({ method: "model", rejectedCitationIds: ["CT002"] });
    expect(encoder.claimText).toBe("编码器通过邻域聚合生成实体表示。");
    expect(encoder.verdict).toBe("SUPPORTED");
    expect(byId.has("CT002-AC1")).toBe(false);
    expect(called("CT002-AC1")).toBe(false);
    // [2] 没有被任何论断绑定 → 未定（不是补绑给别的论断）
    expect(byId.get("CT002-AC0")!.binding).toEqual({ method: "unresolved" });
    expect(byId.get("CT002-AC0")!.reasonCode).toBe("CITATION_BINDING_UNRESOLVED");

    // 句中标记的复合句：拆解可用后按论断核验
    expect(byId.get("CT003-AC1")!.binding).toEqual({ method: "model" });
    expect(byId.get("CT003-AC1")!.verdict).toBe("PARTIALLY_SUPPORTED");
    expect(byId.has("CT003-AC0")).toBe(false);

    // 上一轮的未定记录不再出现：记录集合与当前规划一一对应
    const persisted = await service.listClaimRecords(projectId);
    expect(persisted.map((record) => record.claimCitationId).sort()).toEqual([
      "CT001-AC1",
      "CT002-AC0",
      "CT003-AC1",
      "CT004-AC1",
      "CT005-AC1",
      "CT006-AC1",
      "CT007-AC1",
      "CT008-AC2",
    ]);
    expect(result.summary.binding).toEqual({ model: 4, sentence: 3, unresolved: 1, legacy: 0 });

    // 再次运行（不 force）：拆解缓存命中、零模型调用，记录集合不变
    const cached = await service.verifyClaims(projectId);
    expect(cached.telemetry.decompositionCalls).toBe(0);
    expect(cached.telemetry.modelCalls).toBe(0);
    expect(cached.telemetry.decompositionCacheHits).toBe(3);
    expect(cached.records.map((record) => record.claimCitationId).sort()).toEqual(
      persisted.map((record) => record.claimCitationId).sort(),
    );
  });

  it("contradiction_only：绑定未定 → SKIPPED（不产生证据不足噪音）；资源出处引用同样跳过", async () => {
    runtime.failDecompose = true;
    const result = await service.verifyClaims(projectId, { mode: "contradiction_only", force: true });
    runtime.failDecompose = false;
    const byId = new Map(result.records.map((record) => [record.claimCitationId, record]));
    const unresolved: ClaimCitationRecord = byId.get("CT001-AC0")!;
    expect(unresolved.verdict).toBe("SKIPPED");
    expect(unresolved.status).toBe("skipped");
    expect(unresolved.reasonCode).toBe("CITATION_BINDING_UNRESOLVED");
    expect(byId.get("CT004-AC1")!.reasonCode).toBe("OWN_EXPERIMENT_RESOURCE_CITATION");
    expect(result.records.some((record) => record.verdict === "UNSUPPORTED")).toBe(false);
    // 还原 full 模式记录
    await service.verifyClaims(projectId, { force: true });
  });
});
