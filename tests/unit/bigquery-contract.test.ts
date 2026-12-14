import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_MAPPINGS, discoverBigQueryCoverage, syncBigQuery } from "../../src/integrations/bigquery";

// Opdigtede svar med samme opbygning som BigQuery v2 (jobs.query og jobs.getQueryResults),
// inklusive felter appen ikke bruger (kind, queryId, cacheHit, totalSlotMs, creationTime …).
const config = {
  project: "akvariet-demo", dataset: "reporting_views", region: "EU", property: "sc-domain:akvarium.example",
  maxBytesPerQuery: 20_000_000, dailyBytesLimit: 80_000_000,
  mappings: WORKSPACE_MAPPINGS.filter(({ role }) => role === "gsc_site"),
};
const searchFields = [
  { name: "date", type: "DATE", mode: "NULLABLE" }, { name: "site_url", type: "STRING", mode: "NULLABLE" },
  { name: "search_type", type: "STRING", mode: "NULLABLE" }, { name: "impressions", type: "INTEGER", mode: "NULLABLE" },
  { name: "clicks", type: "INTEGER", mode: "NULLABLE" }, { name: "average_position", type: "FLOAT", mode: "NULLABLE" },
];
const bounds = [{ name: "first_date", type: "DATE", mode: "NULLABLE" }, { name: "last_date", type: "DATE", mode: "NULLABLE" }];
const table = { kind: "bigquery#table", id: "akvariet-demo:reporting_views.gsc_daily", type: "VIEW", location: "EU",
  schema: { fields: searchFields.map(field => ({ ...field, description: "opdigtet" })) }, view: { query: "SELECT 1", useLegacySql: false } };

const dryRun = (fields: unknown[], extra: Record<string, unknown> = {}) => ({
  kind: "bigquery#queryResponse", schema: { fields }, totalBytesProcessed: "896", totalBytesBilled: "0",
  jobComplete: true, cacheHit: false, ...extra,
});
const result = (fields: unknown[], rows: unknown[][], extra: Record<string, unknown> = {}) => ({
  kind: "bigquery#queryResponse", schema: { fields }, totalRows: String(rows.length),
  rows: rows.map(row => ({ f: row.map(v => ({ v })) })), totalBytesProcessed: "896", totalBytesBilled: "10485760",
  jobComplete: true, cacheHit: false, queryId: "opdigtet-query-id", totalSlotMs: "5685", creationTime: "1765000000000",
  startTime: "1765000000001", endTime: "1765000000900", location: "EU", ...extra,
});

function transport(answer: (request: { dryRun?: boolean; query: string }, url: URL) => unknown) {
  return vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/tables/")) return Response.json(table);
    return Response.json(answer(init?.body ? JSON.parse(String(init.body)) : { query: "" }, url));
  });
}
const runtime = (fetch: typeof globalThis.fetch) => ({
  fetch, accessToken: async () => "fixture-token", reserveBigQueryBytes: async () => async () => undefined,
});

afterEach(() => vi.restoreAllMocks());

describe("BigQuery-kontrakten mod rigtige svarformer", () => {
  it.each([
    ["uden job-id (dry run)", { jobReference: { projectId: "akvariet-demo", location: "EU" } }],
    ["med tomt job-id (dry run)", { jobReference: { projectId: "akvariet-demo", jobId: "", location: "EU" } }],
  ])("godtager et dry run %s og et svar uden job (JOB_CREATION_OPTIONAL)", async (_, reference) => {
    const fetch = transport(request => request.dryRun ? dryRun(bounds, reference) : result(bounds, [["2024-08-25", "2026-12-13"]]));
    await expect(discoverBigQueryCoverage(config, runtime(fetch))).resolves.toMatchObject({
      gsc_daily: { from: "2024-08-25", to: "2026-12-13", status: "available" },
    });
  });

  it("henter resultatet, når jobbet ikke er færdigt i første svar", async () => {
    const fetch = transport((request, url) => {
      if (request.dryRun) return dryRun(bounds, { jobReference: { projectId: "akvariet-demo", location: "EU" } });
      if (url.pathname.endsWith("/queries")) return { kind: "bigquery#queryResponse", jobComplete: false,
        jobReference: { projectId: "akvariet-demo", jobId: "job_opdigtet", location: "EU" }, jobCreationReason: { code: "REQUESTED" } };
      expect(url.pathname).toContain("/queries/job_opdigtet");
      return { ...result(bounds, [["2025-01-01", "2026-12-13"]]), kind: "bigquery#getQueryResultsResponse", etag: "opdigtet",
        jobReference: { projectId: "akvariet-demo", jobId: "job_opdigtet", location: "EU" } };
    });
    await expect(discoverBigQueryCoverage(config, runtime(fetch))).resolves.toMatchObject({ gsc_daily: { from: "2025-01-01", status: "available" } });
  });

  it("godtager et tomt pageToken som sidste side", async () => {
    const fetch = transport(request => request.dryRun ? dryRun(searchFields)
      : result(searchFields, [["2026-12-01", "sc-domain:akvarium.example", "WEB", "100", "10", "4.5"]], { pageToken: "" }));
    const synced = await syncBigQuery(config, { from: "2026-12-01", to: "2026-12-01" }, runtime(fetch));
    expect(synced.facts.search).toHaveLength(1);
  });

  it("afviser et reelt kontraktbrud og logger sti og type, men aldrig værdier", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = transport(request => request.dryRun ? dryRun(searchFields) : {
      ...result(searchFields, []), totalRows: 1, rows: [{ f: { v: "HEMMELIG-VÆRDI" } }],
    });
    const failure = syncBigQuery(config, { from: "2026-12-01", to: "2026-12-01" }, runtime(fetch));
    await expect(failure).rejects.toMatchObject({ code: "schema_changed" });
    await expect(failure).rejects.toThrow(/BigQuery\.results\. Afvigelse: (totalRows|rows\.0\.f): invalid_type/);
    const logged = warn.mock.calls.map(([line]) => String(line)).find(line => line.includes("source_contract_violation"));
    expect(logged).toBeDefined();
    const entry = JSON.parse(logged!);
    expect(entry).toMatchObject({ source: "bigquery", contract: "BigQuery.results", step: "query", jobComplete: true });
    expect(entry.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "rows.0.f", code: "invalid_type", expected: "array", received: "object" }),
      expect.objectContaining({ path: "totalRows", code: "invalid_type", expected: "string", received: "number" }),
    ]));
    expect(entry.keys).toContain("rows");
    expect(logged).not.toContain("HEMMELIG");
  });

  it("afviser et færdigt job uden kolonner", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = transport(request => request.dryRun ? dryRun(bounds) : { ...result(bounds, []), schema: {}, totalRows: "0", rows: undefined });
    await expect(discoverBigQueryCoverage(config, runtime(fetch))).rejects.toThrow(/BigQuery\.schema\. Afvigelse: schema\.fields: too_small/);
  });

  it("logger afvigelser i tabelbeskrivelsen", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ...table, schema: { fields: "ikke en liste" } }));
    await expect(discoverBigQueryCoverage(config, runtime(fetch))).rejects.toThrow(/BigQuery\.gsc_daily\. Afvigelse: schema\.fields: invalid_type/);
    const entry = JSON.parse(String(warn.mock.calls[0][0]));
    expect(entry).toMatchObject({ step: "table_metadata", table: "gsc_daily", issues: [{ path: "schema.fields", received: "string" }] });
    expect(JSON.stringify(entry)).not.toContain("ikke en liste");
  });
});
