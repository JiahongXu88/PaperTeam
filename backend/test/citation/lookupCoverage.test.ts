/**
 * Module D——检索覆盖（lookupCoverage）语义回归。
 *
 * 真实 run 里一条中文参考文献被各库「无匹配」：查询用的是解析错的标题（刊名+卷期页码），
 * 另有两个来源超时——这三件事旧记录全都显示成同一句 NOT_FOUND。本文件锁定：
 *   complete_no_match / partial_no_match / query_degraded / no_answer 四种事实各自可见；
 *   probableFabrication 只在完整覆盖且各源一致无匹配时成立；
 *   显式标识未被任何权威源确认时不判 NOT_FOUND；
 *   复用规则与限流恢复规则不回归。
 *
 * 全部 mock provider，无公网。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { CitationIntegrityService } from "../../src/citation/CitationIntegrityService.js";
import { OpenAlexProvider, type LookupOutcome, type ScholarlyProvider, type ScholarlyQuery } from "../../src/citation/scholarly.js";
import { sha256Hex } from "../../src/util/hash.js";
import type { CitationVerificationRecord, ReferenceEntry } from "../../src/citation/integrity.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import type { PaperDocument } from "../../src/paper/types.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";

class ScriptedProvider implements ScholarlyProvider {
  readonly queries: ScholarlyQuery[] = [];
  constructor(
    readonly name: ScholarlyProvider["name"],
    private readonly script: (query: ScholarlyQuery, call: number) => LookupOutcome,
  ) {}
  async lookup(query: ScholarlyQuery): Promise<LookupOutcome> {
    this.queries.push(query);
    return this.script(query, this.queries.length);
  }
}

const NOT_FOUND: LookupOutcome = { kind: "not_found" };
const TIMEOUT: LookupOutcome = { kind: "error", note: "timeout", errorKind: "timeout" };
const RATE_LIMITED: LookupOutcome = { kind: "error", note: "429", errorKind: "rate_limited", retryAfterMs: 1 };

function entry(referenceId: string, number: number, fields: Partial<ReferenceEntry> & { title: string }): ReferenceEntry {
  const rawText = `[${number}] ${fields.title}`;
  return {
    referenceId,
    number,
    rawText,
    page: 17,
    sectionId: "SEC02",
    fingerprint: sha256Hex(rawText),
    ...fields,
  };
}

function documentOf(projectId: string): PaperDocument {
  return {
    schemaVersion: 1,
    projectId,
    documentId: "paper-1",
    originalFileName: "x.pdf",
    bytes: 1,
    sha256: "b".repeat(64),
    parse: { parserId: "test", parsedAt: "2026-12-16T00:00:00.000Z", durationMs: 1, pageCount: 2, extractionQuality: "good" },
    pages: [
      { pageId: "P001", pageNumber: 1, text: "", charCount: 0 },
      { pageId: "P002", pageNumber: 2, text: "", charCount: 0 },
    ],
    sections: [
      { sectionId: "SEC01", title: "Introduction", level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source: "toc" },
      { sectionId: "SEC02", title: "References", level: 1, pageStart: 2, pageEnd: 2, charCount: 0, source: "toc" },
    ],
    chunks: [
      { chunkId: "C0001", sequence: 1, pageStart: 1, pageEnd: 1, sectionId: "SEC01", text: "Body.", charCount: 5 },
      { chunkId: "C0002", sequence: 2, pageStart: 2, pageEnd: 2, sectionId: "SEC02", text: "参考文献", charCount: 4 },
    ],
    referencesSectionId: "SEC02",
    ingestedAt: "2026-12-16T00:00:00.000Z",
  };
}

const tempRoots: string[] = [];
afterAll(async () => {
  for (const root of tempRoots.reverse()) {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeStack(references: ReferenceEntry[], options: { rateLimitRecoveryMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "paperteam-coverage-"));
  tempRoots.push(root);
  const projects = new ProjectStore({ root });
  const store = new PaperStore(projects);
  const project = await projects.create("检索覆盖");
  await store.saveIngest(project.id, documentOf(project.id));
  await store.saveExtraction(project.id, { references, callouts: [], notes: [] });
  const service = (
    providers: ScholarlyProvider[],
    http: { fetchImpl?: typeof fetch } = {},
  ) =>
    new CitationIntegrityService({
      projects,
      store,
      scholarly: { providers, ...http, maxRetries: 0, sleep: async () => {} },
      ...(options.rateLimitRecoveryMs !== undefined ? { rateLimitRecoveryMs: options.rateLimitRecoveryMs } : {}),
    });
  return { projectId: project.id, service, store };
}

/** 解析正确的条目（标题是题名） */
const GOOD_TITLE = "基于状态预测和运动结构的在线多目标跟踪";
/** 解析出错时的「标题」——旧提取器给出的刊名+卷期页码 */
const VENUE_LIKE_TITLE = "计 算机辅助设计与图形学学报, 30(2):289–297, 2018.";

describe("CitationIntegrityService.verifyMetadata：lookupCoverage 四种事实", () => {
  it("complete_no_match：四个来源都回答无匹配 → NOT_FOUND、覆盖完整、疑似捏造成立；note 列出全部回答来源", async () => {
    const { projectId, service } = await makeStack([entry("R001", 1, { title: GOOD_TITLE, authors: ["刘玉杰", "窦长红"], year: 2018 })]);
    const result = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
      new ScriptedProvider("semantic-scholar", () => NOT_FOUND),
      new ScriptedProvider("arxiv", () => NOT_FOUND),
    ]).verifyMetadata(projectId);
    expect(result.byStatus.NOT_FOUND).toBe(1);
    const record = result.records[0]!;
    expect(record.lookupCoverage).toMatchObject({ outcome: "complete_no_match", notFoundProviders: 4, erroredProviders: 0 });
    expect(record.probableFabrication).toBe(true);
    const note = record.lookupCoverage?.note ?? "";
    for (const name of ["Crossref", "OpenAlex", "Semantic Scholar", "arXiv"]) {
      expect(note).toContain(name);
    }
    expect(note).not.toMatch(/失败|超时|限流/);
  });

  it("partial_no_match：两源无匹配 + 两源超时 → 仍是 NOT_FOUND，但覆盖不完整、不判捏造；note 分别列出回答与失败的来源", async () => {
    const { projectId, service } = await makeStack([entry("R001", 1, { title: GOOD_TITLE, authors: ["刘玉杰"], year: 2018 })]);
    const result = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
      new ScriptedProvider("semantic-scholar", () => TIMEOUT),
      new ScriptedProvider("arxiv", () => TIMEOUT),
    ]).verifyMetadata(projectId);
    expect(result.byStatus.NOT_FOUND).toBe(1);
    const record = result.records[0]!;
    expect(record.probableFabrication).toBe(false);
    expect(record.lookupCoverage).toMatchObject({ outcome: "partial_no_match", notFoundProviders: 2, erroredProviders: 2 });
    const note = record.lookupCoverage?.note ?? "";
    // 回答无匹配的来源与失败的来源分列，且各来源只出现在自己那一组
    const [answered, failed] = note.split("；");
    expect(answered).toContain("Crossref");
    expect(answered).toContain("OpenAlex");
    expect(answered).not.toContain("Semantic Scholar");
    expect(failed).toContain("Semantic Scholar");
    expect(failed).toContain("arXiv");
    expect(failed).not.toContain("Crossref");
    expect(note).toContain("不完整");
  });

  it("query_degraded：标题疑似出版项（刊名/卷期页码）→ 不判 NOT_FOUND，降为 UNRESOLVED + query_degraded；疑似捏造不成立", async () => {
    const { projectId, service } = await makeStack([entry("R007", 7, { title: VENUE_LIKE_TITLE, authors: ["刘玉杰，窦长红，赵其鲁，李宗民"], year: 2018 })]);
    const result = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
      new ScriptedProvider("semantic-scholar", () => TIMEOUT),
      new ScriptedProvider("arxiv", () => TIMEOUT),
    ]).verifyMetadata(projectId);
    expect(result.byStatus.NOT_FOUND).toBe(0);
    expect(result.byStatus.UNRESOLVED).toBe(1);
    const record = result.records[0]!;
    expect(record.status).toBe("UNRESOLVED");
    expect(record.probableFabrication).toBe(false);
    expect(record.lookupCoverage).toMatchObject({ outcome: "query_degraded", notFoundProviders: 2, erroredProviders: 2 });
    expect(record.lookupCoverage?.note).toContain("查询不充分");
    expect(record.error).toContain("查询不充分");
    // 各来源的回答仍如实保留
    expect(record.attempts.map((a) => a.outcome)).toEqual(["not_found", "not_found", "error", "error"]);
    expect(record.providerError).toBeUndefined();
  });

  it("query_degraded：标题过短 / 无可查字段同样降级（不判 NOT_FOUND）", async () => {
    const { projectId, service } = await makeStack([
      entry("R001", 1, { title: "综述", year: 2018 }),
      entry("R002", 2, { title: "" }),
    ]);
    const result = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
    ]).verifyMetadata(projectId);
    expect(result.byStatus.NOT_FOUND).toBe(0);
    expect(result.byStatus.UNRESOLVED).toBe(2);
    for (const record of result.records) {
      expect(record.lookupCoverage?.outcome).toBe("query_degraded");
      expect(record.probableFabrication).toBe(false);
    }
    // 无标题条目根本不发查询
    expect(result.records[1]!.attempts).toHaveLength(1);
    expect(result.records[1]!.attempts[0]?.provider).toBe("none");
  });

  it("no_answer：全部来源出错 → PROVIDER_ERROR + 覆盖 no_answer + providerError 分类；note 列出失败来源", async () => {
    const { projectId, service } = await makeStack([entry("R001", 1, { title: GOOD_TITLE, year: 2018 })]);
    const result = await service([
      new ScriptedProvider("crossref", () => TIMEOUT),
      new ScriptedProvider("openalex", () => TIMEOUT),
      new ScriptedProvider("semantic-scholar", () => RATE_LIMITED),
      new ScriptedProvider("arxiv", () => TIMEOUT),
    ]).verifyMetadata(projectId);
    expect(result.byStatus.PROVIDER_ERROR).toBe(1);
    const record = result.records[0]!;
    expect(record.probableFabrication).toBe(false);
    expect(record.lookupCoverage).toMatchObject({ outcome: "no_answer", notFoundProviders: 0, erroredProviders: 4 });
    expect(record.providerError?.kind).toBe("rate_limited");
    expect(record.retryNotBefore).toBeDefined();
    const note = record.lookupCoverage?.note ?? "";
    for (const name of ["Crossref", "OpenAlex", "Semantic Scholar", "arXiv"]) {
      expect(note).toContain(name);
    }
  });

  it("显式 arXiv id 未被任何权威源确认（arXiv / S2 失败）→ 不判 NOT_FOUND；arXiv 确认不存在后才 NOT_FOUND", async () => {
    const reference = entry("R014", 14, {
      title: "D2-City: A Large-Scale Dashcam Video Dataset of Diverse Traffic Scenarios",
      authors: ["Zhengping Che", "Guangyu Li"],
      year: 2019,
      arxivId: "1904.01975",
    });
    const { projectId, service } = await makeStack([reference]);
    const unresolved = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
      new ScriptedProvider("semantic-scholar", () => RATE_LIMITED),
      new ScriptedProvider("arxiv", () => TIMEOUT),
    ]).verifyMetadata(projectId);
    expect(unresolved.byStatus.NOT_FOUND).toBe(0);
    expect(unresolved.byStatus.PROVIDER_ERROR).toBe(1);
    const record = unresolved.records[0]!;
    expect(record.lookupCoverage).toMatchObject({ outcome: "partial_no_match", notFoundProviders: 2, erroredProviders: 2 });
    expect(record.lookupCoverage?.note).toContain("arXiv:1904.01975");
    expect(record.error).toContain("1904.01975");

    const confirmed = await service([
      new ScriptedProvider("crossref", () => NOT_FOUND),
      new ScriptedProvider("openalex", () => NOT_FOUND),
      new ScriptedProvider("arxiv", () => NOT_FOUND),
    ]).verifyMetadata(projectId, { force: true });
    expect(confirmed.byStatus.NOT_FOUND).toBe(1);
    expect(confirmed.records[0]!.probableFabrication).toBe(true);
  });

  it("被拒绝的候选（dataset）计入 rejectedProviders，并阻止疑似捏造：标题几乎相同的东西存在，只是不是论文", async () => {
    const reference = entry("R014", 14, {
      title: "D2-City: A Large-Scale Dashcam Video Dataset of Diverse Traffic Scenarios",
      authors: ["Zhengping Che"],
      year: 2019,
    });
    const { projectId, service } = await makeStack([reference]);
    const openalex = new OpenAlexProvider();
    const result = await service(
      [
        new ScriptedProvider("crossref", () => NOT_FOUND),
        openalex,
        new ScriptedProvider("semantic-scholar", () => NOT_FOUND),
        new ScriptedProvider("arxiv", () => NOT_FOUND),
      ],
      { fetchImpl: datasetFetch },
    ).verifyMetadata(projectId);
    expect(result.byStatus.NOT_FOUND).toBe(1);
    const record = result.records[0]!;
    expect(record.probableFabrication).toBe(false);
    expect(record.lookupCoverage).toMatchObject({ outcome: "complete_no_match", notFoundProviders: 4, rejectedProviders: 1 });
    expect(record.lookupCoverage?.note).toContain("OpenAlex");
    expect(record.lookupCoverage?.note).toContain("数据集");
  });
});

/** OpenAlex 标题检索：返回标题几乎相同的数据集记录（W4285797252，公开书目） */
const datasetFetch = (async () =>
  new Response(
    JSON.stringify({
      results: [
        {
          id: "https://openalex.org/W4285797252",
          display_name: "D²-City: A Large-Scale Dashcam Video Dataset of Diverse Traffic Scenarios",
          type: "dataset",
          publication_year: 2022,
          doi: "https://doi.org/10.11922/sciencedb.00603",
          primary_location: { source: { display_name: "Science Data Bank Datasets" } },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as unknown as typeof fetch;

describe("复用 / 限流恢复规则不回归", () => {
  it("NOT_FOUND（完整覆盖）复用；UNRESOLVED（查询不充分）与 PROVIDER_ERROR 不复用、下次重查", async () => {
    const { projectId, service } = await makeStack([
      entry("R001", 1, { title: GOOD_TITLE, year: 2018 }),
      entry("R002", 2, { title: VENUE_LIKE_TITLE, year: 2018 }),
      entry("R003", 3, { title: "ByteTrack: Multi-Object Tracking by Associating Every Detection Box", year: 2022 }),
    ]);
    const crossref = new ScriptedProvider("crossref", (query) => (query.title?.startsWith("ByteTrack") ? TIMEOUT : NOT_FOUND));
    const openalex = new ScriptedProvider("openalex", (query) => (query.title?.startsWith("ByteTrack") ? TIMEOUT : NOT_FOUND));
    const providers = [crossref, openalex];
    const instance = service(providers);
    const first = await instance.verifyMetadata(projectId);
    expect(first.byStatus).toMatchObject({ NOT_FOUND: 1, UNRESOLVED: 1, PROVIDER_ERROR: 1 });
    expect(first.reused).toBe(0);
    const calls = crossref.queries.length + openalex.queries.length;
    const second = await instance.verifyMetadata(projectId);
    // 只有 NOT_FOUND 那条复用；另外两条重查
    expect(second.reused).toBe(1);
    expect(crossref.queries.length + openalex.queries.length).toBeGreaterThan(calls);
  });

  it("限流：预算内补查成功 → VERIFIED（不再带覆盖字段）；超预算 → PROVIDER_ERROR（rate_limited）+ 覆盖 no_answer", async () => {
    const { projectId, service } = await makeStack([entry("R001", 1, { title: GOOD_TITLE, year: 2018 })], { rateLimitRecoveryMs: 5_000 });
    // 首轮 429；恢复 pass 补查（第 2 次调用）命中
    const crossref = new ScriptedProvider("crossref", (query, call) =>
      call === 1
        ? { kind: "error", note: "429", errorKind: "rate_limited", retryAfterMs: 20 }
        : { kind: "match", record: { provider: "crossref", recordId: "x", title: query.title!, year: 2018, retrievedAt: "2026-12-16T00:00:00.000Z" } },
    );
    const instance = service([crossref]);
    const first = await instance.verifyMetadata(projectId);
    // 首轮 429 → PROVIDER_ERROR（rate_limited）；恢复 pass 在同一次 verifyMetadata 内等待后补查成功
    expect(first.byStatus.VERIFIED).toBe(1);
    expect(first.recovery.retried).toBe(1);
    expect(first.recovery.recovered).toBe(1);
    const verified = first.records[0]!;
    expect(verified.lookupCoverage).toBeUndefined();
    expect(verified.providerError).toBeUndefined();

    // 超预算：如实 PROVIDER_ERROR + rate_limited + no_answer 覆盖
    const { projectId: projectId2, service: service2 } = await makeStack(
      [entry("R001", 1, { title: GOOD_TITLE, year: 2018 })],
      { rateLimitRecoveryMs: 1 },
    );
    const slow = new ScriptedProvider("crossref", () => ({ kind: "error", note: "429", errorKind: "rate_limited", retryAfterMs: 60_000 }));
    const overBudget = await service2([slow]).verifyMetadata(projectId2);
    expect(overBudget.byStatus.PROVIDER_ERROR).toBe(1);
    expect(overBudget.recovery.retried).toBe(0);
    const errored = overBudget.records[0]!;
    expect(errored.providerError?.kind).toBe("rate_limited");
    expect(errored.lookupCoverage).toMatchObject({ outcome: "no_answer", notFoundProviders: 0, erroredProviders: 1 });
  });

  it("旧记录（无 lookupCoverage）仍可读取：listMetadataRecords 原样返回", async () => {
    const { projectId, service, store } = await makeStack([entry("R001", 1, { title: GOOD_TITLE, year: 2018 })]);
    const legacy: CitationVerificationRecord = {
      referenceId: "R001",
      status: "NOT_FOUND",
      probableFabrication: true,
      attempts: [{ provider: "crossref", outcome: "not_found" }],
      checkedAt: "2026-01-01T00:00:00.000Z",
      fingerprint: sha256Hex(`[1] ${GOOD_TITLE}`),
    };
    await store.saveRecord(projectId, "metadata", "R001", legacy);
    const records = await service([]).listMetadataRecords(projectId);
    expect(records).toHaveLength(1);
    expect(records[0]!.lookupCoverage).toBeUndefined();
  });
});
