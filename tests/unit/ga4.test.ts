import { describe, expect, it, vi } from "vitest";
import { GA4_READ_SCOPE, syncGa4, verifyGa4 } from "../../src/integrations/ga4";
import type { SourceRuntime } from "../../src/integrations/source-contract";

const propertyId = "1234567";
const range = { from: "2026-11-24", to: "2026-11-25" };
const connection = { ga4PropertyId: propertyId };
const timezone = "Europe/Copenhagen";
const metadata = { currencyCode: "DKK", timeZone: timezone };
const token = "fixture-ga4-access-token";
const manualDimensions = ["date", "sessionManualSource", "sessionManualMedium", "sessionManualCampaignName"];
const dailyMetrics = ["sessions", "totalUsers", "transactions", "purchaseRevenue"];
const utmMetrics = ["sessions", "ecommercePurchases", "purchaseRevenue"];
const shopDimensions = ["date", "hostName"];
const shopMetrics = ["ecommercePurchases", "purchaseRevenue"];
const shopHostname = "shop.akvarium.example";

const row = (dimensions: string[], metrics: (string | undefined)[]) => ({
  dimensionValues: dimensions.map(value => ({ value })), metricValues: metrics.map(value => ({ value })),
});
const dailyRow = (date = "20261124") => row([date], ["109", "102", "5", "600.12999999999998"]);
const utmRow = (date = "20261124", campaign = "Jul_i_Akvariet") => row([date, "partner-QR", "offline", campaign], ["30", "9", "95.183456781"]);
function report(dimensions: string[], metrics: string[], rows: unknown[], extra: Record<string, unknown> = {}) {
  return Response.json({
    dimensionHeaders: dimensions.map(name => ({ name })),
    metricHeaders: metrics.map(name => ({ name, type: name === "purchaseRevenue" ? "TYPE_CURRENCY" : "TYPE_INTEGER" })),
    rowCount: rows.length, rows, metadata, ...extra,
  });
}
function runtime(fetch: typeof globalThis.fetch, env: Record<string, string> = {}): SourceRuntime {
  return { mode: "production", fetch, env, accessToken: vi.fn(async () => token), now: () => new Date("2026-11-26T08:00:00Z") };
}

describe("GA4 Data API v1beta reporting", () => {
  it("verifies the selected property with a single read-only query and trusts the property report's currency and timezone", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(report(["date"], dailyMetrics, [dailyRow()]));
    const environment = runtime(fetch, { GA4_QUOTA_PROJECT_ID: "fixture-reporting-project" });
    await expect(verifyGa4(connection, environment)).resolves.toEqual({ propertyId, timezone, currency: "DKK", utmOnly: false });
    expect(environment.accessToken).toHaveBeenCalledExactlyOnceWith(GA4_READ_SCOPE);
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toBe(`https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`);
    expect(options).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "x-goog-user-project": "fixture-reporting-project" } });
    expect(JSON.parse(String(options?.body))).toMatchObject({
      dateRanges: [{ startDate: "yesterday", endDate: "yesterday" }], limit: "1", returnPropertyQuota: true,
      dimensionFilter: { filter: { fieldName: "platform", stringFilter: { matchType: "EXACT", value: "web" } } },
    });
  });

  it("stores recorded web outcomes and manual UTM outcomes separately, leaving ticket and session-step fields unset", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(["date"], dailyMetrics, [dailyRow(), dailyRow("20261125")]))
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(), utmRow("20261125")]));
    const environment = runtime(fetch);
    const { facts, warnings } = await syncGa4(connection, range, environment);
    expect(warnings).toEqual([]);
    expect(environment.accessToken).toHaveBeenCalledExactlyOnceWith(GA4_READ_SCOPE);
    expect(facts.business).toHaveLength(2);
    expect(facts.business[0]).toMatchObject({
      source: "ga4", accountId: propertyId, date: range.from, sourceTimezone: timezone, currency: "DKK", quality: "ok",
      sessions: 109, users: 102, observedTransactions: 5, observedRevenue: "600.13", outcomeType: "observed_web", orders: null, scans: null, revenue: null,
    });
    expect(facts.webCampaigns).toHaveLength(2);
    expect(facts.webCampaigns[0]).toMatchObject({
      date: range.from, source: "ga4", utmSource: "partner-QR", utmMedium: "offline", utmCampaign: "Jul_i_Akvariet",
      sessions: 30, purchases: 9, webRevenue: "95.18345678", currency: "DKK", quality: "ok",
    });
    expect(facts.webCampaigns[0]).not.toHaveProperty("checkoutSessions");
    expect(facts.webCampaigns[0]).not.toHaveProperty("purchaseSessions");
    expect(facts.attribution).toEqual([]);
    const utmQuery = JSON.parse(String(fetch.mock.calls[1][1]?.body));
    expect(utmQuery.dimensions).toEqual(manualDimensions.map(name => ({ name })));
    expect(utmQuery.metrics).toEqual(utmMetrics.map(name => ({ name })));
    expect(utmQuery.dateRanges).toEqual([{ startDate: range.from, endDate: range.to }]);
    expect(utmQuery.orderBys).toEqual(manualDimensions.map(dimensionName => ({ dimension: { dimensionName } })));
  });

  it("pages a UTM-only read without duplicating property totals", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow()], { rowCount: 2 }))
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow("20261125")], { rowCount: 2 }));
    const { facts, warnings } = await syncGa4({ ...connection, ga4UtmOnly: true }, range, runtime(fetch));
    expect(facts.business).toEqual([]);
    expect(facts.webCampaigns.map(fact => fact.date)).toEqual([range.from, range.to]);
    expect(warnings).toEqual([]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).offset)).toEqual(["0", "1"]);
  });

  it("preserves UTM-only mode and stores webshop purchases for an exact hostname under a separate source", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(), utmRow("20261125")]))
      .mockResolvedValueOnce(report(shopDimensions, shopMetrics, [
        row(["20261124", shopHostname], ["12", "1250.5"]), row(["20261125", shopHostname], ["0", "0"]),
      ]));
    const { facts, warnings } = await syncGa4({ ...connection, ga4UtmOnly: true, ga4ShopHostname: shopHostname }, range, runtime(fetch));
    expect(warnings).toEqual([]);
    expect(facts.webCampaigns).toHaveLength(2);
    expect(facts.business).toEqual([
      expect.objectContaining({
        source: "ga4_shop", accountId: propertyId, date: range.from, sourceTimezone: timezone, currency: "DKK", quality: "ok",
        externalId: JSON.stringify(["ga4_shop", propertyId, shopHostname, range.from]),
        observedTransactions: 12, observedRevenue: "1250.5", outcomeType: "observed_web", orders: null, scans: null, revenue: null,
      }),
      expect.objectContaining({ source: "ga4_shop", date: range.to, observedTransactions: 0, observedRevenue: "0" }),
    ]);
    const shopQuery = JSON.parse(String(fetch.mock.calls[1][1]?.body));
    expect(shopQuery).toMatchObject({
      dimensions: shopDimensions.map(name => ({ name })), metrics: shopMetrics.map(name => ({ name })),
      dateRanges: [{ startDate: range.from, endDate: range.to }],
      dimensionFilter: { filter: { fieldName: "hostName", stringFilter: { matchType: "EXACT", value: shopHostname, caseSensitive: true } } },
    });
  });

  it("retains property and UTM results if the optional shop report fails validation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(["date"], dailyMetrics, [dailyRow(), dailyRow("20261125")]))
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(), utmRow("20261125")]))
      .mockResolvedValueOnce(report(shopDimensions, shopMetrics, [
        row(["20261124", shopHostname], ["12", "1250.5"]), row(["20261125", "akvarium.example"], ["9", "20"]),
      ]));
    const { facts, warnings } = await syncGa4({ ...connection, ga4ShopHostname: shopHostname }, range, runtime(fetch));
    expect(facts.business.map(fact => fact.source)).toEqual(["ga4", "ga4"]);
    expect(facts.webCampaigns).toHaveLength(2);
    expect(warnings).toEqual([expect.stringContaining("GA4.shop_hostname")]);
  });

  it("does not report missing or withheld webshop revenue as zero", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(), utmRow("20261125")]))
      .mockResolvedValueOnce(report(shopDimensions, shopMetrics, [row(["20261124", shopHostname], ["12", "0"])], {
        metadata: { ...metadata, schemaRestrictionResponse: { activeMetricRestrictions: [{ metricName: "purchaseRevenue" }] } },
      }));
    const { facts, warnings } = await syncGa4({ ...connection, ga4UtmOnly: true, ga4ShopHostname: shopHostname }, range, runtime(fetch));
    expect(facts.business).toEqual([expect.objectContaining({ quality: "partial", observedTransactions: 12, observedRevenue: null })]);
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("læseadgangen"), expect.stringContaining("1 af 2"), expect.stringContaining("mangler køb eller omsætning"),
    ]));
  });

  it("omits placeholder tags and masks restricted metrics even if the provider supplies a zero", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(report(manualDimensions, utmMetrics, [
      row(["20261124", "partner-QR", "offline", "Winter"], ["0", undefined, "0"]),
      utmRow("20261125", "(not set)"),
    ], { metadata: { ...metadata, dataLossFromOtherRow: true, samplingMetadatas: [{}],
      schemaRestrictionResponse: { activeMetricRestrictions: [{ metricName: "purchaseRevenue" }] } } }));
    const { facts, warnings } = await syncGa4({ ...connection, ga4UtmOnly: true }, range, runtime(fetch));
    expect(facts.webCampaigns).toEqual([expect.objectContaining({ quality: "partial", sessions: 0, purchases: null, webRevenue: null })]);
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("stikprøve"), expect.stringContaining("(other)"), expect.stringContaining("læseadgangen"),
      expect.stringContaining("1 af 2"), expect.stringContaining("UTM-tags blev udeladt"),
    ]));
  });

  it("flags current-day rows using the property timezone", async () => {
    const date = "20261126";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(date)]));
    const { facts, warnings } = await syncGa4({ ...connection, ga4UtmOnly: true }, { from: "2026-11-26", to: "2026-11-26" }, {
      ...runtime(fetch), now: () => new Date("2026-11-25T23:30:00Z"),
    });
    expect(facts.webCampaigns[0]?.quality).toBe("partial");
    expect(warnings).toEqual([expect.stringContaining("foreløbige")]);
  });

  it("rejects a stalled report, duplicate UTM grain and changed response headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [], { rowCount: 1 }))
      .mockResolvedValueOnce(report(manualDimensions, utmMetrics, [utmRow(), utmRow()]))
      .mockResolvedValueOnce(report(["date", "sessionSource", "sessionMedium", "sessionCampaignName"], utmMetrics, [utmRow()]));
    const config = { ...connection, ga4UtmOnly: true };
    await expect(syncGa4(config, range, runtime(fetch))).rejects.toMatchObject({ code: "incomplete_source", retryable: true });
    await expect(syncGa4(config, range, runtime(fetch))).rejects.toMatchObject({ code: "schema_changed" });
    await expect(syncGa4(config, range, runtime(fetch))).rejects.toMatchObject({ code: "schema_changed" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("stops before another call when the property-project token reserve is nearly exhausted", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(report(["date"], dailyMetrics, [dailyRow()], {
      propertyQuota: { tokensPerDay: { remaining: 299 }, tokensPerProjectPerHour: { remaining: 2 } },
    }));
    await expect(syncGa4(connection, range, runtime(fetch))).rejects.toMatchObject({ code: "rate_limited", retryable: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("requires an explicitly configured property and sanitizes provider access errors", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(`Private upstream data ${token}`, { status: 403 }));
    await expect(verifyGa4({}, runtime(fetch))).rejects.toMatchObject({ code: "source_not_configured" });
    await expect(verifyGa4(connection, runtime(fetch))).rejects.toMatchObject({ code: "missing_scope", message: expect.not.stringContaining(token) });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
