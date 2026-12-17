/**
 * Module D（Quick Review 真实 run 暴露的引用核验缺陷）——身份先行核验回归。
 *
 * 真实案例（公开书目数据，全部 mock，无公网）：
 *   - arXiv:1904.01975（Che et al., D²-City: A Large-Scale Dashcam Video Dataset of
 *     Diverse Traffic Scenarios, 2019）——参考文献带显式 arXiv id，旧 query plan 因为
 *     有标题而从不查它；OpenAlex 标题检索返回标题几乎相同的 *dataset* 记录
 *     （W4285797252，DOI 10.11922/sciencedb.00603，2022）→ 误判 METADATA_MISMATCH(year)。
 *   - DOI 10.1016/j.imavis.2026.106254（Image and Vision Computing 177:106254, 2027，
 *     Online 29 October 2026）——刊期年份与在线发表年份是合法的 online-first 差异。
 *
 * 覆盖：query plan 顺序（DOI → arXiv id → 标题）、来源-步骤适配、显式标识不被标题相似
 * 覆盖、dataset 类型拒绝、arXiv provider 真实 <published> 年份 / <arxiv:doi> / 类型、
 * OpenAlex/Crossref 记录类型、online/issue 年份、预印本↔正式发表容忍、算法版本 v5。
 */

import { describe, expect, it } from "vitest";

import {
  ArxivLookupProvider,
  CrossrefProvider,
  METADATA_VERIFICATION_VERSION,
  OpenAlexProvider,
  SemanticScholarProvider,
  ScholarlyResolver,
  buildQueryPlan,
  pickFromSearch,
  stepAppliesTo,
  type LookupOutcome,
  type QueryStep,
  type ScholarlyProvider,
  type ScholarlyQuery,
} from "../../src/citation/scholarly.js";
import { ScholarlyHttpClient } from "../../src/citation/scholarlyHttp.js";
import { compareFields, compareFieldsDetailed, sameWork } from "../../src/citation/candidateScoring.js";
import type { CanonicalPaperRecord } from "../../src/citation/integrity.js";

const NOW = "2026-12-16T00:00:00.000Z";
const D2CITY_ARXIV_ID = "1904.01975";
/** 参考文献里的写法（无上标、无连字） */
const D2CITY_REF_TITLE = "D2-City: A Large-Scale Dashcam Video Dataset of Diverse Traffic Scenarios";
/** 学术库里的写法 */
const D2CITY_CANONICAL_TITLE = "D²-City: A Large-Scale Dashcam Video Dataset of Diverse Traffic Scenarios";
/** OpenAlex W4285797252：Science Data Bank 的数据集记录（与论文标题几乎相同） */
const D2CITY_DATASET_DOI = "10.11922/sciencedb.00603";

const BUSTRACK_DOI = "10.1016/j.imavis.2026.106254";
const BUSTRACK_CANONICAL_TITLE =
  "BusTrack-RST: A progressive uncertainty suppression framework for online multi-object tracking under camera ego-motion";
/** 参考文献写法：缺 "BusTrack-RST: " 前缀——真实的标题不一致，必须保持 METADATA_MISMATCH */
const BUSTRACK_REF_TITLE =
  "A progressive uncertainty suppression framework for online multi-object tracking under camera ego-motion";

function rec(
  provider: CanonicalPaperRecord["provider"],
  recordId: string,
  overrides: Partial<CanonicalPaperRecord>,
): CanonicalPaperRecord {
  return { provider, recordId, retrievedAt: NOW, ...overrides };
}

const d2cityQuery = (): ScholarlyQuery => ({
  title: D2CITY_REF_TITLE,
  authors: ["Zhengping Che", "Guangyu Li", "Tracy Li"],
  year: 2019,
  arxivId: D2CITY_ARXIV_ID,
});

const d2cityDataset = () =>
  rec("openalex", "W4285797252", {
    title: D2CITY_CANONICAL_TITLE,
    year: 2022,
    doi: D2CITY_DATASET_DOI,
    venue: "Science Data Bank Datasets",
    recordType: "dataset",
  });

// ---- fake fetch ----

type Route = { match: (url: string) => boolean; status?: number; body: string };

function fakeFetch(routes: Route[], seen?: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen?.push(url);
    for (const route of routes) {
      if (route.match(url)) {
        return new Response(route.body, { status: route.status ?? 200, headers: { "content-type": "application/json" } });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function ctxWith(fetchImpl: typeof fetch): { http: ScholarlyHttpClient } {
  return { http: new ScholarlyHttpClient({ fetchImpl, timeoutMs: 1000, maxRetries: 0, sleep: async () => {} }) };
}

/** arXiv Atom 形态（按 arXiv API 响应结构构造；书目字段为公开元数据） */
function arxivFeed(entry: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
${entry}
</feed>`;
}

const D2CITY_ENTRY = `<entry>
  <id>http://arxiv.org/abs/1904.01975v1</id>
  <title>${D2CITY_CANONICAL_TITLE}</title>
  <summary>We present D2-City, a large-scale dashcam video dataset.</summary>
  <author><name>Zhengping Che</name></author>
  <author><name>Guangyu Li</name></author>
  <published>2019-04-03T09:32:12Z</published>
  <updated>2019-04-04T10:00:00Z</updated>
</entry>`;

class ScriptedProvider implements ScholarlyProvider {
  readonly queries: ScholarlyQuery[] = [];
  constructor(
    readonly name: ScholarlyProvider["name"],
    private readonly script: (query: ScholarlyQuery) => LookupOutcome,
  ) {}
  async lookup(query: ScholarlyQuery): Promise<LookupOutcome> {
    this.queries.push(query);
    return this.script(query);
  }
}

// ---- query plan ----

describe("buildQueryPlan：显式标识先行", () => {
  it("有标题时显式 arXiv id 也先查：顺序 DOI → arXiv id → 标题 variants", () => {
    const withArxiv = buildQueryPlan({ title: D2CITY_REF_TITLE, arxivId: D2CITY_ARXIV_ID, year: 2019 });
    expect(withArxiv.map((step) => step.kind)).toEqual(["arxiv", "title"]);
    expect(withArxiv[0]?.query).toEqual({ arxivId: D2CITY_ARXIV_ID, year: 2019 });

    const withBoth = buildQueryPlan({
      title: "ReAct: Synergizing Reasoning and Acting in Language Models",
      doi: "10.48550/arxiv.2210.03629",
      arxivId: "2210.03629",
    });
    expect(withBoth.map((step) => step.kind)).toEqual(["doi", "arxiv", "title"]);
    // 既有行为不变：DOI 先于标题；只有 DOI + 标题时没有 arXiv 步骤
    expect(buildQueryPlan({ doi: "10.1000/x", title: "Some title of a paper" }).map((step) => step.kind)).toEqual(["doi", "title"]);
    expect(buildQueryPlan({ arxivId: "2110.06864" }).map((step) => step.kind)).toEqual(["arxiv"]);
    expect(buildQueryPlan({})).toEqual([]);
  });

  it("标题备选形态（断词位置保留连字符）进入 plan：主标题之后、带原始 authors/year", () => {
    const plan = buildQueryPlan({
      title: "Bytetrack: Multi-object tracking by associating every detection box",
      titleAlternatives: ["Byte-track: Multi-object tracking by associating every detection box"],
      authors: ["Y. Zhang"],
      year: 2022,
    });
    expect(plan.map((step) => step.kind)).toEqual(["title", "title"]);
    expect(plan.map((step) => step.query.title)).toEqual([
      "Bytetrack: Multi-object tracking by associating every detection box",
      "Byte-track: Multi-object tracking by associating every detection box",
    ]);
    expect(plan[1]?.query.authors).toEqual(["Y. Zhang"]);
    expect(plan[1]?.query.year).toBe(2022);
  });

  it("stepAppliesTo：arXiv id 步骤只交给能按 id 查询的来源（arXiv / Semantic Scholar）", () => {
    const arxivStep = buildQueryPlan({ title: "x", arxivId: D2CITY_ARXIV_ID }).find((step) => step.kind === "arxiv") as QueryStep;
    expect(stepAppliesTo("arxiv", arxivStep)).toBe(true);
    expect(stepAppliesTo("semantic-scholar", arxivStep)).toBe(true);
    expect(stepAppliesTo("crossref", arxivStep)).toBe(false);
    expect(stepAppliesTo("openalex", arxivStep)).toBe(false);
    // 内置 provider 显式声明；自定义 / 测试 provider 可按名字之外的能力声明（声明优先）
    expect(stepAppliesTo(new CrossrefProvider(), arxivStep)).toBe(false);
    expect(stepAppliesTo({ name: "crossref", supportsArxivId: true }, arxivStep)).toBe(true);
    expect(stepAppliesTo({ name: "arxiv", supportsArxivId: false }, arxivStep)).toBe(false);
    // 标题步骤人人可查；DOI 步骤 arXiv 只在其 DOI 是 arXiv DOI 时按 id 查
    const titleStep = buildQueryPlan({ title: "x" })[0]!;
    const names: ScholarlyProvider["name"][] = ["crossref", "openalex", "semantic-scholar", "arxiv"];
    expect(names.every((name) => stepAppliesTo(name, titleStep))).toBe(true);
    expect(names.filter((name) => stepAppliesTo(name, buildQueryPlan({ doi: "10.1016/j.imavis.2026.106254" })[0]!))).toEqual([
      "crossref",
      "openalex",
      "semantic-scholar",
    ]);
    expect(stepAppliesTo("arxiv", buildQueryPlan({ doi: "10.48550/arxiv.2210.03629" })[0]!)).toBe(true);
  });
});

// ---- 候选裁决：显式标识 / 类型 ----

describe("pickFromSearch：显式标识不被标题相似覆盖；dataset 不满足论文引用", () => {
  it("【真实案例】标题几乎相同的 dataset 记录，对带显式 arXiv id 的查询不算匹配", () => {
    const outcome = pickFromSearch(d2cityQuery(), [d2cityDataset()]);
    expect(outcome.kind).toBe("not_found");
    if (outcome.kind === "not_found") {
      expect(outcome.rejected).toHaveLength(1);
      expect([...(outcome.rejected?.[0]?.reasons ?? [])].sort()).toEqual(["identity", "type"]);
      expect(outcome.rejected?.[0]?.doi).toBe(D2CITY_DATASET_DOI);
      expect(outcome.rejected?.[0]?.titleSimilarity).toBeGreaterThanOrEqual(0.92);
    }
  });

  it("无显式标识的查询，dataset 候选同样被拒绝（论文引用 ≠ 数据集记录），拒绝原因只记 type", () => {
    const { arxivId: _ignored, ...titleOnly } = d2cityQuery();
    const outcome = pickFromSearch(titleOnly, [d2cityDataset()]);
    expect(outcome.kind).toBe("not_found");
    if (outcome.kind === "not_found") {
      expect(outcome.rejected?.[0]?.reasons).toEqual(["type"]);
    }
  });

  it("数据集引用（referenceKind=dataset）可以匹配 dataset 记录", () => {
    const outcome = pickFromSearch(
      { title: D2CITY_REF_TITLE, authors: ["Zhengping Che"], year: 2019, doi: D2CITY_DATASET_DOI, referenceKind: "dataset" },
      [d2cityDataset()],
    );
    expect(outcome.kind).toBe("mismatch"); // 年份 2019 vs 2022 是真实差异；类型不再拦
    if (outcome.kind === "mismatch") {
      expect(outcome.mismatches.map((m) => m.field)).toEqual(["year"]);
    }
  });

  it("候选未携带查询的显式 arXiv id（且该 id 尚未经权威源确认不存在）→ 不匹配；标题相似度再高也不行", () => {
    const otherWork = rec("openalex", "W1", { title: D2CITY_CANONICAL_TITLE, year: 2019, doi: "10.1000/other-work", recordType: "article" });
    const outcome = pickFromSearch(d2cityQuery(), [otherWork]);
    expect(outcome.kind).toBe("not_found");
    if (outcome.kind === "not_found") {
      expect(outcome.rejected?.[0]?.reasons).toEqual(["identity"]);
      expect(outcome.rejected?.[0]?.titleSimilarity).toBe(1);
    }
    // 候选连任何标识都没有：同样不算
    const bare = rec("semantic-scholar", "s2-bare", { title: D2CITY_CANONICAL_TITLE, year: 2019 });
    expect(pickFromSearch(d2cityQuery(), [bare]).kind).toBe("not_found");
  });

  it("候选携带同一 arXiv id（或该 id 的 arXiv DOI）→ 正常裁决；dataset 记录即使携带同一 id 也不是论文", () => {
    const preprint = rec("arxiv", "1904.01975v1", {
      title: D2CITY_CANONICAL_TITLE,
      arxivId: D2CITY_ARXIV_ID,
      year: 2019,
      recordType: "preprint",
    });
    const viaArxivDoi = rec("semantic-scholar", "s2-1", { title: D2CITY_CANONICAL_TITLE, doi: "10.48550/arxiv.1904.01975", year: 2019 });
    expect(pickFromSearch(d2cityQuery(), [preprint]).kind).toBe("match");
    expect(pickFromSearch(d2cityQuery(), [viaArxivDoi]).kind).toBe("match");
    const datasetWithId = rec("openalex", "W2", { title: D2CITY_CANONICAL_TITLE, arxivId: D2CITY_ARXIV_ID, year: 2019, recordType: "dataset" });
    expect(pickFromSearch(d2cityQuery(), [datasetWithId]).kind).toBe("not_found");
  });

  it("查询带 DOI：候选 DOI 不同 / 缺 DOI 都不算（未确认 DOI 不存在之前）；同一 DOI 照常", () => {
    const query: ScholarlyQuery = { title: "Attention Is All You Need", doi: "10.1000/fake", year: 2017 };
    const other = rec("crossref", "10.1000/other", { title: "Attention Is All You Need", year: 2017, doi: "10.1000/other" });
    const same = rec("crossref", "10.1000/fake", { title: "Attention Is All You Need", year: 2017, doi: "10.1000/fake" });
    expect(pickFromSearch(query, [other]).kind).toBe("not_found");
    expect(pickFromSearch(query, [same]).kind).toBe("match");
  });

  it("DOI 抄错（该库 404）后退回标题检索：标识已在该库确认不存在 → 仍可按标题命中并记 doi mismatch（既有防线不回归）", () => {
    const query: ScholarlyQuery = {
      title: "Simple online and realtime tracking with a deep as- sociation metric",
      authors: ["N. Wojke", "A. Bewley"],
      year: 2017,
      doi: "10.1109/icip.2017.0000000",
    };
    const real = rec("crossref", "10.1109/icip.2017.8296962", {
      title: "Simple online and realtime tracking with a deep association metric",
      authors: ["Nicolai Wojke", "Alex Bewley", "Dietrich Paulus"],
      year: 2017,
      doi: "10.1109/icip.2017.8296962",
      recordType: "article",
    });
    const accepted = pickFromSearch(query, [real], { identifierChecked: true });
    expect(accepted.kind).toBe("mismatch");
    if (accepted.kind === "mismatch") {
      expect(accepted.mismatches.map((m) => m.field)).toEqual(["doi"]);
    }
    expect(pickFromSearch(query, [real]).kind).toBe("not_found");
  });
});

// ---- 端到端（真实 provider + fake fetch）----

describe("ScholarlyResolver：显式 arXiv id 的权威源先于标题检索", () => {
  it("【真实案例】crossref / openalex 按标题只能给出 dataset 或无结果；arXiv 按 id 命中 → match，dataset 不再成为 canonical", async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(
      [
        { match: (url) => url.includes("api.crossref.org"), body: JSON.stringify({ status: "ok", message: { items: [] } }) },
        {
          match: (url) => url.includes("api.openalex.org/works?"),
          body: JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W4285797252",
                display_name: D2CITY_CANONICAL_TITLE,
                type: "dataset",
                publication_year: 2022,
                doi: `https://doi.org/${D2CITY_DATASET_DOI}`,
                primary_location: { source: { display_name: "Science Data Bank Datasets" } },
              },
            ],
          }),
        },
        { match: (url) => url.includes("api.semanticscholar.org"), status: 429, body: "{}" },
        { match: (url) => url.includes("export.arxiv.org/api/query"), body: arxivFeed(D2CITY_ENTRY) },
      ],
      seen,
    );
    const resolver = new ScholarlyResolver({
      providers: [new CrossrefProvider(), new OpenAlexProvider(), new SemanticScholarProvider(), new ArxivLookupProvider()],
      fetchImpl,
      politenessDelayMs: 0,
      maxRetries: 0,
      sleep: async () => {},
    });
    const verdict = await resolver.resolve(d2cityQuery());
    expect(verdict.outcome).toBe("match");
    expect(verdict.canonical?.provider).toBe("arxiv");
    expect(verdict.canonical?.arxivId).toBe(D2CITY_ARXIV_ID);
    expect(verdict.canonical?.year).toBe(2019);
    expect(verdict.canonical?.recordType).toBe("preprint");
    expect(verdict.mismatches).toBeUndefined();
    // 各来源的回答：crossref / openalex 无匹配（openalex 拒绝了 dataset），S2 限流，arXiv 按 id 命中
    expect(verdict.attempts.map((a) => [a.provider, a.outcome])).toEqual([
      ["crossref", "not_found"],
      ["openalex", "not_found"],
      ["semantic-scholar", "error"],
      ["arxiv", "match"],
    ]);
    expect(verdict.attempts[3]?.note).toContain(`arxiv:${D2CITY_ARXIV_ID}`);
    // crossref / openalex 从不收到按 arXiv id 的查询（它们无法回答）；arXiv / S2 只按 id 查
    expect(seen.filter((url) => url.includes("export.arxiv.org")).every((url) => url.includes(`id%3A${D2CITY_ARXIV_ID}`))).toBe(true);
    expect(
      seen.filter((url) => url.includes("api.crossref.org") || url.includes("api.openalex.org")).some((url) => url.includes("1904.01975")),
    ).toBe(false);
    // 检索覆盖：被拒绝的来源单独计数
    expect(verdict.lookup?.rejected).toEqual(["openalex"]);
  });

  it("显式标识没有任何权威源确认（arXiv 超时 + S2 限流），标题检索两源无匹配 → 不判 NOT_FOUND（unresolved）", async () => {
    const crossref = new ScriptedProvider("crossref", () => ({ kind: "not_found" }));
    const openalex = new ScriptedProvider("openalex", () => ({ kind: "not_found" }));
    const s2 = new ScriptedProvider("semantic-scholar", () => ({ kind: "error", note: "semantic-scholar 查询失败：429 限流", errorKind: "rate_limited" }));
    const arxiv = new ScriptedProvider("arxiv", () => ({ kind: "error", note: "arxiv 查询失败：请求超时（8000ms）", errorKind: "timeout" }));
    const verdict = await new ScholarlyResolver({ providers: [crossref, openalex, s2, arxiv] }).resolve(d2cityQuery());
    expect(verdict.outcome).toBe("unresolved");
    expect(verdict.lookup?.identifierChecked).toBe(false);
    expect(verdict.lookup?.notFound).toEqual(["crossref", "openalex"]);
    expect(verdict.lookup?.errored).toEqual(["semantic-scholar", "arxiv"]);

    // 对照：arXiv 权威源确认该 id 不存在（空结果）之后，两源标题无匹配才是 NOT_FOUND
    const arxivEmpty = new ScriptedProvider("arxiv", () => ({ kind: "not_found" }));
    const verdict2 = await new ScholarlyResolver({ providers: [crossref, openalex, arxivEmpty] }).resolve(d2cityQuery());
    expect(verdict2.outcome).toBe("not_found");
    expect(verdict2.lookup?.identifierChecked).toBe(true);
  });

  it("来源不适用某步骤时不记 attempt：arXiv id 查询只由 arXiv / Semantic Scholar 回答", async () => {
    const calls: Array<[string, ScholarlyQuery]> = [];
    const scripted = (name: ScholarlyProvider["name"], outcome: LookupOutcome) =>
      new ScriptedProvider(name, (query) => {
        calls.push([name, query]);
        return outcome;
      });
    const crossref = scripted("crossref", { kind: "not_found" });
    const openalex = scripted("openalex", { kind: "not_found" });
    const s2 = scripted("semantic-scholar", { kind: "error", note: "semantic-scholar 查询失败：http-404" });
    const arxiv = scripted("arxiv", { kind: "not_found" });
    const verdict = await new ScholarlyResolver({ providers: [crossref, openalex, s2, arxiv] }).resolve(d2cityQuery());
    // crossref / openalex 只收到标题步骤（query 对象仍带 arxivId 供裁决，但 step 是 title）
    const nonArxivSteps = calls.filter(([name]) => name === "crossref" || name === "openalex").map(([, query]) => query.title);
    expect(nonArxivSteps.length).toBeGreaterThan(0);
    expect(nonArxivSteps.every((title) => title === D2CITY_REF_TITLE)).toBe(true);
    // arXiv / S2 第一跳是 arXiv id 步骤（无标题）
    expect(calls.find(([name]) => name === "arxiv")?.[1].title).toBeUndefined();
    expect(calls.find(([name]) => name === "semantic-scholar")?.[1].title).toBeUndefined();
    expect(verdict.attempts.map((a) => a.provider)).toEqual(["crossref", "openalex", "semantic-scholar", "arxiv"]);
    expect(verdict.attempts[3]?.note).toContain("arxiv:1904.01975");
    // S2 的 id 查询 404 → 退回标题（标识步骤 404 不终止该来源）
    expect(calls.filter(([name]) => name === "semantic-scholar")).toHaveLength(2);
  });
});

// ---- arXiv provider ----

describe("ArxivLookupProvider：真实 <published> 年份 / <arxiv:doi> / journal-ref / 类型", () => {
  const provider = new ArxivLookupProvider();

  it("按 id 查询：<published> 年份（不再回显查询年份）、作者、recordType=preprint", async () => {
    const outcome = await provider.lookup(d2cityQuery(), ctxWith(fakeFetch([{ match: () => true, body: arxivFeed(D2CITY_ENTRY) }])));
    expect(outcome.kind).toBe("match");
    if (outcome.kind === "match") {
      expect(outcome.record.year).toBe(2019);
      expect(outcome.record.recordType).toBe("preprint");
      expect(outcome.record.arxivId).toBe(D2CITY_ARXIV_ID);
      expect(outcome.record.authors?.slice(0, 2)).toEqual(["Zhengping Che", "Guangyu Li"]);
    }
    // 查询年份写错（2024）：记录年份来自 <published>，如实记 mismatch(year)
    const wrongYear = await provider.lookup(
      { ...d2cityQuery(), year: 2024 },
      ctxWith(fakeFetch([{ match: () => true, body: arxivFeed(D2CITY_ENTRY) }])),
    );
    expect(wrongYear.kind).toBe("mismatch");
    if (wrongYear.kind === "mismatch") {
      expect(wrongYear.mismatches.map((m) => m.field)).toEqual(["year"]);
    }
  });

  it("无 <published> 时回退 <updated>；<arxiv:doi> → doi；<arxiv:journal_ref> → venue", async () => {
    const entry = `<entry>
      <id>http://arxiv.org/abs/2110.06864v3</id>
      <title>ByteTrack: Multi-Object Tracking by Associating Every Detection Box</title>
      <summary>We associate every detection box.</summary>
      <updated>2022-10-03T00:00:00Z</updated>
      <arxiv:doi type="application/x-doi">10.1007/978-3-031-20047-2_1</arxiv:doi>
      <arxiv:journal_ref>Computer Vision – ECCV 2022, LNCS 13682</arxiv:journal_ref>
    </entry>`;
    const outcome = await provider.lookup({ arxivId: "2110.06864" }, ctxWith(fakeFetch([{ match: () => true, body: arxivFeed(entry) }])));
    expect(outcome.kind).toBe("match");
    if (outcome.kind === "match") {
      expect(outcome.record.year).toBe(2022);
      expect(outcome.record.doi).toBe("10.1007/978-3-031-20047-2_1");
      expect(outcome.record.venue).toContain("ECCV 2022");
      expect(outcome.record.recordType).toBe("preprint");
    }
  });

  it("DOI 是 arXiv DOI 时按 id 查询（DOI 步骤对 arXiv 来源可执行）", async () => {
    const seen: string[] = [];
    const outcome = await provider.lookup(
      { doi: "10.48550/arxiv.1904.01975" },
      ctxWith(fakeFetch([{ match: () => true, body: arxivFeed(D2CITY_ENTRY) }], seen)),
    );
    expect(outcome.kind).toBe("match");
    expect(seen[0]).toContain("id%3A1904.01975");
  });

  it("Semantic Scholar：arXiv id 查询走 paper/ARXIV:<id>，候选携带 arXiv id", async () => {
    const seen: string[] = [];
    const body = JSON.stringify({
      paperId: "s2-d2city",
      title: D2CITY_CANONICAL_TITLE,
      authors: [{ name: "Zhengping Che" }, { name: "Guangyu Li" }],
      year: 2019,
      externalIds: { ArXiv: D2CITY_ARXIV_ID, DOI: "10.48550/arxiv.1904.01975" },
      publicationTypes: ["Preprint"],
    });
    const outcome = await new SemanticScholarProvider().lookup(
      { arxivId: D2CITY_ARXIV_ID, year: 2019 },
      ctxWith(fakeFetch([{ match: () => true, body }], seen)),
    );
    expect(seen[0]).toContain(`paper/ARXIV:${D2CITY_ARXIV_ID}`);
    expect(outcome.kind).toBe("match");
    if (outcome.kind === "match") {
      expect(outcome.record.arxivId).toBe(D2CITY_ARXIV_ID);
      expect(outcome.record.recordType).toBe("preprint");
    }
  });
});

// ---- 记录类型 / 身份字段 ----

describe("OpenAlex / Crossref → recordType 与 arXiv 身份", () => {
  async function openalexRecord(item: Record<string, unknown>): Promise<CanonicalPaperRecord | undefined> {
    const outcome = await new OpenAlexProvider().lookup(
      { title: String(item["display_name"]), referenceKind: "dataset" },
      ctxWith(fakeFetch([{ match: () => true, body: JSON.stringify({ results: [item] }) }])),
    );
    return outcome.kind === "match" || outcome.kind === "mismatch" ? outcome.record : undefined;
  }

  async function crossrefRecord(item: Record<string, unknown>): Promise<CanonicalPaperRecord | undefined> {
    const outcome = await new CrossrefProvider().lookup(
      { title: String((item["title"] as string[])[0]), referenceKind: "dataset" },
      ctxWith(fakeFetch([{ match: () => true, body: JSON.stringify({ status: "ok", message: { items: [item] } }) }])),
    );
    return outcome.kind === "match" || outcome.kind === "mismatch" ? outcome.record : undefined;
  }

  it("OpenAlex type → recordType：dataset / preprint / article / other；兜底类型 work 不臆断", async () => {
    const base = { id: "https://openalex.org/W1", display_name: "Some title of a paper", publication_year: 2020 };
    expect((await openalexRecord({ ...base, type: "dataset", doi: "https://doi.org/10.11922/sciencedb.00603" }))?.recordType).toBe("dataset");
    expect((await openalexRecord({ ...base, type: "preprint" }))?.recordType).toBe("preprint");
    expect((await openalexRecord({ ...base, type: "article" }))?.recordType).toBe("article");
    expect((await openalexRecord({ ...base, type: "book-chapter" }))?.recordType).toBe("article");
    expect((await openalexRecord({ ...base, type: "paratext" }))?.recordType).toBe("other");
    expect((await openalexRecord({ ...base, type: "work" }))?.recordType).toBeUndefined();
  });

  it("OpenAlex arXiv 身份：landing_page_url / arXiv DOI → arxivId（标题检索候选也能携带显式标识）", async () => {
    const viaLanding = await openalexRecord({
      id: "https://openalex.org/W2",
      display_name: D2CITY_REF_TITLE,
      publication_year: 2019,
      type: "preprint",
      primary_location: { landing_page_url: "http://arxiv.org/abs/1904.01975v1" },
    });
    expect(viaLanding?.arxivId).toBe(D2CITY_ARXIV_ID);
    const viaDoi = await openalexRecord({
      id: "https://openalex.org/W3",
      display_name: D2CITY_REF_TITLE,
      publication_year: 2019,
      doi: "https://doi.org/10.48550/arxiv.1904.01975",
    });
    expect(viaDoi?.arxivId).toBe(D2CITY_ARXIV_ID);
  });

  it("Crossref type → recordType（dataset / posted-content=preprint / journal-article=article / peer-review=other）；published-online → onlineYear", async () => {
    expect((await crossrefRecord({ DOI: "10.11922/x", title: [BUSTRACK_CANONICAL_TITLE], type: "dataset", issued: { "date-parts": [[2026]] } }))?.recordType).toBe("dataset");
    expect(
      (await crossrefRecord({ DOI: "10.21203/x", title: [BUSTRACK_CANONICAL_TITLE], type: "posted-content", subtype: "preprint", issued: { "date-parts": [[2026]] } }))
        ?.recordType,
    ).toBe("preprint");
    expect(
      (await crossrefRecord({ DOI: "10.1109/x", title: [BUSTRACK_CANONICAL_TITLE], type: "posted-content", issued: { "date-parts": [[2026]] } }))?.recordType,
    ).toBe("preprint");
    expect(
      (await crossrefRecord({ DOI: "10.1109/x", title: [BUSTRACK_CANONICAL_TITLE], type: "journal-article", issued: { "date-parts": [[2026]] } }))?.recordType,
    ).toBe("article");
    expect(
      (await crossrefRecord({ DOI: "10.1000/x", title: [BUSTRACK_CANONICAL_TITLE], type: "peer-review", issued: { "date-parts": [[2026]] } }))?.recordType,
    ).toBe("other");
    const bustrack = await crossrefRecord({
      DOI: BUSTRACK_DOI,
      title: [BUSTRACK_CANONICAL_TITLE],
      type: "journal-article",
      "container-title": "Image and Vision Computing",
      issued: { "date-parts": [[2027, 2]] },
      "published-online": { "date-parts": [[2026, 10, 29]] },
    });
    expect(bustrack?.year).toBe(2027);
    expect(bustrack?.onlineYear).toBe(2026);
  });
});

// ---- 年份：online/issue、预印本↔正式发表 ----

describe("compareFields：版本感知的年份比较", () => {
  const bustrack = rec("crossref", BUSTRACK_DOI, {
    title: BUSTRACK_CANONICAL_TITLE,
    year: 2027,
    doi: BUSTRACK_DOI,
    venue: "Image and Vision Computing",
    recordType: "article",
    onlineYear: 2026,
  });

  it("【真实案例】条目 2027（在线 2026）vs 刊期 2027 / 在线 2026 → 不记年份问题；BusTrack-RST 前缀缺失仍是 title mismatch", () => {
    const query: ScholarlyQuery = { title: BUSTRACK_REF_TITLE, authors: ["Wenjing Gao", "Nan Zou"], year: 2027, onlineYear: 2026 };
    const detail = compareFieldsDetailed(query, bustrack);
    expect(detail.mismatches.map((m) => m.field)).toEqual(["title"]);
    expect(detail.notes).toEqual([]); // 2027 vs 2027：没有任何需要说明的年份差异
    const sameTitle: ScholarlyQuery = { ...query, title: BUSTRACK_CANONICAL_TITLE };
    expect(compareFields(sameTitle, { ...bustrack, year: 2026 })).toEqual([]);
    // 条目只写在线年份 2026 而库给刊期 2027：同样接受（online-first 的另一侧）
    expect(compareFields({ title: BUSTRACK_CANONICAL_TITLE, year: 2026 }, bustrack)).toEqual([]);
    // acceptableYears 显式集合同样生效
    expect(compareFields({ title: BUSTRACK_CANONICAL_TITLE, year: 2027, acceptableYears: [2026, 2027] }, { ...bustrack, year: 2026 })).toEqual([]);
  });

  it("没有任何合理年份关系时仍记 mismatch（不放宽）", () => {
    expect(compareFields({ title: BUSTRACK_CANONICAL_TITLE, year: 2027 }, { ...bustrack, year: 2024, onlineYear: undefined })).toEqual([
      { field: "year", expected: "2027", actual: "2024" },
    ]);
    expect(compareFields({ title: BUSTRACK_CANONICAL_TITLE, year: 2027 }, { ...bustrack, year: 2020, onlineYear: undefined })).toEqual([
      { field: "year", expected: "2027", actual: "2020" },
    ]);
  });

  it("预印本 ↔ 正式发表：年份差 >1 不硬判 mismatch，而是带说明地接受", () => {
    const title = "Simple online and realtime tracking with a deep association metric";
    const journal = rec("crossref", "10.1109/icip.2020.1", {
      title,
      authors: ["Nicolai Wojke", "Alex Bewley"],
      year: 2020,
      doi: "10.1109/icip.2020.1",
      recordType: "article",
    });
    const citesPreprint: ScholarlyQuery = { title, authors: ["N. Wojke"], year: 2017, arxivId: "1703.07402" };
    const forward = compareFieldsDetailed(citesPreprint, journal);
    expect(forward.mismatches).toEqual([]);
    expect(forward.notes.some((note) => note.includes("预印本"))).toBe(true);

    const preprint = rec("arxiv", "1703.07402v2", {
      title,
      authors: ["Nicolai Wojke", "Alex Bewley"],
      year: 2017,
      arxivId: "1703.07402",
      recordType: "preprint",
    });
    const citesJournal: ScholarlyQuery = { title, authors: ["N. Wojke"], year: 2020, doi: "10.1109/icip.2020.1" };
    const backward = compareFieldsDetailed(citesJournal, preprint);
    expect(backward.mismatches).toEqual([]);
    expect(backward.notes.length).toBeGreaterThan(0);
  });

  it("同类版本（正式 vs 正式、预印本 vs 预印本）仍 ±1；预印本侧靠 recordType / arXiv DOI / provider 识别", () => {
    const title = "Simple online and realtime tracking with a deep association metric";
    const journal2017 = rec("crossref", "10.1109/icip.2017.8296962", { title, year: 2017, doi: "10.1109/icip.2017.8296962", recordType: "article" });
    expect(compareFields({ title, year: 2020 }, journal2017)).toEqual([{ field: "year", expected: "2020", actual: "2017" }]);
    const preprint2016 = rec("arxiv", "1703.07402v1", { title, year: 2016, arxivId: "1703.07402", recordType: "preprint" });
    expect(compareFields({ title, year: 2020, arxivId: "1703.07402" }, preprint2016)).toEqual([{ field: "year", expected: "2020", actual: "2016" }]);
    // 标题-only 查询（2020）对预印本候选（2017）：属于版本对 → 容忍
    expect(compareFields({ title, year: 2020 }, rec("arxiv", "1703.07402v2", { ...preprint2016, year: 2017 }))).toEqual([]);
    // 标题-only 查询（2020）对正式版候选（2017）：不是版本对 → mismatch
    expect(compareFields({ title, year: 2020 }, journal2017)).toHaveLength(1);
    // OpenAlex 收录的 arXiv 版本（arXiv DOI、无 recordType）：同为预印本 → 与条目 arXiv id 同类，仍 ±1
    const openalexPreprint = rec("openalex", "W4", { title, year: 2016, doi: "10.48550/arxiv.1703.07402" });
    expect(compareFields({ title, year: 2019, arxivId: "1703.07402" }, openalexPreprint)).toEqual([{ field: "year", expected: "2019", actual: "2016" }]);
  });

  it("sameWork：预印本与正式发表年份差 4 年且一方无作者 → 仍是同一作品（不判 ambiguous）", () => {
    const title = "Simple online and realtime tracking with a deep association metric";
    const preprint = rec("arxiv", "1703.07402v2", { title, year: 2017, recordType: "preprint" });
    const journal = rec("crossref", "10.1109/icip.2020.1", { title, year: 2020, recordType: "article" });
    expect(sameWork(preprint, journal)).toBe(true);
    // 两篇都是正式发表、差 3 年、无作者 → 不是同一作品
    expect(sameWork(rec("crossref", "a", { title, year: 2017 }), rec("crossref", "b", { title, year: 2020 }))).toBe(false);
  });

  it("查询 arXiv id 与候选 arXiv id 不同 → 记 arxivId mismatch（此前不比较）", () => {
    const mismatches = compareFields(
      { title: D2CITY_CANONICAL_TITLE, arxivId: "1904.01975" },
      rec("arxiv", "2001.00001v1", { title: D2CITY_CANONICAL_TITLE, arxivId: "2001.00001", year: 2019 }),
    );
    expect(mismatches.map((m) => m.field)).toEqual(["arxivId"]);
  });
});

describe("算法版本", () => {
  it("METADATA_VERIFICATION_VERSION 升到 v6（缓存记录全部重核验）", () => {
    expect(METADATA_VERIFICATION_VERSION).toMatch(/^v6\.n\d+$/);
  });
});
