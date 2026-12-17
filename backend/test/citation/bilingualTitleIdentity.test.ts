/**
 * 双语题名的书目身份与字段差异（合成书目，全部 mock，不访问公网）。
 *
 * 真实全文审稿暴露：一条中文期刊文献带 DOI，DOI 精确命中，权威源记录的题名是英文
 * （中文期刊常这样著录），引用写的是中文题名。题名相似度 < 0.92 → METADATA_MISMATCH
 * （title）→ 进 mismatchCritical，审稿模型据此写出「题名与数据库不一致」的意见。
 *
 * 这里锁定：实体身份（DOI / 标识命中）与字段核验分开——
 *   - 权威源给出原文题名且与引用一致 → 题名按语言等价接受（VERIFIED）；
 *   - 语种不同但没有等价证据 → 保留题名差异、标注「语言差异（待核验）」：
 *     不算已核验，也不升级成严重引用错误；
 *   - 真实写错的题名（同语种 / 权威源原文题名对不上）、写错的 DOI、类型混淆、
 *     年份 / 作者人数冲突仍然照常报出。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { compareFieldsDetailed, scoreCandidate } from "../../src/citation/candidateScoring.js";
import { CitationIntegrityService } from "../../src/citation/CitationIntegrityService.js";
import { titleScript } from "../../src/citation/titleLanguage.js";
import { CrossrefProvider, pickFromSearch, ScholarlyResolver, type LookupOutcome, type ScholarlyProvider, type ScholarlyQuery } from "../../src/citation/scholarly.js";
import { summarizeSemantic } from "../../src/citation/semanticVerifier.js";
import type { CanonicalPaperRecord, CitationVerificationRecord, ReferenceEntry } from "../../src/citation/integrity.js";
import { describeCitationEntry } from "../../src/paper/ReviewContextBuilder.js";
import type { PaperDocument } from "../../src/paper/types.js";
import { PaperStore } from "../../src/paper/PaperStore.js";
import { ProjectStore } from "../../src/project/ProjectStore.js";
import { citationStatusLabel, ReviewReportExporter, type ReviewExportInput } from "../../src/review/ReviewReportExporter.js";
import { sha256Hex } from "../../src/util/hash.js";

const NOW = "2026-12-17T00:00:00.000Z";
const DOI = "10.1000/synthetic.2020.001";
const EN_TITLE = "Online Entity Linking Based on Neighborhood Aggregation";
const ZH_TITLE = "基于邻域聚合的在线实体链接";
const EN_AUTHORS = ["Yijie Lin", "Changhong Dou", "Qilu Zhao", "Zongmin Li"];
const ZH_AUTHORS = ["林一杰", "窦长红", "赵启刘", "李宗民"];

function canonical(overrides: Partial<CanonicalPaperRecord> = {}): CanonicalPaperRecord {
  return { provider: "crossref", recordId: DOI, title: EN_TITLE, authors: EN_AUTHORS, year: 2020, doi: DOI, retrievedAt: NOW, ...overrides };
}

const ZH_QUERY = { doi: DOI, title: ZH_TITLE, authors: ZH_AUTHORS, year: 2020 };

describe("题名语种识别", () => {
  it("中文 / 英文 / 混排：按是否含汉字归类", () => {
    expect(titleScript(ZH_TITLE)).toBe("han");
    expect(titleScript(EN_TITLE)).toBe("non_han");
    expect(titleScript("基于F1 指标的评估")).toBe("han");
    expect(titleScript("Entity Linking 实体链接")).toBe("han");
    expect(titleScript("2020")).toBe("none");
  });
});

describe("字段比对：题名的语言维度（实体身份 ≠ 字段核验）", () => {
  it("权威源给出原文题名且与引用一致 → 题名按语言等价接受，无字段差异", () => {
    const result = compareFieldsDetailed(ZH_QUERY, canonical({ titleAliases: [ZH_TITLE] }));
    expect(result.mismatches).toEqual([]);
    expect(result.titleLanguage?.kind).toBe("bilingual_verified");
    expect(result.titleLanguage?.cited).toBe("han");
    expect(result.titleLanguage?.canonical).toBe("non_han");
    expect(result.notes.some((note) => note.includes("原文题名"))).toBe(true);
  });

  it("语种不同、权威源没有原文题名 → 保留题名差异并标注「语言差异待核验」（不算已核验）", () => {
    const result = compareFieldsDetailed(ZH_QUERY, canonical());
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]!.field).toBe("title");
    expect(result.mismatches[0]!.kind).toBe("cross_language_unconfirmed");
    expect(result.titleLanguage?.kind).toBe("cross_language_unconfirmed");
  });

  it("权威源给出了原文题名，但与引用题名对不上 → 是实质差异，不是语言差异", () => {
    const result = compareFieldsDetailed(ZH_QUERY, canonical({ titleAliases: ["基于图神经网络的实体链接"] }));
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]!.kind).toBeUndefined();
    expect(result.titleLanguage).toBeUndefined();
  });

  it("同语种的真实写错题名：照常报字段差异（DOI 精确命中也不吞掉）", () => {
    const result = compareFieldsDetailed(
      { doi: DOI, title: "Online Entity Linking Based on Graph Neural Networks", year: 2020 },
      canonical(),
    );
    expect(result.mismatches.map((mismatch) => mismatch.field)).toEqual(["title"]);
    expect(result.mismatches[0]!.kind).toBeUndefined();
  });

  it("中文标点（全角冒号 / 空格）不影响原文题名比对", () => {
    const result = compareFieldsDetailed(
      { doi: "10.1000/synthetic.2020.002", title: "实体链接：一种邻域聚合方法", year: 2020 },
      canonical({ recordId: "10.1000/synthetic.2020.002", doi: "10.1000/synthetic.2020.002", titleAliases: ["实体链接 一种邻域聚合方法"] }),
    );
    expect(result.mismatches).toEqual([]);
    expect(result.titleLanguage?.kind).toBe("bilingual_verified");
  });

  it("语言差异待核验的记录上，年份差异 / 作者人数冲突照常报出", () => {
    const year = compareFieldsDetailed({ ...ZH_QUERY, year: 2015 }, canonical());
    expect(year.mismatches.map((mismatch) => mismatch.field).sort()).toEqual(["title", "year"]);

    const authors = compareFieldsDetailed({ ...ZH_QUERY, authors: ["林一杰", "窦长红", "赵启刘"] }, canonical());
    expect(authors.mismatches.map((mismatch) => mismatch.field)).toEqual(["title", "authors"]);
    expect(authors.mismatches[1]!.note).toContain("作者人数");

    // 作者列表被截断（「等」）时人数不可比 → 不报
    const truncated = compareFieldsDetailed({ ...ZH_QUERY, authors: ["林一杰", "窦长红", "等"] }, canonical());
    expect(truncated.mismatches.map((mismatch) => mismatch.field)).toEqual(["title"]);
  });

  it("在线 / 刊期双年份：原文题名一致 + 刊期年与在线年相差一年 → 已核验", () => {
    const result = compareFieldsDetailed({ ...ZH_QUERY, year: 2021 }, canonical({ titleAliases: [ZH_TITLE], onlineYear: 2020 }));
    expect(result.mismatches).toEqual([]);
  });

  it("候选打分认原文题名：无 DOI 的中文题名条目能按原文题名命中（不做翻译猜测）", () => {
    const hit = scoreCandidate({ title: ZH_TITLE, authors: ZH_AUTHORS, year: 2020 }, canonical({ titleAliases: [ZH_TITLE] }));
    expect(hit.tier).toBe("strong");
    const miss = scoreCandidate({ title: "基于图神经网络的实体链接", year: 2020 }, canonical({ titleAliases: [ZH_TITLE] }));
    expect(miss.tier).toBe("reject");
  });
});

// ---- Crossref 映射与检索裁决（fake fetch）----

function crossrefWork(work: Record<string, unknown>): string {
  return JSON.stringify({ status: "ok", message: { type: "journal-article", ...work } });
}

function fakeFetch(routes: Array<{ match: (url: string) => boolean; status: number; body: string }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    for (const route of routes) {
      if (route.match(url)) {
        return new Response(route.body, { status: route.status, headers: { "content-type": "application/json" } });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const AUTHOR_OBJECTS = EN_AUTHORS.map((name) => {
  const [given, family] = [name.split(" ")[0]!, name.split(" ")[1]!];
  return { given, family };
});

describe("Crossref 原文题名 → 记录别名", () => {
  it("original-title / original-language-title 进入 titleAliases；DOI 精确命中 → match", async () => {
    const resolver = new ScholarlyResolver({
      providers: [new CrossrefProvider()],
      fetchImpl: fakeFetch([
        {
          match: (url) => url.includes("api.crossref.org/works/10.1000"),
          status: 200,
          body: crossrefWork({
            DOI,
            title: [EN_TITLE],
            "original-title": [ZH_TITLE],
            "original-language-title": "基于邻域聚合的在线实体链接",
            author: AUTHOR_OBJECTS,
            issued: { "date-parts": [[2020, 3]] },
          }),
        },
      ]),
      politenessDelayMs: 0,
    });
    const verdict = await resolver.resolve(ZH_QUERY);
    expect(verdict.outcome).toBe("match");
    expect(verdict.canonical?.titleAliases).toEqual([ZH_TITLE]);
  });

  it("没有原文题名 → mismatch（题名语言差异待核验）", async () => {
    const resolver = new ScholarlyResolver({
      providers: [new CrossrefProvider()],
      fetchImpl: fakeFetch([
        {
          match: (url) => url.includes("api.crossref.org/works/10.1000"),
          status: 200,
          body: crossrefWork({ DOI, title: [EN_TITLE], "original-title": [], author: AUTHOR_OBJECTS, issued: { "date-parts": [[2020]] } }),
        },
      ]),
      politenessDelayMs: 0,
    });
    const verdict = await resolver.resolve(ZH_QUERY);
    expect(verdict.outcome).toBe("mismatch");
    expect(verdict.mismatches?.[0]?.kind).toBe("cross_language_unconfirmed");
  });

  it("标题检索：两条结果里只有一条的原文题名与引用一致 → 命中它，不判 ambiguous", async () => {
    const resolver = new ScholarlyResolver({
      providers: [new CrossrefProvider()],
      fetchImpl: fakeFetch([
        {
          match: (url) => url.includes("query.bibliographic"),
          status: 200,
          body: JSON.stringify({
            status: "ok",
            message: {
              items: [
                { DOI: "10.1000/synthetic.2020.009", type: "journal-article", title: ["Relation Extraction with Graph Neural Networks"], "original-title": ["用于关系抽取的图神经网络"], author: AUTHOR_OBJECTS, issued: { "date-parts": [[2020]] } },
                { DOI, type: "journal-article", title: [EN_TITLE], "original-title": [ZH_TITLE], author: AUTHOR_OBJECTS, issued: { "date-parts": [[2020]] } },
              ],
            },
          }),
        },
      ]),
      politenessDelayMs: 0,
    });
    const verdict = await resolver.resolve({ title: ZH_TITLE, authors: ZH_AUTHORS, year: 2020 });
    expect(verdict.outcome).toBe("match");
    expect(verdict.canonical?.doi).toBe(DOI);
  });

  it("数据集记录的原文题名命中也不能满足论文引用（类型闸门不变）", () => {
    const dataset = canonical({
      recordId: "10.1000/synthetic.dataset.1",
      doi: "10.1000/synthetic.dataset.1",
      recordType: "dataset",
      titleAliases: [ZH_TITLE],
    });
    // 检索路径：候选按原文题名本可接受，但 dataset 记录不能满足论文引用 → 拒绝并记录
    expect(scoreCandidate({ title: ZH_TITLE }, dataset).tier).toBe("strong");
    const outcome = pickFromSearch({ title: ZH_TITLE }, [dataset]);
    expect(outcome.kind).toBe("not_found");
    expect(outcome.kind === "not_found" ? outcome.rejected?.map((rejected) => rejected.reasons) : []).toEqual([["type"]]);
    // DOI 直接命中的数据集记录：原文题名一致也不算数，题名差异照常报出（不算语言差异）
    const direct = compareFieldsDetailed({ ...ZH_QUERY, doi: "10.1000/synthetic.dataset.1" }, dataset);
    expect(direct.mismatches.map((mismatch) => mismatch.field)).toEqual(["title"]);
    expect(direct.mismatches[0]!.kind).toBeUndefined();
    expect(direct.titleLanguage).toBeUndefined();
    // 数据集引用（referenceKind = dataset）不受限：原文题名一致 → 已核验
    expect(compareFieldsDetailed({ ...ZH_QUERY, doi: "10.1000/synthetic.dataset.1", referenceKind: "dataset" }, dataset).mismatches).toEqual([]);
  });

  it("DOI 抄错：DOI 查询 404 后退回标题，同语种标题命中并记 doi 差异（既有防线不回归）", async () => {
    const resolver = new ScholarlyResolver({
      providers: [new CrossrefProvider()],
      fetchImpl: fakeFetch([
        {
          match: (url) => url.includes("query.bibliographic"),
          status: 200,
          body: JSON.stringify({ status: "ok", message: { items: [{ DOI, type: "journal-article", title: [EN_TITLE], author: AUTHOR_OBJECTS, issued: { "date-parts": [[2020]] } }] } }),
        },
      ]),
      politenessDelayMs: 0,
    });
    const verdict = await resolver.resolve({ doi: "10.1000/synthetic.wrong.999", title: EN_TITLE, year: 2020 });
    expect(verdict.outcome).toBe("mismatch");
    expect(verdict.mismatches?.map((mismatch) => mismatch.field)).toEqual(["doi"]);
  });
});

describe("候选裁决（pickFromSearch）：反例保留", () => {
  it("两条题名几乎相同的不同作品 → 仍然 ambiguous，不猜", () => {
    const first = canonical({
      recordId: "10.1000/synthetic.a",
      doi: "10.1000/synthetic.a",
      authors: ["Alice One", "Bob Two"],
    });
    const second = canonical({
      recordId: "10.1000/synthetic.b",
      doi: "10.1000/synthetic.b",
      title: "Online Entity Linking Based on Neighborhood Aggregations",
      authors: ["Carol Three", "Dan Four"],
    });
    expect(pickFromSearch({ title: EN_TITLE, year: 2020 }, [first, second]).kind).toBe("ambiguous");
    // 候选各自带原文题名时同理：两条不同 DOI、不同作者的记录都是「原文题名一致」→ 不挑
    const crossA = canonical({ recordId: "10.1000/synthetic.c", doi: "10.1000/synthetic.c", authors: ["Alice One", "Bob Two"], titleAliases: [ZH_TITLE] });
    const crossB = canonical({ recordId: "10.1000/synthetic.d", doi: "10.1000/synthetic.d", authors: ["Carol Three", "Dan Four"], titleAliases: [ZH_TITLE] });
    expect(pickFromSearch({ title: ZH_TITLE, year: 2020 }, [crossA, crossB]).kind).toBe("ambiguous");
  });

  it("同一作品的两条著录（一条英文题名 + 中文原文题名，一条相反）→ 取代表记录，不判 ambiguous", () => {
    const englishTitled = canonical({ recordId: "10.1000/synthetic.e", doi: "10.1000/synthetic.e", titleAliases: [ZH_TITLE] });
    const chineseTitled = canonical({
      recordId: "10.1000/synthetic.f",
      doi: "10.1000/synthetic.f",
      title: ZH_TITLE,
      authors: ZH_AUTHORS,
      titleAliases: [EN_TITLE],
    });
    const outcome = pickFromSearch({ title: ZH_TITLE, year: 2020 }, [englishTitled, chineseTitled]);
    expect(outcome.kind).toBe("match");
    expect(outcome.kind === "match" ? outcome.record.recordId : undefined).toMatch(/^10\.1000\/synthetic\.[ef]$/);
  });
});

// ---- 服务层：记录字段 / Quality Gate 输入 / 展示文案 ----

class ScriptedProvider implements ScholarlyProvider {
  readonly queries: ScholarlyQuery[] = [];
  constructor(
    readonly name: ScholarlyProvider["name"],
    private readonly script: (query: ScholarlyQuery) => LookupOutcome | undefined,
  ) {}
  async lookup(query: ScholarlyQuery): Promise<LookupOutcome> {
    this.queries.push(query);
    return this.script(query) ?? { kind: "not_found" };
  }
}

function entry(referenceId: string, number: number, title: string, doi: string, authors: string[]): ReferenceEntry {
  const rawText = `[${number}] ${authors.join("，")}. ${title}.`;
  return { referenceId, number, rawText, title, authors, year: 2020, doi, page: 1, sectionId: "REF", fingerprint: sha256Hex(rawText) };
}

function documentOf(projectId: string): PaperDocument {
  return {
    schemaVersion: 1,
    projectId,
    documentId: "paper-bilingual",
    originalFileName: "synthetic.pdf",
    bytes: 1,
    sha256: "c".repeat(64),
    parse: { parserId: "test", parsedAt: NOW, durationMs: 1, pageCount: 1, extractionQuality: "good" },
    pages: [{ pageId: "P001", pageNumber: 1, text: "", charCount: 0 }],
    sections: [{ sectionId: "REF", title: "参考文献", level: 1, pageStart: 1, pageEnd: 1, charCount: 0, source: "toc" }],
    chunks: [{ chunkId: "CREF", sequence: 1, pageStart: 1, pageEnd: 1, sectionId: "REF", text: "refs", charCount: 4 }],
    referencesSectionId: "REF",
    ingestedAt: NOW,
  };
}

describe("CitationIntegrityService：双语题名的记录状态与 Gate 输入", () => {
  let root: string;
  let projectId: string;
  let service: CitationIntegrityService;
  const DOI_ALIAS = "10.1000/synthetic.2020.001";
  const DOI_NO_ALIAS = "10.1000/synthetic.2020.002";
  const DOI_CONFLICT = "10.1000/synthetic.2020.003";

  const records = new Map<string, CanonicalPaperRecord>([
    [DOI_ALIAS, canonical({ recordId: DOI_ALIAS, doi: DOI_ALIAS, titleAliases: [ZH_TITLE] })],
    [DOI_NO_ALIAS, canonical({ recordId: DOI_NO_ALIAS, doi: DOI_NO_ALIAS })],
    [DOI_CONFLICT, canonical({ recordId: DOI_CONFLICT, doi: DOI_CONFLICT, titleAliases: ["基于图神经网络的实体链接"] })],
  ]);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("DOI 精确命中 + 原文题名一致 → VERIFIED；无等价证据 → 题名语言差异（待核验）；原文题名对不上 → 实质差异", async () => {
    root = await mkdtemp(join(tmpdir(), "paperteam-bilingual-"));
    const projects = new ProjectStore({ root });
    const store = new PaperStore(projects);
    projectId = (await projects.create("双语题名")).id;
    await store.saveIngest(projectId, documentOf(projectId));
    await store.saveExtraction(projectId, {
      references: [entry("R001", 1, ZH_TITLE, DOI_ALIAS, ZH_AUTHORS), entry("R002", 2, "基于邻域聚合的在线实体链接", DOI_NO_ALIAS, ZH_AUTHORS), entry("R003", 3, "基于邻域聚合的在线实体链接", DOI_CONFLICT, ZH_AUTHORS)],
      callouts: [],
    });
    service = new CitationIntegrityService({
      projects,
      store,
      scholarly: {
        providers: [
          new ScriptedProvider("crossref", (query) => {
            const record = query.doi !== undefined ? records.get(query.doi) : undefined;
            return record === undefined ? undefined : { kind: compareFieldsDetailed(query as never, record).mismatches.length > 0 ? "mismatch" : "match", record, mismatches: compareFieldsDetailed(query as never, record).mismatches };
          }),
        ],
        politenessDelayMs: 0,
      },
    });
    const result = await service.verifyMetadata(projectId);
    const byId = new Map(result.records.map((record) => [record.referenceId, record]));

    const verified = byId.get("R001")!;
    expect(verified.status).toBe("VERIFIED");
    expect(verified.mismatches).toBeUndefined();
    expect(verified.titleLanguage).toMatchObject({ kind: "bilingual_verified", cited: "han", canonical: "non_han" });

    const pending = byId.get("R002")!;
    expect(pending.status).toBe("METADATA_MISMATCH");
    expect(pending.mismatches?.[0]?.kind).toBe("cross_language_unconfirmed");
    expect(pending.titleLanguage?.kind).toBe("cross_language_unconfirmed");

    const conflict = byId.get("R003")!;
    expect(conflict.status).toBe("METADATA_MISMATCH");
    expect(conflict.mismatches?.[0]?.kind).toBeUndefined();
    expect(conflict.titleLanguage).toBeUndefined();
  });

  it("Quality Gate 输入：题名语言差异（待核验）不进 mismatchCritical；实质差异照常计入", async () => {
    const report = await service.integrityReport(projectId);
    expect(report.semantic.gate.mismatchCritical).toBe(1); // R003
    expect(report.semantic.gate.titleLanguagePending).toBe(1); // R002
    // 直接由记录汇总：只有题名语言差异的记录被排除；带年份差异的不排除
    const pendingOnly = summarizeSemantic(
      [{ ...metadataOf("R002"), mismatches: [{ field: "title", kind: "cross_language_unconfirmed" }], titleLanguage: { kind: "cross_language_unconfirmed", cited: "han", canonical: "non_han" } }],
      [],
    );
    expect(pendingOnly.gate.mismatchCritical).toBe(0);
    expect(pendingOnly.gate.titleLanguagePending).toBe(1);
    const withYear = summarizeSemantic(
      [{ ...metadataOf("R002"), mismatches: [{ field: "title", kind: "cross_language_unconfirmed" }, { field: "year", expected: "2015", actual: "2020" }], titleLanguage: { kind: "cross_language_unconfirmed", cited: "han", canonical: "non_han" } }],
      [],
    );
    expect(withYear.gate.mismatchCritical).toBe(1);
    expect(withYear.gate.titleLanguagePending).toBe(0);
    // 旧记录（没有 kind / titleLanguage）的题名差异仍按实质差异计
    const legacy = summarizeSemantic([{ ...metadataOf("R002"), mismatches: [{ field: "title", expected: "a", actual: "b" }] }], []);
    expect(legacy.gate.mismatchCritical).toBe(1);

    function metadataOf(referenceId: string): CitationVerificationRecord {
      return { referenceId, status: "METADATA_MISMATCH", probableFabrication: false, attempts: [], checkedAt: NOW, fingerprint: `fp-${referenceId}` };
    }
  });

  it("展示文案：报告与审稿上下文都写「题名语言差异（待核验）」，不写成字段错误", () => {
    const record: CitationVerificationRecord = {
      referenceId: "R002",
      status: "METADATA_MISMATCH",
      probableFabrication: false,
      canonical: canonical(),
      mismatches: [{ field: "title", expected: ZH_TITLE, actual: EN_TITLE, kind: "cross_language_unconfirmed" }],
      titleLanguage: { kind: "cross_language_unconfirmed", cited: "han", canonical: "non_han" },
      attempts: [{ provider: "crossref", outcome: "mismatch" }],
      checkedAt: NOW,
      fingerprint: "fp-R002",
    };
    expect(citationStatusLabel(record)).toBe("题名语言差异（待核验）");
    const context = describeCitationEntry({
      referenceId: "R002",
      rawText: "[2] 合成条目",
      status: record.status,
      mismatches: record.mismatches,
      titleLanguage: record.titleLanguage,
    });
    expect(context).toContain("题名语言差异");
    expect(context).toContain("待人工核验");
    expect(context).toContain("不构成引用错误");

    const exporter = new ReviewReportExporter();
    const { markdown } = exporter.export({
      report: { round: 1, generatedAt: NOW, paper: { title: "合成稿件" }, review: { sectionsReviewed: 1, sectionsTotal: 1, findingsTotal: 0 }, citationIntegrity: { metadataByStatus: { VERIFIED: 0, METADATA_MISMATCH: 1, AMBIGUOUS: 0, NOT_FOUND: 0, PROVIDER_ERROR: 0, UNRESOLVED: 0 } }, findings: [] },
      project: { title: "合成稿件" },
      document: null,
      references: [{ ...entry("R002", 2, ZH_TITLE, DOI_NO_ALIAS, ZH_AUTHORS) }],
      metadataRecords: [record],
      claims: [],
      calloutCount: 0,
      run: null,
      gate: null,
    } as ReviewExportInput);
    expect(markdown).toContain("题名语言差异（待核验）");
    expect(markdown).toContain("权威源记录为外文题名，未给出原文题名");
  });
});
