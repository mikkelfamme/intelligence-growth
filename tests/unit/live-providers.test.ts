import { describe, expect, it } from "vitest";
import { enabledSources, ga4Provider, googleAdsAccounts, googleAdsProvider, liveProviders, localHour, metaProvider, sumHours } from "../../src/data/providers";
import { liveToday } from "../../src/data/live";
import { clearCache } from "../../src/data/cache";

const today = "2026-11-24";
const asOf = "2026-11-24T09:30:00Z"; // kl. 10.30 i København
const accessToken = async () => "fixture-token";

function fakeFetch(handler: (url: string, init: RequestInit) => unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = (async (input: URL | string, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(handler(String(input), init)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("live-kilder", () => {
  it("læser LIVE_SOURCES og arbejdsrummets klokkeslæt", () => {
    expect([...enabledSources({ LIVE_SOURCES: " GA4, meta ," })]).toEqual(["ga4", "meta"]);
    expect(localHour(asOf, "Europe/Copenhagen")).toBe(10);
  });

  it("sammenligner i dag med i går til samme klokkeslæt", () => {
    const rows = [
      { date: "2026-11-23", hour: 8, values: { orders: 3 } },
      { date: "2026-11-23", hour: 9, values: { orders: 4 } },
      { date: "2026-11-23", hour: 10, values: { orders: 50 } },
      { date: today, hour: 8, values: { orders: 2 } },
      { date: today, hour: 10, values: { orders: 1 } },
    ];
    expect(sumHours(rows, today, 10, ["orders"])).toEqual({ orders: { value: 3, comparisonSoFar: 7 } });
    expect(sumHours([], today, 10, ["orders"])).toEqual({ orders: { value: 0, comparisonSoFar: null } });
  });

  it("er slået fra, indtil kilde og nøgler er sat", () => {
    expect(liveProviders({ env: {} }).some((provider) => provider.configured())).toBe(false);
    expect(ga4Provider({ env: { LIVE_SOURCES: "ga4" } }).configured()).toBe(false);
    expect(ga4Provider({ env: { LIVE_SOURCES: "ga4", GA4_PROPERTY_ID: "123456" } }).configured()).toBe(true);
    expect(metaProvider({ env: { LIVE_SOURCES: "meta", META_ACCOUNT_ID: "act_900000001" } }).configured()).toBe(false);
  });

  it("udelader den konto, der er markeret som Grants", () => {
    expect(googleAdsAccounts({ GOOGLE_ADS_ACCOUNT_IDS: "111-111-1111,2222222222,4444444444", WORKSPACE_GOOGLE_ADS_GRANTS_ID: "4444444444" }))
      .toEqual(["1111111111", "2222222222"]);
    expect(googleAdsAccounts({ WORKSPACE_GOOGLE_ADS_B2C_ID: "1111111111", LIVE_EXCLUDED_GOOGLE_ADS_ACCOUNTS: "1111111111" })).toEqual([]);
  });

  it("henter GA4 pr. time og omregner datoformatet", async () => {
    const { fetch, calls } = fakeFetch(() => ({ rows: [
      { dimensionValues: [{ value: "20261123" }, { value: "09" }], metricValues: [{ value: "1000" }, { value: "4" }] },
      { dimensionValues: [{ value: "20261123" }, { value: "15" }], metricValues: [{ value: "9000" }, { value: "30" }] },
      { dimensionValues: [{ value: "20261124" }, { value: "09" }], metricValues: [{ value: "1500.5" }, { value: "5" }] },
    ] }));
    const provider = ga4Provider({ env: { LIVE_SOURCES: "ga4", GA4_PROPERTY_ID: "123456" }, fetch, accessToken });
    expect(await provider.fetch(today, asOf)).toEqual({ revenue: { value: 1500.5, comparisonSoFar: 1000 }, orders: { value: 5, comparisonSoFar: 4 } });
    expect(calls[0].url).toContain("/properties/123456:runReport");
    expect(JSON.parse(String(calls[0].init.body)).dateRanges).toEqual([{ startDate: "2026-11-23", endDate: today }]);
  });

  it("summerer Google Ads på tværs af konti og omregner micros", async () => {
    const { fetch, calls } = fakeFetch(() => ({ results: [
      { segments: { date: today, hour: 8 }, metrics: { costMicros: "2500000", clicks: "10", impressions: "100" } },
      { segments: { date: "2026-11-23", hour: 8 }, metrics: { costMicros: "1000000", clicks: "5", impressions: "50" } },
    ] }));
    const env = { LIVE_SOURCES: "google_ads", GOOGLE_ADS_DEVELOPER_TOKEN: "fixture", GOOGLE_ADS_ACCOUNT_IDS: "1111111111,2222222222" };
    const values = await googleAdsProvider({ env, fetch, accessToken }).fetch(today, asOf);
    expect(values.spend).toEqual({ value: 5, comparisonSoFar: 2 });
    expect(values.clicks).toEqual({ value: 20, comparisonSoFar: 10 });
    expect(calls.map((call) => call.url)).toEqual([
      expect.stringContaining("/customers/1111111111/googleAds:search"),
      expect.stringContaining("/customers/2222222222/googleAds:search"),
    ]);
    expect(JSON.parse(String(calls[0].init.body)).query).toContain("BETWEEN '2026-11-23' AND '2026-11-24'");
  });

  it("læser Metas timefordeling", async () => {
    const { fetch, calls } = fakeFetch(() => ({ data: [
      { date_start: today, hourly_stats_aggregated_by_advertiser_time_zone: "08:00:00 - 08:59:59", spend: "12.5", clicks: "3", impressions: "400" },
      { date_start: "2026-11-23", hourly_stats_aggregated_by_advertiser_time_zone: "11:00:00 - 11:59:59", spend: "99", clicks: "9", impressions: "900" },
    ] }));
    const env = { LIVE_SOURCES: "meta", META_ACCOUNT_ID: "900000001", META_ACCESS_TOKEN: "fixture" };
    const values = await metaProvider({ env, fetch }).fetch(today, asOf);
    expect(values.spend).toEqual({ value: 12.5, comparisonSoFar: 0 });
    expect(calls[0].url).toContain("act_900000001/insights");
  });

  it("lægger kilder sammen og viser delvis status, når én fejler", async () => {
    clearCache();
    const failing = { ...metaProvider({ env: { LIVE_SOURCES: "meta", META_ACCOUNT_ID: "900000001", META_ACCESS_TOKEN: "x" }, fetch: (async () => { throw new Error("nede"); }) as typeof globalThis.fetch }) };
    const { fetch } = fakeFetch(() => ({ results: [{ segments: { date: today, hour: 8 }, metrics: { costMicros: "3000000", clicks: "1", impressions: "1" } }] }));
    const ads = googleAdsProvider({ env: { LIVE_SOURCES: "google_ads", GOOGLE_ADS_DEVELOPER_TOKEN: "x", GOOGLE_ADS_ACCOUNT_IDS: "1111111111" }, fetch, accessToken });
    const result = await liveToday({ mode: "production", today, asOf, reference: {}, providers: [ads, failing] });
    expect(result.status).toBe("partial");
    expect(result.values.spend).toMatchObject({ value: 3, origin: "live", source: "google_ads" });
    expect(result.providers.find((provider) => provider.id === "meta")?.status).toBe("error");
  });
});
