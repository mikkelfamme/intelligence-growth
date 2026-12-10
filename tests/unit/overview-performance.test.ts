import { describe, expect, it } from "vitest";
import {
  GOOGLE_ADS_B2C_ACCOUNT as accountId, GOOGLE_ADS_B2C_ACTION_SOURCE as actionSource,
  GOOGLE_ADS_B2C_CONVERSION_ACTIONS as actions,
} from "../../src/integrations/source-contract";
import { overviewAdPerformance } from "../../src/server/overview-performance";

const scope = { from: "2026-10-12", to: "2026-10-13" };
const observedAt = "2026-10-14T08:00:00Z";
const sourceTimezone = "Europe/Copenhagen";

function cost(date: string, spend: string, extra: Partial<Parameters<typeof overviewAdPerformance>[0][number]> = {}) {
  return { source: "google_ads", accountId, date, spend, grain: "account" as const, currency: "DKK",
    sourceTimezone, quality: "ok", ...extra };
}

function outcome(date: string, value: string | null, extra: Partial<Parameters<typeof overviewAdPerformance>[1][number]> = {}) {
  return { source: actionSource, accountId, date, value, externalId: date, sourceTimezone,
    quality: "ok" as const, coverage: "complete", observedAt, count: "1", metric: "conversions",
    campaignId: undefined, snapshotId: undefined, runId: undefined,
    dateBasis: "source_segments_date", attributionWindow: "30_dages_klik", grain: "account",
    conversionAction: actions.purchase, currency: "DKK", ...extra };
}

describe("ROAS på overblikket", () => {
  it("bruger købsværdien og summerer omkostninger før division", () => {
    const costs = [cost(scope.from, "100"), cost(scope.to, "300"),
      cost(scope.to, "9999", { grain: "campaign", campaignId: "an-annonce" }),
      cost(scope.to, "9999", { currency: "USD", funding: "grant" })];
    const report = [
      outcome(scope.from, "500"), outcome(scope.to, "600"),
      outcome(scope.to, "9999", { source: "google_ads", conversionAction: "google_ads.conversions" }),
      outcome(scope.to, null, { conversionAction: actions.storeVisits, count: "17.5" }),
    ];
    const data = overviewAdPerformance(costs, report, scope, "development");
    expect(data.roas).toMatchObject({ value: "2.75", numerator: "1100", denominator: "400", coverage: "complete" });
    expect(data.matchedDays).toBe(2);
    expect(data.isPurchase).toBe(true);
    expect(data.trend.get(scope.from)).toBe("5");
    expect(data.trend.get(scope.to)).toBe("2");
    expect(data.storeVisits).toMatchObject({ value: null, observedSubtotal: "17.5", coverage: "partial" });
  });

  it("viser delperioden og bruger kun dage med sammenlignelige tal", () => {
    const costs = [cost(scope.from, "100"), cost(scope.to, "300")];
    const report = [outcome(scope.from, "500", { attributionWindow: "ukendt" }),
      outcome(scope.to, "200", { dateBasis: "conversion_date" })];
    const data = overviewAdPerformance(costs, report, scope, "development");
    expect(data.roas).toMatchObject({ value: null, observedSubtotal: "5", numerator: "500", denominator: "100" });
    expect(data.matchedDays).toBe(1);
    expect(data.trend.has(scope.to)).toBe(false);
    expect(data.storeVisits).toMatchObject({ value: null, coverage: "missing" });
  });

  it("giver nul ved målt købsværdi på nul og ingen ratio ved nul i forbrug", () => {
    const day = { from: scope.from, to: scope.from };
    const reported = [outcome(scope.from, "0", { source: "google_ads", conversionAction: "google_ads.conversions" })];
    const data = overviewAdPerformance([cost(scope.from, "8")], reported, day, "development");
    expect(data.isPurchase).toBe(false);
    expect(data.roas.value).toBe("0");
    const noSpend = overviewAdPerformance([cost(scope.from, "0")], reported, day, "development");
    expect(noSpend.roas).toMatchObject({ value: null, coverage: "missing", reason: "non_positive_spend" });
  });
});
