import { describe, expect, it } from "vitest";
import { campaignIdeaBrief, generateCampaignIdeas } from "../../src/domain/campaign-ideas";

const scope = { from: "2026-10-27", to: "2026-11-23", today: "2026-11-24" };
const page = "https://www.akvarium.example/planlaeg-dit-besoeg";
const input = {
  scope, demo: true,
  campaigns: [{
    id: "campaign-1", name: "Dagsbilletter", channel: "google", accountId: "demo-search",
    sourceLabel: "Google Ads", status: "active", tracking: "ads" as const, primary: "conversion",
    data: { product: "day_ticket", market: "DK", source: "google_ads" },
    metrics: { sessions: null, purchases: null, conversions: "5", coverage: "partial", attributionComparable: false,
      attributionDefinition: { isPurchase: true } },
  }],
  search: [{ query: "billigt besøg i akvarium", page, impressions: 320, clicks: 3, isOpportunity: true,
    dataRange: { from: "2026-11-15", to: "2026-11-19" } }],
  pages: [{ id: "plan-1", data: { name: "Jul i haven", campaignStart: "2026-12-01", url: page, channels: ["ads"], product: "day_ticket", market: "DK" } }],
  checks: [{ id: "check-1", data: { name: "Tjek vinterens side", url: page, scheduledDate: "2026-12-02", status: "planned" } }],
};

describe("kampagneidéer", () => {
  it("giver hvert forslag et budskab og viser særskilt, hvilken måling det bygger på", () => {
    const [search, seasonal, paid] = generateCampaignIdeas(input);
    expect(search.keyword).toBe("billigt besøg i akvarium");
    expect(search.evidence).toMatchObject({ source: "Search Console", from: "2026-11-15", to: "2026-11-19", demo: true, partial: true });
    expect(search.evidence.explanation).toContain("320 visninger og 3 klik");
    expect(search.measure).toContain("organiske søgeresultater");
    expect(seasonal.template).toMatchObject({ status: "planned" });
    expect(seasonal.template).not.toHaveProperty("validFrom");
    expect(seasonal.evidence).toMatchObject({ source: "SEO-kalender", from: "2026-12-02" });
    expect(seasonal.seoCheckId).toBe("check-1");
    expect(seasonal.page).toBe(page);
    expect(paid.evidence.explanation).toBe("Google Ads tilskriver 5 køb til Dagsbilletter.");
    expect(paid.template).toMatchObject({ status: "planned", accountId: "demo-search", product: "day_ticket" });
    expect(campaignIdeaBrief(paid)).toContain("Følg annonceklik og tilskrevne køb");
  });

  it("skriver hverken målte køb eller søgetal ind i en idé, når der ikke er et datagrundlag", () => {
    const campaigns = input.campaigns.map((item) => ({ ...item, metrics: { ...item.metrics, attributionDefinition: { isPurchase: false } } }));
    const [idea] = generateCampaignIdeas({ ...input, campaigns, search: [], pages: [], checks: [], demo: false, scope: { ...scope, product: "gift_card" } });
    expect(idea.evidence).toEqual({ source: "Startidé", explanation: "Et konkret budskab, du kan undersøge og tilpasse." });
    expect(idea.template).toMatchObject({ product: "gift_card", status: "planned" });
  });

  it("udelader fremmede sider og søgedata uden dokumenteret sammenhæng med det valgte produkt", () => {
    const [idea] = generateCampaignIdeas({ ...input, pages: [], checks: [], search: [{ ...input.search[0], page: "https://akvarium.example.example.com" }],
      campaigns: [], scope: { ...scope, product: "membership" } });
    expect(idea.evidence.source).toBe("Startidé");
    expect(idea.page).toBeUndefined();
  });

  it("bruger kun målte UTM-kampagner ved UTM/QR, og bruger aldrig historiske planer som aktuelle påmindelser", () => {
    const tracked = { ...input.campaigns[0], id: "tracked", tracking: "utm" as const,
      data: { ...input.campaigns[0].data, utmSource: "tv2", utmMedium: "video", utmCampaign: "jul" },
      metrics: { ...input.campaigns[0].metrics, sessions: "100", purchases: "5" } };
    const ideas = generateCampaignIdeas({ ...input, tracking: "utm", campaigns: [tracked, ...input.campaigns] });
    expect(ideas.map(({ evidence, template }) => [evidence.source, template.tracking])).toEqual([["GA4", "utm"]]);
    expect(generateCampaignIdeas({ ...input, tracking: "utm" })).toEqual([]);
    const withoutChecks = generateCampaignIdeas({ ...input, checks: [] });
    expect(withoutChecks.map(({ evidence }) => evidence.source)).toEqual(["Search Console", "Google Ads"]);
  });
});
