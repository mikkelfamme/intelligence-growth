import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { publishSnapshot } from "../../src/db/facts";
import { campaignPortfolio } from "../../src/server/campaigns";

afterAll(closeDatabase);
const testDB = process.env.APP_MODE === "test" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!testDB)("Kampagnens tilskrevne ROAS", () => {
  it("matcher annonceforbrug og platformsværdi på dage, korn og valuta", async () => {
    const accountId = randomUUID();
    const from = "2026-04-04";
    const to = "2026-04-05";
    const source = "google_ads";
    const common = { source, accountId, sourceTimezone: "Europe/Copenhagen", grain: "campaign" as const, currency: "DKK" };
    const ids = ["matched", "mismatch", "missing-day", "conversion-date", "different-window", "zero-spend", "duplicated-grain", "grants"];
    const media = ids.flatMap((id) => [from, to].map((date, index) => ({
      ...common, date, campaignId: `${id}-${accountId}`, campaignName: id, externalId: `${date}-${id}`,
      spend: id === "zero-spend" ? "0" : index === 0 ? "40" : "60",
      ...(id === "grants" && { funding: "grant" as const, currency: "USD" }),
    })));
    const attribution = media.filter((row) => row.campaignName !== "missing-day" || row.date === from).map((row) => ({
      ...common, date: row.date, campaignId: row.campaignId, externalId: `${row.externalId}:attribution`,
      conversionAction: "google_ads.conversions", dateBasis: row.campaignName === "conversion-date" ? "conversion_date" : "source_segments_date",
      attributionWindow: row.campaignName === "different-window" && row.date === to ? "30d" : "ukendt", quality: "partial" as const,
      count: row.date === from ? "1.1" : "1.5", value: row.date === from ? "90" : "210",
      currency: row.campaignName === "mismatch" ? "SEK" : row.currency,
    }));
    await publishSnapshot(source, { start: from, end: to }, {
      media: [...media, ...media.filter((row) => row.campaignName === "duplicated-grain").map((row) => ({
        ...row, grain: "campaign_segment" as const, device: "MOBILE", externalId: `${row.externalId}-segment`,
      }))],
      attribution: [...attribution, ...attribution.filter((row) => row.campaignId === `duplicated-grain-${accountId}`).map((row) => ({
        ...row, grain: "campaign_segment" as const, externalId: row.externalId.replace(":attribution", "-segment:attribution"),
      }))],
    });
    const { items } = await campaignPortfolio({ from, to, accountId }, "test");
    const byName = new Map(items.map(item => [item.name, item]));
    expect(byName.get("matched")).toMatchObject({ sourceLabel: "Google Ads", funding: "cash", metrics: {
      attributedRoas: "3", attributionDefinition: { action: "google_ads.conversions", window: "ukendt", isPurchase: false },
    } });
    expect(byName.get("duplicated-grain")?.metrics).toMatchObject({ attributedRoas: "3", conversions: "2.6", conversionValue: "300" });
    expect(byName.get("grants")).toMatchObject({ funding: "grant_credit", metrics: { currency: "USD", attributedRoas: "3" } });
    for (const id of ["mismatch", "missing-day", "conversion-date", "different-window", "zero-spend"]) {
      expect(byName.get(id)?.metrics.attributedRoas, id).toBeNull();
    }
  });
});
