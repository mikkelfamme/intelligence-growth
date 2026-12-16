import { describe, expect, it, vi } from "vitest";
import { GOOGLE_ADS_CONVERSION_TABLE, WORKSPACE_MAPPINGS, googleAdsConversionTable, discoverBigQueryCoverage, syncBigQuery } from "../../src/integrations/bigquery";
import { workspaceRuntimeConfig } from "../../src/server/workspace-live";

const searchFields = [
  { name: "date", type: "DATE" },
  { name: "site_url", type: "STRING" },
  { name: "search_type", type: "STRING" },
  { name: "impressions", type: "INTEGER" },
  { name: "clicks", type: "INTEGER" },
  { name: "average_position", type: "FLOAT" },
];
const property = "sc-domain:example.test";
const page = "https://example.test/landing";
const range = { from: "2026-11-18", to: "2026-11-19" };
const coverageFields = [{ name: "first_date", type: "DATE" }, { name: "last_date", type: "DATE" }];
const bingFields = [
  { name: "date", type: "DATE" }, { name: "account_id", type: "STRING" },
  { name: "clicks", type: "BIGNUMERIC" }, { name: "spend", type: "BIGNUMERIC" },
];
const scopedConfig = {
  project: "example-test-project", dataset: "reporting_views", region: "EU", property,
  maxBytesPerQuery: 20_000_000, dailyBytesLimit: 80_000_000,
};
const mappings = WORKSPACE_MAPPINGS.filter(({ role }) => role === "gsc_site" || role === "microsoft_account");
const withRows = (fields: typeof searchFields, rows: (string | null)[][], totalBytesBilled?: unknown) => Response.json({
  jobComplete: true, schema: { fields }, totalRows: String(rows.length), totalBytesBilled,
  rows: rows.map(row => ({ f: row.map(v => ({ v })) })),
});
const tables = {
  gsc_daily: {
    fields: searchFields,
    rows: [[range.from, property, "WEB", "1000", "100", "8"]],
  },
  gsc_query_daily: {
    fields: [...searchFields, { name: "query", type: "STRING" }],
    rows: [[range.from, property, "web", "500", "50", "4.4", page]],
  },
  gsc_page_daily: {
    fields: [...searchFields, { name: "url", type: "STRING" }],
    rows: [[range.from, property, "web", "750", "70", "2.1", page]],
  },
  vw_utm_campaign_daily: {
    fields: [
      { name: "date", type: "DATE" },
      { name: "utm_source", type: "STRING" },
      { name: "utm_medium", type: "STRING" },
      { name: "utm_campaign", type: "STRING" },
      { name: "sessions", type: "INTEGER" },
      { name: "transactions", type: "INTEGER" },
      { name: "purchase_revenue_dkk", type: "NUMERIC" },
    ],
    rows: [[range.to, "partner", "qr", "winter", "100", "12", "500.20"]],
  },
};

describe("BigQuery workspace reporting", () => {
  it.each(["dry-run", "billing"])("discovers scoped dates by narrowing a bounds query after reaching the %s cap", async (limit) => {
    const oldest = "2024-08-25";
    const latest = "2026-12-02";
    const settle = vi.fn(async () => undefined);
    const reserveBigQueryBytes = vi.fn(async () => settle);
    const seen = new Set<string>();
    let rejected = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/microsoft_ads/tables/campaign_performance_daily")) return new Response(null, { status: 403 });
      if (path.includes("/tables/")) return Response.json({ schema: { fields: searchFields }, location: "EU" });
      const request = JSON.parse(String(init?.body));
      expect(request.query).toContain("MIN(date) AS first_date, MAX(date) AS last_date");
      expect(request.query).toContain("site_url = @site_property");
      expect(request.maximumBytesBilled).toBe("20000000");
      const [from, to, site] = request.queryParameters.map((p: { parameterValue: { value: string } }) => p.parameterValue.value);
      expect(site).toBe(property);
      const spansBothYears = from <= oldest && to >= latest;
      if (request.dryRun) {
        const key = `${from}:${to}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        return Response.json({ totalBytesProcessed: spansBothYears && limit === "dry-run" ? "20000001" : "1" });
      }
      if (spansBothYears && limit === "billing") {
        rejected += 1;
        return Response.json({ error: { errors: [{ reason: "bytesBilledLimitExceeded" }] } }, { status: 400 });
      }
      const dates = [oldest, latest].filter(date => from <= date && date <= to);
      return withRows(coverageFields, [[dates[0] ?? null, dates.at(-1) ?? null]], dates.length ? "10485760" : "0");
    });

    expect(await discoverBigQueryCoverage({ ...scopedConfig, mappings }, {
      fetch, accessToken: async () => "fixture-token", reserveBigQueryBytes,
    })).toMatchObject({
      gsc_daily: { from: oldest, to: latest, status: "available" },
      campaign_performance_daily: { from: null, to: null, status: "missing_access" },
    });
    expect(seen.has("0001-01-01:9999-12-31")).toBe(true);
    expect(settle).toHaveBeenCalledWith(10_485_760);
    expect(settle).toHaveBeenCalledWith(0);
    expect(settle).toHaveBeenCalledTimes(reserveBigQueryBytes.mock.calls.length - rejected);
    expect(rejected > 0).toBe(limit === "billing");
  });

  it("loads Bing by account and date without inventing currency or campaign ids", async () => {
    const settle = vi.fn(async () => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.includes("/tables/")) {
        expect(path).toContain("/microsoft_ads/tables/campaign_performance_daily");
        return Response.json({ schema: { fields: bingFields }, location: "EU" });
      }
      const request = JSON.parse(String(init?.body));
      expect(request.query).toContain("GROUP BY date, account_id");
      expect(request.query).toContain("`example-test-project.microsoft_ads.campaign_performance_daily`");
      if (request.dryRun) return Response.json({ totalBytesProcessed: "1000" });
      return withRows(bingFields, [[range.from, "123456", "20", "88.50"]], "10485760");
    });
    const result = await syncBigQuery({ ...scopedConfig, mappings: mappings.filter(({ role }) => role === "microsoft_account") }, range, {
      fetch, accessToken: async () => "fixture-token", reserveBigQueryBytes: async () => settle,
    });
    expect(result.facts.media).toMatchObject([{
      source: "microsoft_ads", channel: "microsoft_ads", date: range.from, accountId: "123456",
      grain: "account", quality: "partial", clicks: 20, spend: "88.5", impressions: null,
    }]);
    expect(result.facts.media[0]).not.toHaveProperty("currency");
    expect(result.facts.media[0]).not.toHaveProperty("campaignId");
    expect(result.facts.attribution).toEqual([]);
    expect(settle).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledWith(10_485_760);
  });

  it("imports scoped B2C purchase value and modeled visit counts alongside existing account attribution", async () => {
    const paid = [
      { name: "date", type: "DATE" }, { name: "platform", type: "STRING" }, { name: "account_id", type: "STRING" },
      { name: "currency", type: "STRING" }, { name: "impressions", type: "INTEGER" }, { name: "clicks", type: "INTEGER" },
      { name: "spend", type: "FLOAT" }, { name: "platform_conversions", type: "FLOAT" },
      { name: "platform_conversion_value", type: "FLOAT" },
    ];
    const rawActions = [
      { name: "segments_date", type: "DATE" }, { name: "customer_id", type: "INTEGER" },
      { name: "segments_conversion_action", type: "STRING" }, { name: "metrics_conversions", type: "FLOAT" },
      { name: "metrics_conversions_value", type: "FLOAT" },
    ];
    const actions = [
      { name: "date", type: "DATE" }, { name: "account_id", type: "STRING" }, { name: "action", type: "STRING" },
      { name: "conversions", type: "FLOAT" }, { name: "value", type: "FLOAT" },
    ];
    const accountId = "1111111111";
    const purchaseResource = `customers/${accountId}/conversionActions/5555555555`;
    const visitResource = `customers/${accountId}/conversionActions/666666666`;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/vw_control_center_paid_daily")) return Response.json({ schema: { fields: paid }, location: "EU" });
      if (path.includes("/tables/")) {
        expect(path).toContain(`/google_ads/tables/${GOOGLE_ADS_CONVERSION_TABLE}`);
        return Response.json({ schema: { fields: rawActions }, location: "EU" });
      }
      const request = JSON.parse(String(init?.body));
      const b2c = request.query.includes(`.${GOOGLE_ADS_CONVERSION_TABLE}\``);
      if (b2c) {
        expect(request.query).toContain("_PARTITIONDATE BETWEEN @range_start AND @range_end AND segments_date = _PARTITIONDATE");
        expect(request.query).toContain(`customer_id = ${accountId}`);
        expect(request.query).toContain(`segments_conversion_action IN ('${purchaseResource}', '${visitResource}')`);
        expect(request.query).not.toContain("metrics_all_conversions");
      }
      if (request.dryRun) return Response.json({ totalBytesProcessed: "1000" });
      return b2c
        ? withRows(actions, [
          [range.from, accountId, purchaseResource, "3.25", "3250.50"],
          [range.from, accountId, visitResource, "18.53", "5559"],
        ], "10485760")
        : withRows(paid, [[range.from, "Google Ads", accountId, "DKK", "1000", "50", "500.25", "21.78", "8809.50"]], "10485760");
    });

    const result = await syncBigQuery({
      ...scopedConfig, googleAccounts: [accountId], accountTimezones: { [accountId]: "Europe/Copenhagen" },
      mappings: WORKSPACE_MAPPINGS.filter(({ role }) => role === "paid_account" || role === "google_b2c_action"),
    }, range, {
      fetch, accessToken: async () => "fixture-token", reserveBigQueryBytes: async () => undefined,
    });

    expect(result.facts.media).toMatchObject([{ source: "google_ads", accountId, spend: "500.25" }]);
    expect(result.facts.attribution).toMatchObject([
      { source: "google_ads", conversionAction: "google_ads.conversions", count: "21.78", value: "8809.5" },
      {
        source: "google_ads_b2c_actions", accountId, grain: "account", date: range.from,
        conversionAction: "google_ads.purchase.5555555555", count: "3.25", value: "3250.5",
        sourceTimezone: "Europe/Copenhagen", dateBasis: "source_segments_date", currency: "DKK",
      },
      {
        source: "google_ads_b2c_actions", accountId, grain: "account", date: range.from,
        conversionAction: "google_ads.store_visits.666666666", count: "18.53", value: null,
        sourceTimezone: "Europe/Copenhagen", dateBasis: "source_segments_date",
      },
    ]);
    expect(new Set(result.facts.attribution.map(({ externalId }) => externalId)).size).toBe(3);
    expect(result.coverageByMapping?.[GOOGLE_ADS_CONVERSION_TABLE!]).toMatchObject({ days: 1, rows: 2 });
  });

  it("keeps core rows when optional Bing querying is forbidden and retains unverified byte reservations", async () => {
    const settle = vi.fn(async () => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/campaign_performance_daily")) return Response.json({ schema: { fields: bingFields }, location: "EU" });
      if (path.includes("/tables/")) return Response.json({ schema: { fields: searchFields }, location: "EU" });
      const request = JSON.parse(String(init?.body));
      if (request.dryRun) return Response.json({ totalBytesProcessed: "1000" });
      if (request.query.includes(".campaign_performance_daily`")) return new Response(null, { status: 403 });
      return withRows(searchFields, tables.gsc_daily.rows, "20000001");
    });
    const result = await syncBigQuery({ ...scopedConfig, mappings }, range, {
      fetch, accessToken: async () => "fixture-token", reserveBigQueryBytes: async () => settle,
    });
    expect(result.facts.search).toHaveLength(1);
    expect(result.facts.media).toHaveLength(0);
    expect(result.coverageByMapping.campaign_performance_daily).toMatchObject({ from: null, to: null, rows: 0, status: "missing_access" });
    expect(result.warnings).toContain("BigQuery mangler læseadgang til microsoft_ads.campaign_performance_daily.");
    expect(settle).not.toHaveBeenCalled();
  });

  it("uses the exported Search Console property and imports 90 days in nonoverlapping batches", async () => {
    const expected = {
      gsc_query_daily: [
        ["2026-09-01", "2026-09-14"], ["2026-09-15", "2026-09-28"], ["2026-09-29", "2026-10-12"],
        ["2026-10-13", "2026-10-26"], ["2026-10-27", "2026-11-09"], ["2026-11-10", "2026-11-23"],
        ["2026-11-24", "2026-11-29"],
      ],
      gsc_page_daily: [
        ["2026-09-01", "2026-09-28"], ["2026-09-29", "2026-10-26"], ["2026-10-27", "2026-11-23"],
        ["2026-11-24", "2026-11-29"],
      ],
    };
    const periods = { gsc_query_daily: [] as string[][], gsc_page_daily: [] as string[][] };
    const config = workspaceRuntimeConfig("bigquery", { activated: true });
    const reserveBigQueryBytes = vi.fn(async () => undefined);
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.includes("/tables/")) {
        const table = path.split("/").at(-1) as keyof typeof expected;
        const { fields } = tables[table];
        return Response.json({ location: "EU", schema: { fields: table === "gsc_query_daily"
          ? [...fields, { name: "is_anonymized_query", type: "BOOLEAN" }]
          : fields } });
      }
      const request = JSON.parse(String(init?.body));
      const table = request.query.match(/\.([a-z_]+)`/)[1] as keyof typeof expected;
      const values = Object.fromEntries(request.queryParameters.map((p: { name: string; parameterValue: { value: string } }) => [p.name, p.parameterValue.value]));
      expect(values.site_property).toBe("https://www.akvarium.example/");
      if (request.dryRun) return Response.json({ totalBytesProcessed: "128", jobReference: { projectId: config.project, location: config.region } });
      periods[table].push([values.range_start, values.range_end]);
      const { fields } = tables[table];
      const rows = [values.range_start, values.range_end].map(date => ({
        f: [date, values.site_property, "web", "100", "10", "3.2", "https://www.akvarium.example/"].map(v => ({ v })),
      }));
      return Response.json({ jobComplete: true, schema: { fields }, totalRows: "2", rows });
    });
    const result = await syncBigQuery({
      ...config, mappings: config.mappings?.filter(({ table }) => Object.hasOwn(expected, table)),
    }, { from: "2026-09-01", to: "2026-11-29" }, {
      accessToken: async () => "fixture-token", fetch: transport, reserveBigQueryBytes,
    });

    expect(periods).toEqual(expected);
    expect(reserveBigQueryBytes).toHaveBeenCalledTimes(11);
    expect(result.facts.search).toHaveLength(22);
    expect(result.coverageByMapping).toEqual({
      gsc_query_daily: { from: "2026-09-01", to: "2026-11-29", rows: 14, days: 14 },
      gsc_page_daily: { from: "2026-09-01", to: "2026-11-29", rows: 8, days: 8 },
    });
  });

  it("returns one batch of Search Console grains and measured UTM data with coverage per view", async () => {
    const queries = new Map<string, { query: string; queryParameters: { name: string }[] }>();
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      expect(new Headers(init?.headers).get("x-goog-user-project")).toBe("example-test-project");
      if (path.includes("/tables/")) {
        const table = path.split("/").at(-1) as keyof typeof tables;
        const fields = tables[table].fields;
        return Response.json({
          location: "EU", schema: { fields: table === "gsc_query_daily"
            ? [...fields, { name: "is_anonymized_query", type: "BOOLEAN" }]
            : fields },
        });
      }
      const request = JSON.parse(String(init?.body));
      const table = request.query.match(/\.([a-z_]+)`/)[1] as keyof typeof tables;
      queries.set(table, request);
      if (request.dryRun) return Response.json({ totalBytesProcessed: "128" });
      const { fields, rows } = tables[table];
      return Response.json({
        jobComplete: true, schema: { fields }, totalRows: String(rows.length),
        rows: rows.map((row) => ({ f: row.map((v) => ({ v })) })),
      });
    });
    const result = await syncBigQuery({
      project: "example-test-project", dataset: "reporting_views", region: "EU", property,
      maxBytesPerQuery: 20_000_000, dailyBytesLimit: 80_000_000,
      ga4PropertyId: "123456789", ga4Timezone: "Europe/Copenhagen",
      mappings: WORKSPACE_MAPPINGS.filter(({ table }) => Object.hasOwn(tables, table)),
    }, range, {
      accessToken: async () => "fixture-token", fetch: transport, reserveBigQueryBytes: async () => undefined,
      bigQueryQuotaProject: "example-test-project",
    });

    expect(result.facts.search).toMatchObject([
      { grain: "site", searchType: "web", impressions: 1000, clicks: 100 },
      { grain: "query", query: page, impressions: 500, clicks: 50, position: "4.4" },
      { grain: "page", page, impressions: 750, clicks: 70, position: "2.1" },
    ]);
    expect(new Set(result.facts.search.map((row) => row.externalId)).size).toBe(3);
    expect(result.facts.webCampaigns).toMatchObject([
      { accountId: "123456789", utmCampaign: "winter", sessions: 100, purchases: 12, webRevenue: "500.2", currency: "DKK" },
    ]);
    expect(result.facts.webCampaigns[0]).not.toHaveProperty("checkoutSessions");
    expect(result.facts.webCampaigns[0]).not.toHaveProperty("purchaseSessions");
    expect(queries.get("gsc_daily")?.queryParameters).toContainEqual(expect.objectContaining({ name: "site_property" }));
    expect(queries.get("gsc_query_daily")?.query).toContain("is_anonymized_query IS FALSE");
    for (const view of ["gsc_query_daily", "gsc_page_daily"]) {
      expect(queries.get(view)?.query).toContain("SAFE_DIVIDE(SUM(average_position * impressions), SUM(impressions))");
      expect(queries.get(view)?.query).toContain("GROUP BY 1, 2, 3, 4");
    }
    expect(queries.get("vw_utm_campaign_daily")?.query).toContain("GROUP BY date, utm_source, utm_medium, utm_campaign");
    expect(result.coverageByMapping).toMatchObject({
      gsc_query_daily: { from: range.from, to: range.from, days: 1, rows: 1 },
      vw_utm_campaign_daily: { from: range.to, to: range.to, days: 1, rows: 1 },
    });
    expect(result.warnings).toContain("vw_utm_campaign_daily har målinger med en fuld UTM-kombination på 1 af 2 valgte datoer.");
  });
});

describe("googleAdsConversionTable", () => {
  it("bruger overførslens kunde-id, når det er sat", () => {
    expect(googleAdsConversionTable("222-222-2222", "1111111111")).toBe("p_ads_AccountConversionStats_2222222222");
  });
  it("falder tilbage på den primære konto", () => {
    expect(googleAdsConversionTable(undefined, "1111111111")).toBe("p_ads_AccountConversionStats_1111111111");
    expect(googleAdsConversionTable("  ", "1111111111")).toBe("p_ads_AccountConversionStats_1111111111");
  });
  it("springer tabellen over uden et gyldigt id", () => {
    expect(googleAdsConversionTable(undefined, "")).toBeNull();
    expect(googleAdsConversionTable("12345", "")).toBeNull();
  });
  it("er med i arbejdsrummets mappings med demokontoen", () => {
    expect(WORKSPACE_MAPPINGS.find(({ role }) => role === "google_b2c_action")?.table).toBe(GOOGLE_ADS_CONVERSION_TABLE);
  });
});
