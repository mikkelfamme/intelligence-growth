import { describe, expect, test } from "vitest";
import type { RecordData } from "../../src/db/store";
import { dateAdd } from "../../src/domain/metrics";
import type { SeoCheckType } from "../../src/domain/seo-checks";
import type { readSearch } from "../../src/db/facts";
import { demoPageCheck } from "../../src/integrations/seo";
import { pageFindings, seoSearchComparison } from "../../src/server/seo-checks";
import { suggestSeoChecks } from "../../src/server/seo-suggestions";

const asOf = "2026-11-24T08:00:00.000Z";
const url = "https://www.akvarium.example/vinteroplevelser";

function row(id: string, kind: string, data: Record<string, unknown>): RecordData {
  return { id, kind, version: 1, data, dataMode: "test", createdAt: asOf, updatedAt: asOf, archivedAt: null };
}

function task(id: string, scheduledDate: string, extras: Record<string, unknown> = {}) {
  return row(id, "seo_check", { name: "Testside", url, taskType: "page_check", status: "done", scheduledDate, ...extras });
}

function analysis(id: string, checkId: string, day: string, type: SeoCheckType, noindex: boolean, extra: Record<string, unknown> = {}) {
  const observedAt = day + "T07:00:00.000Z";
  const http = { ...demoPageCheck(url, observedAt), noindex };
  return row(id, "seo_check_result", { checkId, url, taskType: type, observedAt, http,
    findings: pageFindings(http, type), ...extra });
}

describe("forslag til næste SEO-tjek", () => {
  test("viser det seneste tekniske fund og genbruger en planlagt påmindelse for adressen", () => {
    const check = task("checked", "2026-11-20");
    const planned = task("plan", "2026-11-27", { status: "planned", url: url + "#start" });
    const finding = analysis("noindex", check.id, "2026-11-20", "page_check", true);
    const suggestions = suggestSeoChecks([check, planned], [finding], asOf);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ rule: "technical", priority: "first", suggestedDate: "2026-11-24",
      planned: { id: "plan", date: "2026-11-27" }, observedOn: "2026-11-20" });
    const newer = analysis("new", check.id, "2026-11-23", "page_check", false);
    expect(suggestSeoChecks([check, planned], [newer, finding], asOf)).toEqual([]);
    expect(suggestSeoChecks([task(check.id, "2026-11-20", { url: "https://www.akvarium.example/billetter" })], [finding], asOf)).toEqual([]);
  });

  test("anbefaler genbesøg ud fra sidste gennemførte tjek uden at genbruge et gammelt fund", () => {
    const check = task("old", "2026-07-01");
    const oldAnalysis = analysis("old-noindex", check.id, "2026-08-01", "page_check", true);
    expect(suggestSeoChecks([check], [oldAnalysis], asOf)).toMatchObject([{ rule: "repeat", taskType: "page_check",
      observedOn: "2026-08-01", suggestedDate: "2026-12-01" }]);
    expect(suggestSeoChecks([task("old", "2026-07-01", { completedDate: "2026-11-23" })], [oldAnalysis], asOf)).toEqual([]);
  });

  test("sammenligner sideklik ved forsinkede Google-tal med målinger på alle 56 datoer", () => {
    const prior = "2026-09-26";
    const property = "sc-domain:akvarium.example";
    const facts: Awaited<ReturnType<typeof readSearch>> = Array.from({ length: 56 }, (_, i) => ({
      externalId: String(i), source: "search_console", accountId: property, property, page: url, grain: "page", searchType: "web",
      date: dateAdd(prior, i), sourceTimezone: "America/Los_Angeles", quality: "partial", coverage: "partial", observedAt: asOf,
      query: undefined, snapshotId: undefined, runId: undefined, impressions: 100, clicks: i < 28 ? 8 : 4, position: "5",
    }));
    const check = task("full", "2026-11-23", { taskType: "full_audit" });
    const search = seoSearchComparison(facts, asOf, property);
    expect(search.current).toMatchObject({ to: "2026-11-20", comparable: true, complete: false, clicks: 112 });
    const result = analysis("traffic", check.id, "2026-11-23", "full_audit", false, { search });
    expect(suggestSeoChecks([check], [result], asOf)).toMatchObject([{ rule: "click_drop", taskType: "full_audit", detail: expect.stringContaining("112 klik mod 224") }]);
    const incomplete = seoSearchComparison(facts.filter((_, i) => i !== 36), asOf, property);
    expect(incomplete.current.comparable).toBe(false);
    expect(suggestSeoChecks([check], [analysis("gap", check.id, "2026-11-23", "full_audit", false, { search: incomplete })], asOf)).toEqual([]);
  });
});
