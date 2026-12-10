import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { publishSnapshot } from "../../src/db/facts";
import { create } from "../../src/db/store";
import { channelEconomy } from "../../src/server/channel-economy";

afterAll(closeDatabase);

const testDB = process.env.APP_MODE === "test" && Boolean(process.env.DATABASE_URL);
const date = "2026-02-17";
const period = { from: date, to: date };
const range = { start: date, end: date };

describe.skipIf(!testDB)("Økonomi pr. kanal med særskilte datagrundlag", () => {
  it("bevarer N06/N10, særskilte vinduer og en vægtet budgetplan", async () => {
    const media = { source: "google_ads", accountId: "economy-b2c", date, currency: "DKK", channel: "Search" };
    const attribution = { ...media, conversionAction: "ticket_purchase", dateBasis: "interaction", count: "10.5" };
    const grants = { ...media, accountId: "4444444444", currency: "USD" };
    await publishSnapshot("google_ads", range, {
      media: [
        { ...media, spend: "1000" },
        { ...media, campaignId: "one", spend: "600", product: "day_ticket", market: "DK" },
        { ...media, campaignId: "two", spend: "400", product: "membership", market: "DK" },
        { ...grants, campaignId: "grant", spend: "90" },
      ],
      attribution: [
        { ...attribution, attributionWindow: "7d", value: "2500" },
        { ...attribution, attributionWindow: "7d", campaignId: "one", value: "1500" },
        { ...attribution, attributionWindow: "7d", campaignId: "two", value: "1000" },
        { ...attribution, attributionWindow: "1d", value: "800" },
        { ...grants, conversionAction: "ticket_purchase", attributionWindow: "7d", dateBasis: "interaction", count: "3", value: "130" },
      ],
    });
    await publishSnapshot("outdoor", range, {
      media: [{ source: "outdoor", channel: "Outdoor", date, accountId: "excluded", currency: "DKK", spend: "9000" }],
    });
    const parent = await create("budget", { name: "Google-testbudget", from: date, to: "2026-02-18", currency: "DKK", accountId: media.accountId,
      channel: "Search", costType: "media", budget: "3200", weights: { [date]: "1", "2026-02-18": "3" } });
    await create("budget", { name: "Underplan til Google-testbudget", from: date, to: "2026-02-18", currency: "DKK", accountId: media.accountId,
      channel: "Search", costType: "media", product: "day_ticket", parentId: parent.id, budget: "1500" });
    await create("setting", { kind: "campaign_account", name: "B2C test", accountKey: "b2c", accountId: media.accountId });

    const result = await channelEconomy(period, "test");
    expect(result.channels).toHaveLength(2);
    const cash = result.channels.find(row => row.funding === "cash");
    expect(cash).toMatchObject({ channel: "Google Ads", accountLabel: "B2C test", currency: "DKK", spend: { value: "1000", status: "ok" } });
    expect(cash?.attribution).toEqual(expect.arrayContaining([
      expect.objectContaining({ window: "7d", value: expect.objectContaining({ value: "2500" }), conversions: expect.objectContaining({ value: "10.5" }), roas: expect.objectContaining({ value: "2.5", denominator: "1000" }) }),
      expect.objectContaining({ window: "1d", value: expect.objectContaining({ value: "800" }), roas: expect.objectContaining({ value: "0.8", denominator: "1000" }) }),
    ]));
    expect(result.channels.find(row => row.funding === "grant_credit")).toMatchObject({ accountLabel: "Grants", currency: "USD", spend: { value: "90" },
      attribution: [{ value: { value: "130", unit: "USD" }, roas: { value: null, reason: "grant_credit" } }] });
    expect(result.cashTotals).toMatchObject([{ value: "1000", unit: "DKK" }]);
    expect(result.budget.totals).toMatchObject([{ currency: "DKK", planned: "800", variance: "200", plans: [{ id: parent.id }] }]);
    expect(result.highlight).toMatchObject({ type: "plan", id: parent.id });

    const tickets = await channelEconomy({ ...period, channel: "google", product: "day_ticket" }, "test");
    const ticketCash = tickets.channels.find(row => row.funding === "cash");
    expect(ticketCash?.spend.value).toBe("600");
    expect(ticketCash?.attribution).toMatchObject([{ window: "7d", value: { value: "1500" }, roas: { value: "2.5", denominator: "600" } }]);
    expect(tickets.budget.totals).toMatchObject([{ plans: [{ name: "Underplan til Google-testbudget" }] }]);

    await create("budget", { name: "Anden ramme til samme konto", from: date, to: date, currency: "DKK", accountId: media.accountId,
      channel: "Google", costType: "media", budget: "1000" });
    expect((await channelEconomy(period, "test")).budget).toEqual({ totals: [], needsReview: true });
  });

  it("beregner vægtede forholdstal og kræver dokumenteret vindue, datoakse og valuta for ROAS", async () => {
    const dates = ["2026-03-19", "2026-03-20"] as const;
    const range = { start: dates[0], end: dates[1] };
    const account = { source: "meta", accountId: "economy-weighted", currency: "DKK" };
    const outcome = { ...account, conversionAction: "purchase", dateBasis: "interaction", attributionWindow: "7d", count: "2.5" };
    await publishSnapshot("meta", range, {
      media: [
        { ...account, date: dates[0], spend: "100", clicks: 10, impressions: 100 },
        { ...account, date: dates[1], spend: "900", clicks: 30, impressions: 900 },
      ],
      attribution: [
        { ...outcome, date: dates[0], value: "200" },
        { ...outcome, date: dates[1], value: "300" },
        ...dates.map(date => ({ ...outcome, date, attributionWindow: "ukendt", quality: "partial" as const, value: "20" })),
        ...dates.map(date => ({ ...outcome, date, dateBasis: "conversion_date", value: "40" })),
        ...dates.map(date => ({ ...outcome, date, conversionAction: "booking", currency: "USD", value: "80" })),
      ],
    });
    await publishSnapshot("google_ads_b2c_actions", range, {
      attribution: dates.map(date => ({ ...outcome, source: "google_ads_b2c_actions", date, value: "10" })),
    });
    const result = await channelEconomy({ from: range.start, to: range.end }, "test");
    expect(result.channels.map(row => row.source)).toEqual(["meta", "meta"]);
    const cash = result.channels.find(row => row.currency === "DKK");
    expect(cash).toMatchObject({ clicks: { value: "40" }, impressions: { value: "1000" }, ctr: { value: "0.04" }, cpc: { value: "25" } });
    expect(cash?.attribution.find(row => row.window === "7d" && row.dateBasis === "interaction"))
      .toMatchObject({ value: { value: "500" }, conversions: { value: "5" }, roas: { value: "0.5", numerator: "500", denominator: "1000" } });
    expect(cash?.attribution.find(row => row.window === "ukendt")).toMatchObject({
      value: { value: null, observedSubtotal: "40" }, roas: { value: null, reason: "unknown_attribution_window" },
    });
    expect(cash?.attribution.find(row => row.dateBasis === "conversion_date")).toMatchObject({
      value: { value: "80" }, roas: { value: null, reason: "unaligned_reporting_date" },
    });
    expect(result.channels.find(row => row.currency === "USD")).toMatchObject({ spend: { value: null },
      attribution: [{ value: { value: "160", unit: "USD" }, roas: { value: null } }] });
  });

  it("viser særskilt Google Ads B2C Købs-ROAS fra den godkendte købshandling", async () => {
    const date = "2026-03-21";
    const range = { start: date, end: date };
    const account = { accountId: "1111111111", date, currency: "DKK", grain: "account" as const, sourceTimezone: "Europe/Copenhagen" };
    await publishSnapshot("google_ads", range, { media: [{ ...account, source: "google_ads", spend: "200" }] });
    await publishSnapshot("google_ads_b2c_actions", range, {
      attribution: [{ ...account, source: "google_ads_b2c_actions", conversionAction: "google_ads.purchase.5555555555",
        attributionWindow: "30d", dateBasis: "source_segments_date", count: "3", value: "700" }],
    });
    const result = await channelEconomy({ from: date, to: date }, "test");
    expect(result.channels).toMatchObject([{ source: "google_ads", accountId: account.accountId, attribution: [] }]);
    expect(result.purchaseRoas).toMatchObject({ days: 1, periodDays: 1, currency: "DKK",
      roas: { value: "3.5", numerator: "700", denominator: "200" } });
    expect((await channelEconomy({ from: date, to: date, market: "DK" }, "test")).purchaseRoas).toBeNull();

    const later = "2026-03-22";
    const laterRange = { start: later, end: later };
    await publishSnapshot("google_ads", laterRange, { media: [{ ...account, date: later, source: "google_ads", spend: "100" }] });
    await publishSnapshot("google_ads_b2c_actions", laterRange, {
      attribution: [{ ...account, date: later, source: "google_ads_b2c_actions", conversionAction: "google_ads.purchase.5555555555",
        attributionWindow: "ukendt", dateBasis: "source_segments_date", count: "1", value: "250", quality: "partial" }],
    });
    const unknownWindow = await channelEconomy({ from: later, to: later }, "test");
    expect(unknownWindow.purchaseRoas).toMatchObject({ window: "ukendt", days: 1, periodDays: 1,
      roas: { value: null, observedSubtotal: "2.5", status: "partial" } });
    expect((await channelEconomy({ from: date, to: later }, "test")).purchaseRoas).toBeNull();
  });

  it("viser dagsdelsum ved manglende dækning, og holder salg, web samt UTM adskilt", async () => {
    const date = "2026-02-19";
    const range = { start: date, end: date };
    const orders = { source: "ticket_test", accountId: "tickets", currency: "DKK", date, orders: 20, revenue: "4000", scans: null };
    const web = { source: "ga4", accountId: "ga4-test", currency: "DKK", date };
    await publishSnapshot("ticket_test", range, { business: [orders] });
    await publishSnapshot("ga4", range, {
      business: [{ ...web, orders: null, revenue: null, scans: null, observedRevenue: "3500", observedTransactions: 17, outcomeType: "observed_web" }],
      webCampaigns: [{ ...web, utmSource: "tv2_play", utmMedium: "qr", utmCampaign: "fixture-tv", sessions: 32, purchases: 5, webRevenue: "800" }],
    });
    const spend = { source: "meta", accountId: "economy-meta", date, currency: "DKK", spend: "125", channel: "meta" };
    await publishSnapshot("meta", { start: date, end: "2026-02-20" }, { media: [spend] }, { coverage: "partial", missingDates: ["2026-02-20"] });

    const single = await channelEconomy({ from: date, to: date }, "test");
    expect(single.business).toMatchObject({ revenue: { value: "4000" }, orders: { value: "20" } });
    expect(single.web).toMatchObject({ revenue: { value: "3500" }, transactions: { value: "17" } });
    expect(single.utm).toMatchObject([{ utm: { source: "tv2_play", medium: "qr" }, webRevenue: { value: "800" } }]);
    const partial = await channelEconomy({ from: date, to: "2026-02-20", channel: "meta" }, "test");
    expect(partial.channels).toMatchObject([{ accountId: "economy-meta", spend: { value: null, observedSubtotal: "125", status: "partial" } }]);
    expect(partial.cashTotals).toMatchObject([{ value: null, observedSubtotal: "125", status: "partial" }]);
    expect(partial.highlight).toMatchObject({ type: "coverage", label: "Meta" });
    expect(partial.web.revenue).toMatchObject({ value: null, observedSubtotal: null, reason: "unsupported_dimension" });
    expect(partial.utm).toEqual([]);
  });
});
