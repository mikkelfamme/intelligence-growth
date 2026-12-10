import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { publishSnapshot } from "../../src/db/facts";
import { purchaseJourneys } from "../../src/server/purchase-journeys";

afterAll(closeDatabase);
const testDB = process.env.APP_MODE === "test" && Boolean(process.env.DATABASE_URL);
const from = "2026-02-20";
const to = "2026-02-21";

describe.skipIf(!testDB)("Købsrejser med lagrede webmålinger", () => {
  it("holder websitets dagstal og kampagnedata adskilt og bruger fælles sessionsgrundlag til andelene", async () => {
    const source = `web-${randomUUID()}`;
    const common = { source, accountId: source, currency: "DKK", date: from };
    const utm = { utmSource: "facebook", utmMedium: "cpc", utmCampaign: "foraarskort", product: "membership", market: "DK" };
    await publishSnapshot(source, { start: from, end: to }, {
      business: [from, to].map((date) => ({
        ...common, date, outcomeType: "observed_web", orders: null, scans: null, revenue: null,
        sessions: 1000, observedTransactions: 70, observedRevenue: "31200",
      })),
      webCampaigns: [
        { ...common, ...utm, sessions: 80, checkoutSessions: 20, purchaseSessions: 10, purchases: 13, webRevenue: "1300.40" },
        { ...common, ...utm, date: to, sessions: 120, checkoutSessions: 30, purchaseSessions: 20, purchases: 27, webRevenue: "2700.60" },
        { ...common, ...utm, market: "SE", sessions: 300, checkoutSessions: 0, purchaseSessions: 0, purchases: 0 },
      ],
    });
    const all = await purchaseJourneys({ from, to }, "test");
    expect(all.site.find((item) => item.source === source)).toMatchObject({
      sessions: { value: "2000" }, purchases: { value: "140" }, checkoutSessions: { value: null }, purchaseShare: null,
    });
    const scoped = await purchaseJourneys({ from, to, channel: "Meta", market: "DK", product: "membership" }, "test");
    expect(scoped.site).toEqual([]);
    expect(scoped.campaigns.filter((item) => item.source === source)).toHaveLength(1);
    expect(scoped.campaigns.find((item) => item.source === source)).toMatchObject({
      sessions: { value: "200" }, checkoutSessions: { value: "50" }, purchaseSessions: { value: "30" },
      purchases: { value: "40" }, webRevenue: { value: "4001" }, checkoutShare: "0.25", purchaseShare: "0.15",
    });
  });

  it("viser observerede delsummer ved datagab og skelner mellem nul og ukendt", async () => {
    const source = `web-partial-${randomUUID()}`;
    await publishSnapshot(source, { start: from, end: to }, {
      webCampaigns: [{
        source, accountId: source, date: from, currency: "DKK", utmSource: "tv2_play", utmMedium: "qr",
        utmCampaign: "vinterbilletter", sessions: 100, checkoutSessions: null, purchaseSessions: 0, purchases: 0,
      }],
    }, { coverage: "partial", missingDates: [to] });
    const data = await purchaseJourneys({ from, to, channel: "TV2 Play" }, "test");
    expect(data.campaigns.find((item) => item.source === source)).toMatchObject({
      days: 2, recordedDays: 1, sessions: { value: null, subtotal: "100" }, purchases: { value: null, subtotal: "0" },
      checkoutSessions: { value: null, subtotal: null }, purchaseShare: null,
    });
  });
});
