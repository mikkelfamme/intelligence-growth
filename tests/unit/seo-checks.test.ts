import { describe, expect, test } from "vitest";
import { readSearch } from "../../src/db/facts";
import { seoCheckSchema } from "../../src/domain/seo-checks";
import { demoPageCheck } from "../../src/integrations/seo";
import { pageFindings, seoSearchComparison } from "../../src/server/seo-checks";

const asOf = "2026-11-24T08:00:00.000Z";
const page = "https://www.akvarium.example/billetter";
const task = { name: "Sidetjek", scheduledDate: "2026-11-24", taskType: "page_check", status: "planned" };

describe("SEO-kalender", () => {
  test("begrænser oprettelse til offentlige HTTPS-adresser på akvarium.example", () => {
    expect(seoCheckSchema.safeParse({ ...task, url: page }).success).toBe(true);
    for (const url of ["https://akvarium.example.invalid/billetter", "http://www.akvarium.example", "https://name:pw@www.akvarium.example", "https://www.akvarium.example:8443", "https://127.0.0.1"]) {
      expect(seoCheckSchema.safeParse({ ...task, url }).success).toBe(false);
    }
    expect(seoCheckSchema.safeParse({ ...task, url: page, scheduledDate: "2026-02-31" }).success).toBe(false);
  });

  test("skelner hurtigt sidetjek fra analyse af metadata og hovedadresse", () => {
    const observation = {
      ...demoPageCheck(page, asOf),
      noindex: true,
      description: null,
      canonical: "https://www.akvarium.example/andet-emne",
    };
    expect(pageFindings(observation, "page_check").map((item) => item.title)).toEqual(["Siden beder søgemaskiner om at udelade den"]);
    expect(pageFindings(observation, "short_audit").map((item) => item.title)).toEqual([
      "Siden beder søgemaskiner om at udelade den",
      "Sidens korte beskrivelse mangler i HTML-kilden",
      "Siden peger på en anden hovedadresse",
    ]);
    expect(pageFindings({ ...observation, httpStatus: 404 }, "full_audit").map((item) => item.title)).toEqual(["Siden kunne ikke åbnes"]);
  });

  test("blander ikke Search Console-ejendomme eller side- og forespørgselsrækker", () => {
    type SearchRow = Awaited<ReturnType<typeof readSearch>>[number];
    const row: SearchRow = {
      source: "search_console", accountId: "sc-domain:akvarium.example", externalId: "1", date: "2026-11-23",
      sourceTimezone: "America/Los_Angeles", quality: "partial", coverage: "partial", observedAt: asOf,
      snapshotId: undefined, runId: undefined, property: "sc-domain:akvarium.example", searchType: "web",
      grain: "page", page, query: undefined, clicks: 30, impressions: 200, position: "5",
    };
    const sample = [
      row,
      { ...row, date: "2026-11-22", clicks: 10, impressions: 100, position: "8" },
      { ...row, date: "2026-10-19", clicks: 50, impressions: 400, position: null },
      { ...row, grain: "query" as const, clicks: 999 },
      { ...row, property: "https://www.akvarium.example/", clicks: 999 },
    ];
    expect(seoSearchComparison(sample, asOf).status).toBe("multiple_properties");
    const comparison = seoSearchComparison(sample, asOf, row.property);
    expect(comparison.current).toMatchObject({ clicks: 40, impressions: 300, days: 2, position: 6, complete: false });
    expect(comparison.previous).toMatchObject({ clicks: 50, position: null });
    expect(seoSearchComparison([], asOf).current.clicks).toBeNull();
  });
});
