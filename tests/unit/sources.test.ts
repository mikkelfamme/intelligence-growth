import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  hashAuthorizedMatchIdentifier, internalAudienceCsv, previewAudienceDestination,
} from "../../src/integrations/audience-export";
import { mapBigQueryRows } from "../../src/integrations/bigquery";
import { GOOGLE_ADS_API, GOOGLE_ADS_RELEASE, executeGoogleChange, googleAdsExclusionCapability, googleChangeDigest, normalizeGoogleMicros, prepareGoogleChange } from "../../src/integrations/google-ads";
import { requestJson, retryDelay } from "../../src/integrations/http";
import { META_API } from "../../src/integrations/meta";
import { inspectSearchConsole, propertyContainsUrl, SEARCH_CONSOLE_DISCOVERY_REVISION } from "../../src/integrations/search-console";
import { checkPageSpeed, parkingObservation, VERIFIED_PARKING_LINK } from "../../src/integrations/seo";
import { SourceError, syncSource, verifySource, type SourceConfig, type SourceRuntime } from "../../src/integrations/sources";
import { aggregateTicketOrder, previewTicketEvents, sampleTicketMapping } from "../../src/integrations/tickets";

const clock = () => new Date("2027-02-02T08:00:00Z");
const range = { from: "2027-02-01", to: "2027-02-01" };
const token = "adapters-test-token";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const response = (data: unknown) => new Response(JSON.stringify(data), {
  headers: { "content-type": "application/json" },
});

describe("provider transport", () => {
  it.each([
    [401, "invalid_credentials", false], [403, "missing_scope", false], [429, "rate_limited", true],
    [503, "source_unavailable", true],
  ])("returns a distinct safe error for status %i", async (status, code, retryable) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("server body containing an api_key from the source", { status, headers: { "retry-after": "13" } }),
    );
    await expect(requestJson("https://api.example.invalid", {}, { fetch: transport })).rejects.toMatchObject({
      code, retryable, retryAfterMs: status === 429 || status === 503 ? 13000 : undefined,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(retryDelay("Thu, 12 Nov 2026 13:00:30 GMT", Date.parse("2026-11-12T13:00:00Z"))).toBe(30000);
  });

  it("uses Retry-After for explicit safe retries and reports timeouts separately", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(response({ ok: true }));
    const sleep = vi.fn(async () => undefined);
    await expect(requestJson("https://api.example.invalid", {}, { fetch: transport, maxAttempts: 2, sleep }))
      .resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(1000, undefined);
    const timeout = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("expired", "TimeoutError"));
    await expect(requestJson("https://api.example.invalid", {}, { fetch: timeout }))
      .rejects.toMatchObject({ code: "source_timeout", retryable: true });
  });

  it("rejects invalid JSON and oversize source payloads", async () => {
    const invalid = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>drift</html>"));
    await expect(requestJson("https://api.example.invalid", {}, { fetch: invalid })).rejects.toMatchObject({ code: "schema_changed" });
    const large = vi.fn<typeof fetch>().mockResolvedValue(response({ a: "an oversized JSON value" }));
    await expect(requestJson("https://api.example.invalid", {}, { fetch: large, maxResponseBytes: 4 }))
      .rejects.toMatchObject({ code: "source_response_limit" });
  });
});

describe("BigQuery", () => {
  const fields = [
    { name: "date", type: "DATE" }, { name: "site_url", type: "STRING" }, { name: "search_type", type: "STRING" },
    { name: "clicks", type: "INTEGER" }, { name: "impressions", type: "INTEGER" }, { name: "average_position", type: "FLOAT" },
  ];
  const schema = { fields };
  const config: SourceConfig = {
    project: "akvarium-test-data", dataset: "sandbox_reporting", region: "EU", activated: true,
    maxBytesPerQuery: 20_000_000, dailyBytesLimit: 40_000_000,
    mappings: [{ table: "gsc_example", role: "gsc_site" }],
  };
  const fact = { f: ["2027-02-01", "sc-domain:akvarium.example", "WEB", "20", "100", "8.25"].map((v) => ({ v })) };

  it("uses metadata without starting a query, then dry-run, quota, and typed parameters before reading", async () => {
    const transport = vi.fn<typeof fetch>();
    transport.mockResolvedValueOnce(response({ schema, location: "EU", view: { query: "SELECT date FROM permitted_view" } }));
    const runtime: SourceRuntime = { mode: "production", env: {}, fetch: transport, now: clock, accessToken: async () => token };
    const verified = await verifySource("bigquery", config, runtime);
    expect(verified).toMatchObject({ status: "partial", liveVerified: false, source: "provider" });
    expect(transport).toHaveBeenCalledTimes(1);

    const order: string[] = [];
    transport.mockImplementation(async (input, request) => {
      const path = String(input);
      if (path.includes("/tables/")) return response({ schema, location: "EU", view: { query: "SELECT date FROM permitted_view" } });
      const body = JSON.parse(String(request?.body));
      expect(body.query).toContain("date BETWEEN @range_start AND @range_end");
      expect(body.maximumBytesBilled).toBe("20000000");
      expect(body.queryParameters).toEqual([
        { name: "range_start", parameterType: { type: "DATE" }, parameterValue: { value: range.from } },
        { name: "range_end", parameterType: { type: "DATE" }, parameterValue: { value: range.to } },
      ]);
      if (body.dryRun) {
        order.push("dry-run");
        return response({
          kind: "bigquery#queryResponse", schema,
          jobReference: { projectId: config.project, location: config.region },
          jobComplete: true, totalBytesProcessed: "2000000", totalBytesBilled: "0",
        });
      }
      order.push("query");
      return response({ jobComplete: true, schema, rows: [fact], totalRows: "1" });
    });
    const reserveBigQueryBytes = vi.fn(async () => { order.push("reserve"); });
    const result = await syncSource("bigquery", config, range, { ...runtime, reserveBigQueryBytes });
    expect(order).toEqual(["dry-run", "reserve", "query"]);
    expect(reserveBigQueryBytes).toHaveBeenCalledWith(20_000_000, 40_000_000);
    expect(result).toMatchObject({
      coverageStatus: "complete",
      search: [{ clicks: 20, impressions: 100, position: "8.25", grain: "site", sourceTimezone: "America/Los_Angeles" }],
      business: [],
    });
  });

  it("does not execute a query after a cap refusal, or accept a changed fingerprint", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ schema, location: "EU", view: { query: "SELECT date FROM permitted_view" } }))
      .mockResolvedValueOnce(response({ totalBytesProcessed: "80000000" }));
    const reserveBigQueryBytes = vi.fn(async () => undefined);
    const runtime: SourceRuntime = { mode: "production", env: {}, fetch: transport, accessToken: async () => token, reserveBigQueryBytes };
    await expect(syncSource("bigquery", config, range, runtime)).rejects.toMatchObject({ code: "query_budget_reached" });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(reserveBigQueryBytes).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(response({ schema, location: "EU", view: { query: "SELECT date FROM changed_view" } }));
    await expect(syncSource("bigquery", {
      ...config, mappings: [{ table: "gsc_example", role: "gsc_site", expectedFingerprint: "ff".repeat(32) }],
    }, range, runtime)).rejects.toMatchObject({ code: "schema_changed" });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("returns no publishable batch when repeated pagination or an incomplete row count occurs", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ schema, location: "EU" }))
      .mockResolvedValueOnce(response({ totalBytesProcessed: "200" }))
      .mockResolvedValueOnce(response({
        jobComplete: true, jobReference: { jobId: "synthetic-job", location: "EU" }, schema,
        rows: [fact], pageToken: "duplicate-token", totalRows: "2",
      }))
      .mockResolvedValueOnce(response({ jobComplete: true, pageToken: "duplicate-token", rows: [] }));
    await expect(syncSource("bigquery", config, range, {
      mode: "production", env: {}, fetch: transport, accessToken: async () => token, reserveBigQueryBytes: async () => undefined,
    })).rejects.toMatchObject({ code: "incomplete_source" });
    expect(transport).toHaveBeenCalledTimes(4);
    expect(String(transport.mock.calls[3][0])).toContain("/queries/synthetic-job");
  });

  it("rejects a paginated response if BigQuery provides no job ID to fetch the next page", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ schema, location: "EU" }))
      .mockResolvedValueOnce(response({ totalBytesProcessed: "200" }))
      .mockResolvedValueOnce(response({
        jobComplete: true, jobReference: { projectId: config.project, location: config.region }, schema,
        rows: [fact], pageToken: "next-page", totalRows: "2",
      }));
    await expect(syncSource("bigquery", config, range, {
      mode: "production", env: {}, fetch: transport, accessToken: async () => token, reserveBigQueryBytes: async () => undefined,
    })).rejects.toMatchObject({ code: "incomplete_source" });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("keeps source grain, Grants funding, and GA4 observation distinct from ticket orders", () => {
    const fixtures = {
      date: "2027-02-01", platform: "Google Ads", account_id: "4444444444", currency: "USD",
      spend: "12.350000000000001", impressions: "1000", clicks: "25", platform_conversions: "3.5",
      platform_conversion_value: "20",
    };
    const facts = mapBigQueryRows({ table: "vw_control_center_paid_daily", role: "paid_account" }, [fixtures],
      { accountTimezones: { "4444444444": "America/New_York" } }, clock().toISOString());
    mapBigQueryRows({ table: "vw_control_center_paid_google_segmented", role: "google_segment" }, [
      { ...fixtures, campaign_id: "4", device: "MOBILE", ad_network: "SEARCH" },
      { ...fixtures, campaign_id: "4", device: "DESKTOP", ad_network: "SEARCH" },
    ], {}, clock().toISOString(), facts);
    mapBigQueryRows({ table: "vw_control_center_business_daily", role: "ga4" }, [
      { date: "2027-02-01", source_status: "SUCCESS", revenue_dkk: "890.15", sessions: 315, users: 270, transactions: 20 },
    ], {}, clock().toISOString(), facts);
    expect(facts.media).toMatchObject([
      { grain: "account", currency: "USD", funding: "grant", spend: "12.35", sourceTimezone: "America/New_York" },
      { grain: "campaign_segment", device: "MOBILE" },
      { grain: "campaign_segment", device: "DESKTOP" },
    ]);
    expect(new Set(facts.media.map(({ externalId }) => externalId)).size).toBe(3);
    expect(facts.business[0]).toMatchObject({ orders: null, revenue: null, observedTransactions: 20, observedRevenue: "890.15", outcomeType: "observed_web" });
    expect(facts.attribution[0]).toMatchObject({ attributionWindow: "ukendt", quality: "partial" });
  });
});

describe("runtime adapters and setup", () => {
  it("keeps demo fixtures deterministic and production cannot request fixture fallback", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const longRange = { from: "2027-01-01", to: "2027-02-01" };
    const demo = await syncSource("google_ads", {}, longRange, { mode: "demo", fetch, now: clock });
    expect(demo).toStrictEqual(await syncSource("google-ads", {}, longRange, { mode: "demo", fetch, now: clock }));
    expect(demo).toMatchObject({ coverageStatus: "partial", liveVerified: false, source: "fixture" });
    expect(demo.missingDates.length).toBeGreaterThan(0);
    await expect(syncSource("google_ads", { activated: true, failureFixture: "authentication" }, range, { mode: "production", env: {}, fetch }))
      .rejects.toMatchObject({ code: "source_not_configured" });
    await expect(verifySource("meta", { failureFixture: "permission" }, { mode: "demo", fetch }))
      .resolves.toMatchObject({ status: "missing_permission", source: "fixture", error: { code: "missing_scope" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("pins the Google Ads major endpoint and parses exact micros without a float intermediate", async () => {
    expect(GOOGLE_ADS_API).toBe("v26");
    expect(GOOGLE_ADS_RELEASE).toBe("v26.2");
    expect(normalizeGoogleMicros("1234567890123456")).toBe("1234567890.123456");
    expect(normalizeGoogleMicros("999999999999999999999")).toBe("999999999999999.999999");
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({
        results: [{ customer: { id: "1111111111", currencyCode: "DKK", timeZone: "Europe/Copenhagen" } }],
        totalResultsCount: "1",
      }))
      .mockResolvedValueOnce(response({
        results: [{ campaign: { id: "25", advertisingChannelType: "SEARCH" }, segments: { date: range.from },
          metrics: { costMicros: "2405001", clicks: "14", impressions: "350" } }],
        totalResultsCount: "1",
      }));
    const sync = await syncSource("google_ads", { googleAccounts: ["1111111111"], activated: true }, range, {
      mode: "production", env: { GOOGLE_ADS_DEVELOPER_TOKEN: "unit-testing-token" },
      accessToken: async () => token, fetch: transport, now: clock,
    });
    expect(sync.media).toMatchObject([{ spend: "2.405001", sourceTimezone: "Europe/Copenhagen", currency: "DKK" }]);
    expect(String(transport.mock.calls[1][0])).toBe("https://googleads.googleapis.com/v26/customers/1111111111/googleAds:search");
    expect(transport.mock.calls[1][1]?.body).toContain("BETWEEN '2027-02-01' AND '2027-02-01'");
  });

  it("prepares an exact Google budget diff, refuses PMax exclusion, and never calls mutate", async () => {
    expect(googleAdsExclusionCapability("PERFORMANCE_MAX").status).toBe("unsupported");
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ results: [{ customer: { id: "1111111111", currencyCode: "DKK", timeZone: "Europe/Copenhagen" } }] }))
      .mockResolvedValueOnce(response({ results: [{
        campaign: { id: "25", advertisingChannelType: "SEARCH", status: "ENABLED" },
        campaignBudget: { resourceName: "customers/1111111111/campaignBudgets/9", amountMicros: "4200000", referenceCount: "1" },
      }] }));
    const draft = await prepareGoogleChange({
      kind: "budget", accountId: "1111111111", campaignId: "25", amount: "10.23",
    }, { googleAccounts: ["1111111111"] }, {
      mode: "production", env: { GOOGLE_ADS_DEVELOPER_TOKEN: "unit-testing-token" }, accessToken: async () => token, fetch: transport,
    });
    expect(draft).toMatchObject({ diff: { before: "4.2", after: "10.23", currency: "DKK" }, payload: { validateOnly: true } });
    expect(transport.mock.calls.every(([input]) => !String(input).includes(":mutate"))).toBe(true);
  });

  it("rejects live writes unless enabled and does not resend an ambiguous Ads POST", async () => {
    const account = { results: [{ customer: { id: "1111111111", currencyCode: "DKK", timeZone: "Europe/Copenhagen" } }] };
    const campaign = { results: [{
      campaign: { id: "25", advertisingChannelType: "SEARCH" },
      campaignBudget: { resourceName: "customers/1111111111/campaignBudgets/9", amountMicros: "4200000", referenceCount: "1" },
    }] };
    const transport = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).includes(":mutate")) throw new DOMException("response lost", "TimeoutError");
      return response(String(init?.body).includes("FROM customer") ? account : campaign);
    });
    const input = { kind: "budget", accountId: "1111111111", campaignId: "25", amount: "10.23" };
    const config = { googleAccounts: ["1111111111"] };
    const env = { GOOGLE_ADS_DEVELOPER_TOKEN: "unit-testing-token", LIVE_EXTERNAL_ACTIONS: "false" };
    const runtime: SourceRuntime = { mode: "production", env, accessToken: async () => token, fetch: transport };
    const draft = await prepareGoogleChange(input, config, runtime);
    const approval = { expectedDigest: googleChangeDigest(draft), actorId: "fixture-owner", intent: "activate", operationState: "ready" } as const;
    await expect(executeGoogleChange(input, config, runtime, approval)).rejects.toMatchObject({ code: "external_actions_disabled" });
    expect(transport).toHaveBeenCalledTimes(2);
    env.LIVE_EXTERNAL_ACTIONS = "true";
    await expect(executeGoogleChange(input, config, runtime, approval)).resolves.toMatchObject({ state: "external_result_unknown" });
    const writes = () => transport.mock.calls.filter(([input]) => String(input).includes(":mutate"));
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0][1]?.body))).toMatchObject({ validateOnly: false });
    await expect(executeGoogleChange(input, config, runtime, { ...approval, operationState: "external_result_unknown" }))
      .rejects.toMatchObject({ code: "external_result_unknown" });
    expect(writes()).toHaveLength(1);
  });

  it("uses the Meta v27.0 cursor without following a provider URL that contains a token", async () => {
    const row = { date_start: range.from, date_stop: range.from, campaign_id: "123456", spend: "51.50",
      impressions: "300", clicks: "20", actions: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "2.5" }] };
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ account_id: "123456", currency: "DKK", timezone_name: "Europe/Copenhagen" }))
      .mockResolvedValueOnce(response({ data: [row], paging: { next: "https://untrusted.invalid?token=fixture", cursors: { after: "safe" } } }))
      .mockResolvedValueOnce(response({ data: [{ ...row, campaign_id: "123457", actions: [] }] }));
    const result = await syncSource("meta", { activated: true, metaAccount: "act_123456" }, range, {
      mode: "production", env: { META_ACCESS_TOKEN: token }, fetch: transport,
    });
    expect(META_API).toBe("v27.0");
    expect(result.attribution).toMatchObject([{ count: "2.5", dateBasis: "impression" }]);
    expect(String(transport.mock.calls[2][0])).toContain("/v27.0/act_123456/insights?");
    expect(String(transport.mock.calls[2][0])).toContain("after=safe");
    expect(transport.mock.calls.every(([input]) => !String(input).includes(token) && !String(input).includes("untrusted.invalid"))).toBe(true);
  });

  it("distinguishes Meta token expiry from a generic HTTP 400 without persisting the remote message", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(
      JSON.stringify({ error: { code: 190, message: "secret canary from external system" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    ));
    const result = await verifySource("meta", { metaAccount: "123456" }, {
      mode: "production", env: { META_ACCESS_TOKEN: token }, fetch,
    });
    expect(result).toMatchObject({ status: "missing_permission", error: { code: "invalid_credentials", retryable: false } });
    expect(JSON.stringify(result)).not.toContain("secret canary");
  });

  it("checks exact Search Console URLs and keeps live HTML separate from inspection and render", async () => {
    expect(SEARCH_CONSOLE_DISCOVERY_REVISION).toBe("20261123");
    expect(propertyContainsUrl("sc-domain:akvarium.example", new URL("https://untrustedakvarium.example/"))).toBe(false);
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ inspectionResult: {
      indexStatusResult: { verdict: "FAIL", coverageState: "Crawled - currently not indexed", pageFetchState: "SUCCESSFUL" },
    } }));
    const exact = "https://www.akvarium.example/plan?season=2027";
    const result = await inspectSearchConsole(exact, { property: "sc-domain:akvarium.example" }, {
      fetch: transport, now: clock, accessToken: async () => token,
    });
    expect(String(transport.mock.calls[0][0])).toBe("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect");
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body)).inspectionUrl).toBe(exact);
    expect(result.inspectionResult.indexStatusResult?.verdict).toBe("FAIL");
    transport.mockResolvedValueOnce(response({ lighthouseResult: {
      lighthouseVersion: "fixture-engine", audits: { "largest-contentful-paint": { numericValue: 1500 } },
    } }));
    const pageSpeed = await checkPageSpeed(exact, "mobile", { fetch: transport, now: clock, env: { PAGESPEED_API_KEY: "unit-testing-key" } });
    expect(pageSpeed).toMatchObject({ lab: { rendered: true, largestContentfulPaintMs: 1500 }, field: null });
  });

  it("drops stale parking counts and always returns the verified guidance link", () => {
    const data = { available: 10, measuredAt: "2027-02-02T07:55:00Z", sourceName: "Hændelsestæller" };
    expect(parkingObservation(data, clock(), 10)).toMatchObject({ available: 10, state: "fresh", link: VERIFIED_PARKING_LINK });
    expect(parkingObservation(data, clock(), 2)).toMatchObject({ available: null, state: "stale", link: VERIFIED_PARKING_LINK });
    expect(parkingObservation(undefined, clock(), 0)).toMatchObject({ available: null, state: "link_only" });
  });
});

describe("ticket and platform export mapping", () => {
  const raw = {
    event_id: "fixture-event", event_type: "order_paid", occurred_at: "2027-02-01T09:00:00+01:00",
    subject_id: "canary@fixture.invalid", order_id: "ticket-order", ticket_id: "ticket01", product: "dagsbillet",
    amount: "500,00", currency: "DKK", tax_basis: "inclusive", quantity: "1",
  };
  const identity = { key: "synthetic-ticket-only-test-key-0.123456", keyVersion: "v1", receivedAt: clock().toISOString() };

  it("maps with locale, protects all identity keys, and retains original/refund relations", () => {
    const refund = { ...raw, event_id: "fixture-refund", event_type: "order_refunded", refund_kind: "partial", amount: "200,00" };
    const duplicates = { ...refund };
    const badTime = { ...raw, event_id: "fixture-error", occurred_at: "2027-02-01T09:00:00" };
    const { events, rowNumbers, rejected } = previewTicketEvents([raw, refund, duplicates, badTime], {
      ...sampleTicketMapping, moneyLocale: "da-DK",
    }, identity);
    expect(rowNumbers).toEqual([1, 2]);
    expect(rejected.map(({ row }) => row)).toEqual([3, 4]);
    expect(events[0].orderKey).toEqual(events[1].orderKey);
    expect(events[0].subjectKey).toMatch(/^v1:[a-zA-Z0-9_-]{43}$/);
    expect(JSON.stringify(events)).not.toContain(raw.subject_id);
    expect(JSON.stringify(events)).not.toContain(raw.order_id);
    expect(aggregateTicketOrder(events[0], [events[1], events[1]])).toMatchObject({ net: "300", state: "ok" });
  });

  it("requires explicit event/source semantics and never promotes unknown product or consent to eligibility", () => {
    const unmapped = previewTicketEvents([raw], { ...sampleTicketMapping, allowCanonicalEvents: false }, identity);
    expect(unmapped.rejected[0].errors[0].field).toBe("eventType");
    const unknownProduct = previewTicketEvents([{ ...raw, product: "unknown-local-sku", amount: "500.00" }], {
      ...sampleTicketMapping, allowCanonicalProducts: false,
    }, identity);
    expect(unknownProduct.events[0].properties.product).toBe("unknown");
  });

  it("blocks match export without proof and applies destination-specific hashing only in authorized production", () => {
    expect(previewAudienceDestination({
      destination: "google_ads", memberCount: 100, activatableCount: null, campaignType: "PERFORMANCE_MAX",
    })).toMatchObject({ state: "blocked", platformStatus: "not_submitted", matchCount: null, verifiedApplied: false });
    const contact = { email: " A.B+alias@GMAIL.COM ", phone: "+4511223344", eligibleForAudienceMatching: true }; // privacy-check: ignore-line
    expect(() => hashAuthorizedMatchIdentifier(contact, "meta", { approved: true, mode: "demo" }))
      .toThrowError(SourceError);
    expect(hashAuthorizedMatchIdentifier(contact, "google_ads", { approved: true, mode: "production" }))
      .toEqual({ hashedEmail: sha("ab@gmail.com"), hashedPhoneNumber: sha("+4511223344") }); // privacy-check: ignore-line
    expect(hashAuthorizedMatchIdentifier(contact, "meta", { approved: true, mode: "production" }))
      .toEqual({ schema: ["EMAIL", "PHONE"], data: [[sha("a.b+alias@gmail.com"), sha("4511223344")]] }); // privacy-check: ignore-line
    expect(internalAudienceCsv(["v1:fixture-a", "v1:fixture-a", "v1:fixture-b"])).toBe("subject_key\nv1:fixture-a\nv1:fixture-b\n");
  });
});
