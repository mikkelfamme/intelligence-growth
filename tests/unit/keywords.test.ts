import { describe, expect, it, vi } from "vitest";
import {
  aggregateKeywordFacts, keywordExclusionMatcher, keywordPage, matchesKeyword,
  parseKeywordExclusions, suggestKeywordCandidates,
} from "../../src/domain/keywords";
import { googleAdsKeywordIdeas } from "../../src/integrations/google-ads";
import { syncSearchConsole } from "../../src/integrations/search-console";

describe("søgeord", () => {
  it("samler målinger for samme søgning og side og vægter placering med visninger", () => {
    const page = "https://www.akvarium.example/billetter";
    const input = {
      query: "Akvarium billetter", page, date: "2026-11-03", impressions: 100, clicks: 5, position: "7", snapshotId: "first",
    };
    const result = aggregateKeywordFacts([
      input,
      { ...input, date: "2026-11-04", impressions: 50, clicks: 1, position: "10", snapshotId: "second" },
      { ...input, page: "https://www.akvarium.example/planlaeg-dit-besoeg", impressions: 5, clicks: 4, position: "1" },
    ], "akvarium billet");
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      query: input.query, page, impressions: 150, clicks: 6, ctr: 0.04, position: 8, isOpportunity: true,
      dataRange: { from: "2026-11-03", to: "2026-11-04" }, snapshots: ["first", "second"],
    });
  });

  it("skelner et faktisk nul fra et ukendt søgetal eller manglende placering", () => {
    const inputs = [
      { query: "akvarium dato", date: "2026-11-03", impressions: 40, clicks: null, position: null },
      { query: "akvarium dato", date: "2026-11-04", impressions: 60, clicks: 0, position: "9" },
      { query: "akvarium i sne", date: "2026-11-05", impressions: 25, clicks: 0, position: "10" },
    ];
    const items = aggregateKeywordFacts(inputs);
    expect(items.find(item => item.query === "akvarium dato")).toMatchObject({ impressions: 100, clicks: null, ctr: null, position: null, isOpportunity: false });
    expect(items.find(item => item.query === "akvarium i sne")).toMatchObject({ impressions: 25, clicks: 0, ctr: 0, isOpportunity: true });
    const suggestions = suggestKeywordCandidates("akvarium billetter", ["akvarium billetter pris"]);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.every(item => item.averageMonthlySearches === null && item.text !== "akvarium billetter pris")).toBe(true);
  });

  it("accepterer præcise akvarium.example-sider og genkender søgeemner uden at sende noget eksternt", () => {
    expect(keywordPage("https://www.akvarium.example/billetter#køb")).toBe("https://www.akvarium.example/billetter");
    expect(keywordPage("http://www.akvarium.example")).toBeNull();
    expect(keywordPage("https://www.akvarium.example.example.test/billetter")).toBeNull();
    expect(keywordPage("https://akvarium.example@other.test/")).toBeNull();
    expect(matchesKeyword("Billetter til Akvarium", "akvarium billet")).toBe(true);
    expect(matchesKeyword("Akvarium parkering", "akvarium billet")).toBe(false);
  });

  it("skjuler hele ord og sammenhængende udtryk på tværs af tegn, store bogstaver og Unicode-former", () => {
    const terms = parseKeywordExclusions(" akvarium, DYR; ba\u030ad   tur\nAKVARIUM, !! ");
    expect(terms).toEqual(["akvarium", "DYR", "båd tur"]);
    const hide = keywordExclusionMatcher(terms);
    expect(["AKVARIUM-billetter", "Se dyr i København", "BÅD-tur for børn"].every(hide)).toBe(true);
    expect(["aarskort", "dyrepark", "tur på en båd", "båd på tur"].some(hide)).toBe(false);
    expect(keywordExclusionMatcher(terms, "contains")("Årskort til en dyrepark")).toBe(true);
    expect(keywordExclusionMatcher([])("AKVARIUM og dyr")).toBe(false);
  });

  it("bruger den låste read-only Keyword Planner-metode og lader ukendte tal stå tomme", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      results: [
        { text: "akvarium billetter", keywordIdeaMetrics: { avgMonthlySearches: "230", competition: "MEDIUM" } },
        { text: "akvarium med børn" },
      ],
      nextPageToken: "next",
    }));
    const runtime = { mode: "production" as const, env: { GOOGLE_ADS_DEVELOPER_TOKEN: "test" }, fetch, accessToken: async () => "token" };
    const request = { account: "1234567890", term: "akvarium", page: "https://www.akvarium.example/billetter", market: "DK" as const, language: "da" as const };
    const response = await googleAdsKeywordIdeas({ googleAccounts: [request.account] }, runtime, request);
    expect(response).toEqual({
      items: [
        { text: "akvarium billetter", averageMonthlySearches: 230, competition: "MEDIUM" },
        { text: "akvarium med børn", averageMonthlySearches: null, competition: null },
      ],
      limited: true,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toMatch(/googleads\.googleapis\.com\/v26\/customers\/1234567890:generateKeywordIdeas$/);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      language: "languageConstants/1009", geoTargetConstants: ["geoTargetConstants/2208"],
      keywordPlanNetwork: "GOOGLE_SEARCH", keywordAndUrlSeed: { keywords: ["akvarium"], url: request.page },
    });
    fetch.mockClear();
    await expect(googleAdsKeywordIdeas({ googleAccounts: ["1234567891"] }, runtime, request)).rejects.toMatchObject({ code: "missing_scope" });
    await expect(googleAdsKeywordIdeas({ googleAccounts: [request.account] }, { ...runtime, mode: "demo" }, request)).rejects.toMatchObject({ code: "source_not_configured" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("henter forespørgsler for præcis den valgte side via Search Console", async () => {
    const page = "https://www.akvarium.example/billetter";
    const property = "sc-domain:akvarium.example";
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ siteEntry: [{ siteUrl: property, permissionLevel: "siteFullUser" }] }))
      .mockResolvedValueOnce(Response.json({ rows: [{ keys: ["2026-11-03", "akvarium billetter"], impressions: 100, clicks: 4, position: 7 }] }));
    const reply = await syncSearchConsole({ property }, { from: "2026-11-03", to: "2026-11-03" },
      { mode: "production", fetch, accessToken: async () => "token" }, page);
    expect(fetch).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(fetch.mock.calls[1][1]?.body));
    expect(body).toMatchObject({
      dimensions: ["date", "query"],
      dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "equals", expression: page }] }],
    });
    expect(reply.facts.search).toMatchObject([{ page, grain: "query", query: "akvarium billetter", impressions: 100, clicks: 4, quality: "partial" }]);
  });
});
