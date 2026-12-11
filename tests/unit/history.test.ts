import { describe, expect, it } from "vitest";
import { bigQueryHistory, fillDays, historySource, parseHistoryReply } from "../../src/data/history";

describe("historik", () => {
  it("bruger kun BigQuery, når det er valgt og ikke i demo eller test", () => {
    expect(historySource({ HISTORY_SOURCE: "bigquery" }, "production")).toBe("bigquery");
    expect(historySource({ HISTORY_SOURCE: "bigquery" }, "demo")).toBe("postgres");
    expect(historySource({}, "production")).toBe("postgres");
  });

  it("læser BigQuery-svar og udfylder manglende dage", () => {
    const rows = parseHistoryReply({
      jobComplete: true,
      schema: { fields: ["date", "spend_dkk", "clicks", "impressions", "revenue_dkk", "orders", "revenue_source"].map((name) => ({ name })) },
      rows: [{ f: [{ v: "2026-11-22" }, { v: "1200.5" }, { v: "300" }, { v: "9000" }, { v: "18000" }, { v: "41" }, { v: "ga4" }] }],
    });
    expect(rows[0]).toEqual({ date: "2026-11-22", spend: 1200.5, clicks: 300, impressions: 9000, revenue: 18000, orders: 41, revenueSource: "ga4" });
    const filled = fillDays(rows, "2026-11-21", "2026-11-23");
    expect(filled.map((row) => row.date)).toEqual(["2026-11-21", "2026-11-22", "2026-11-23"]);
    expect(filled[2].revenue).toBeNull();
  });

  it("sender en parameteriseret forespørgsel med lavt byteloft", async () => {
    let body: Record<string, unknown> = {};
    const fetch = (async (_url: URL | string, init: RequestInit = {}) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jobComplete: true, schema: { fields: [{ name: "date" }] }, rows: [] }), { status: 200 });
    }) as typeof globalThis.fetch;
    const rows = await bigQueryHistory("2026-11-01", "2026-11-02", {
      env: { WORKSPACE_BIGQUERY_PROJECT: "demo-marketing-project", WORKSPACE_BIGQUERY_DATASET: "marketing_mart" },
      fetch, accessToken: async () => "fixture-token",
    });
    expect(rows).toHaveLength(2);
    expect(String(body.query)).toContain("`demo-marketing-project.marketing_mart.agg_daily_kpi`");
    expect(String(body.query)).toContain("@from");
    expect(Number(body.maximumBytesBilled)).toBeLessThanOrEqual(50 * 1024 * 1024);
  });

  it("afviser ugyldige tabelnavne", async () => {
    await expect(bigQueryHistory("2026-11-01", "2026-11-02", { env: { HISTORY_TABLE: "x`; drop" }, accessToken: async () => "t" })).rejects.toThrow();
  });
});
