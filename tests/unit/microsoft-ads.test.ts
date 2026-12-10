import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { MICROSOFT_ADS_API, MICROSOFT_ADS_SCOPE, syncMicrosoftAds, verifyMicrosoftAds } from "../../src/integrations/microsoft-ads";
import type { SourceConfig } from "../../src/integrations/source-contract";

const accountId = "12345678901";
const customerId = "23456789012";
const campaignId = "1234567890123456789";
const day = "2026-11-24";
const range = { from: day, to: day };
const config: SourceConfig = { microsoftAdsAccount: accountId, microsoftAdsCustomer: customerId };
const env = {
  MICROSOFT_ADS_CLIENT_ID: "fixture-client", MICROSOFT_ADS_REFRESH_TOKEN: "fixture-refresh",
  MICROSOFT_ADS_DEVELOPER_TOKEN: "fixture-developer",
};
const tokenUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const reportingUrl = "https://reporting.api.bingads.microsoft.com/Reporting/v13/GenerateReport";
const accountUrl = "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13/Account/Query";
const downloadUrl = "https://testaccount.blob.core.windows.net/reports/example.zip?sig=fixture-signature";
const account = { Account: { Id: accountId, ParentCustomerId: accountId, TimeZone: "BrusselsCopenhagenMadridParis", CurrencyCode: "EUR" } };
const header = "TimePeriod,AccountId,CampaignId,CampaignName,CampaignType,CurrencyCode,Impressions,Clicks,Spend,ConversionsQualified,Revenue";
const row = `${day},${accountId},${campaignId},"Campaign, with ""quotes""",Shopping,EUR,50,2,12.34,1.5,44.99`;

function zip(value: string) {
  const fileName = Buffer.from("report.csv");
  const files = Buffer.from(value);
  const data = deflateRawSync(files);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(files), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(files.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50);
  directory.writeUInt16LE(20, 4);
  directory.writeUInt16LE(20, 6);
  directory.writeUInt16LE(8, 10);
  directory.writeUInt32LE(crc32(files), 16);
  directory.writeUInt32LE(data.length, 20);
  directory.writeUInt32LE(files.length, 24);
  directory.writeUInt16LE(fileName.length, 28);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(1, 8);
  footer.writeUInt16LE(1, 10);
  footer.writeUInt32LE(directory.length + fileName.length, 12);
  footer.writeUInt32LE(local.length + fileName.length + data.length, 16);
  return Buffer.concat([local, fileName, data, directory, fileName, footer]);
}

function csv(records: string[] = [row], complete = true, rowCount = records.length) {
  return [
    '"Report Name: Intelligence Growth"', '"Report Aggregation: Daily"',
    `"Potential Incomplete Data: ${!complete}"`, `"Rows: ${rowCount}"`, "", header, ...records,
  ].join("\r\n");
}

function mockedProvider(options: { file?: Response; reportLocation?: string | null; accountResponse?: Response } = {}) {
  return vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: "fixture-access" }))
    .mockResolvedValueOnce(options.accountResponse ?? Response.json(account))
    .mockResolvedValueOnce(Response.json({ ReportRequestId: "fixture-report-id" }))
    .mockResolvedValueOnce(Response.json({ ReportRequestStatus: {
      Status: "Success", ReportDownloadUrl: options.reportLocation === undefined ? downloadUrl : options.reportLocation,
    } }))
    .mockResolvedValueOnce(options.file ?? new Response(new Uint8Array(zip(csv()))));
}

const now = () => new Date("2026-11-26T09:00:00Z");

describe("Microsoft Advertising reporting v13", () => {
  it("verifies the advertiser currency and keeps account timezone separate from report UTC", async () => {
    const fetch = mockedProvider();
    await expect(verifyMicrosoftAds(config, { fetch, env })).resolves.toEqual({
      accountId, currency: "EUR", accountTimezone: "BrusselsCopenhagenMadridParis", sourceTimezone: "UTC", parentCustomerId: accountId,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, oauth] = fetch.mock.calls[0];
    expect(url).toBe(tokenUrl);
    expect(oauth).toMatchObject({ method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(Object.fromEntries(oauth!.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token", client_id: "fixture-client", refresh_token: "fixture-refresh",
      scope: `${MICROSOFT_ADS_SCOPE} offline_access`,
    });
    expect(fetch.mock.calls[1]).toEqual([accountUrl, expect.objectContaining({ body: JSON.stringify({ AccountId: accountId }) })]);
  });

  it("maps daily zipped campaign measurements and stores fractional conversions as Ads attribution", async () => {
    const fetch = mockedProvider();
    const result = await syncMicrosoftAds(config, range, { fetch, env, now });
    expect(MICROSOFT_ADS_API).toBe("v13");
    expect(result).toMatchObject({
      facts: {
        media: [{ source: "microsoft_ads", accountId, campaignId, campaignName: 'Campaign, with "quotes"', campaignType: "Shopping",
          date: day, observedAt: "2026-11-26T09:00:00.000Z", sourceTimezone: "UTC", currency: "EUR", grain: "campaign",
          channel: "microsoft_ads", funding: "cash", clicks: 2, impressions: 50, spend: "12.34", quality: "ok" }],
        attribution: [{ source: "microsoft_ads", campaignId, value: "44.99", count: "1.5", currency: "EUR",
          conversionAction: "microsoft_ads.conversions_qualified", dateBasis: "microsoft_ads_report_utc_day", attributionWindow: "ukendt" }],
        business: [], search: [], events: [],
      },
      warnings: [],
    });
    const [submitUrl, request] = fetch.mock.calls[2];
    expect(submitUrl).toBe(`${reportingUrl}/Submit`);
    expect(request?.headers).toMatchObject({
      authorization: "Bearer fixture-access", DeveloperToken: "fixture-developer", CustomerAccountId: accountId, CustomerId: customerId,
    });
    expect(JSON.parse(String(request?.body))).toEqual({ ReportRequest: {
      Type: "CampaignPerformanceReportRequest", Aggregation: "Daily", Format: "Csv", FormatVersion: "2.0",
      ReturnOnlyCompleteData: true, ExcludeReportHeader: false, ExcludeReportFooter: true, ExcludeColumnHeaders: false,
      Scope: { AccountIds: [accountId] }, ReportName: "Intelligence Growth", Columns: header.split(","),
      Time: { CustomDateRangeStart: { Year: 2026, Month: 11, Day: 24 }, CustomDateRangeEnd: { Year: 2026, Month: 11, Day: 24 },
        ReportTimeZone: "BrusselsCopenhagenMadridParis" },
    } });
    expect(fetch.mock.calls[3]).toEqual([`${reportingUrl}/Poll`, expect.objectContaining({ body: '{"ReportRequestId":"fixture-report-id"}' })]);
    const [storageUrl, download] = fetch.mock.calls[4];
    const downloadHeaders = new Headers(download?.headers);
    expect(String(storageUrl)).toBe(downloadUrl);
    expect([...downloadHeaders.keys()]).toEqual(["accept"]);
    expect(download?.redirect).toBe("error");
  });

  it("requires credentials and refuses other accounts", async () => {
    const fetch = mockedProvider();
    await expect(verifyMicrosoftAds(config, { fetch, env: {} })).rejects.toMatchObject({ code: "source_not_configured" });
    expect(fetch).not.toHaveBeenCalled();
    const wrongAccount = mockedProvider({ accountResponse: Response.json({ Account: { ...account.Account, Id: "31" } }) });
    await expect(verifyMicrosoftAds(config, { fetch: wrongAccount, env })).rejects.toMatchObject({ code: "schema_changed" });
    expect(wrongAccount).toHaveBeenCalledTimes(2);
  });

  it.each([
    [105, "invalid_credentials", false], [106, "missing_scope", false], [117, "rate_limited", true], [2004, "incomplete_source", true],
  ])("classifies Microsoft operation error %i without exposing its message", async (Code, code, retryable) => {
    const fetch = mockedProvider({ accountResponse: Response.json({ OperationErrors: [{ Code, Message: "sensitive raw error" }] }, {
      status: 400, headers: { "retry-after": "31" },
    }) });
    const problem = await verifyMicrosoftAds(config, { fetch, env }).catch((error: Error) => error);
    expect(problem).toMatchObject({ code, retryable });
    if (code === "rate_limited") expect(problem).toMatchObject({ retryAfterMs: 31_000 });
    expect(problem).not.toHaveProperty("message", expect.stringContaining("sensitive raw error"));
  });

  it("requires new Microsoft consent when the refresh token is revoked", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(verifyMicrosoftAds(config, { fetch, env })).rejects.toMatchObject({ code: "invalid_credentials", retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [csv([row], false), "incomplete_source"], [csv([row], true, 2), "incomplete_source"], [csv([row, row]), "duplicate_source_grain"],
    [csv([row.replace(",EUR,", ",USD,")]), "schema_changed"], [csv([row.replace(day, "2026-11-25")]), "schema_changed"],
  ])("stops the atomic sync if coverage or row identity cannot be validated %#", async (text, code) => {
    const fetch = mockedProvider({ file: new Response(new Uint8Array(zip(text))) });
    await expect(syncMicrosoftAds(config, range, { fetch, env })).rejects.toMatchObject({ code });
  });

  it("keeps unknown delivery fields null and never turns unavailable conversion measurements into zero", async () => {
    const data = csv([row.replace(",50,2,12.34,1.5,44.99", ",50,2,--,--,")]);
    const fetch = mockedProvider({ file: new Response(new Uint8Array(zip(data))) });
    const result = await syncMicrosoftAds(config, range, { fetch, env });
    expect(result.facts.media).toMatchObject([{ quality: "partial", spend: null }]);
    expect(result.facts.attribution).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it("reports no observed facts for a successful report job without a file", async () => {
    const fetch = mockedProvider({ reportLocation: null });
    const result = await syncMicrosoftAds(config, range, { fetch, env });
    expect(result.facts.media).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(["https://unrelated.example/report.zip", "http://testaccount.blob.core.windows.net/report.zip", "https://127.0.0.1/report.zip"])(
    "rejects an untrusted report destination %s before requesting it", async (reportLocation) => {
      const fetch = mockedProvider({ reportLocation });
      await expect(syncMicrosoftAds(config, range, { fetch, env })).rejects.toMatchObject({ code: "report_download_not_allowed" });
      expect(fetch).toHaveBeenCalledTimes(4);
    },
  );

  it("rejects untrusted redirects, oversize downloads and damaged zip reports", async () => {
    const redirect = mockedProvider({ file: new Response(null, { status: 302, headers: { location: "https://unrelated.example/" } }) });
    await expect(syncMicrosoftAds(config, range, { fetch: redirect, env })).rejects.toMatchObject({ code: "source_unavailable" });
    expect(redirect).toHaveBeenCalledTimes(5);
    const large = mockedProvider({ file: new Response("file", { headers: { "content-length": String(9 * 1024 * 1024) } }) });
    await expect(syncMicrosoftAds(config, range, { fetch: large, env })).rejects.toMatchObject({ code: "source_response_limit" });
    const corrupt = mockedProvider({ file: new Response(new Uint8Array(zip(csv()).subarray(0, -5))) });
    await expect(syncMicrosoftAds(config, range, { fetch: corrupt, env })).rejects.toMatchObject({ code: "schema_changed" });
  });

  it("stops pending report work if the worker cancels", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "fixture-access" }))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ ReportRequestId: "fixture-report-id" }))
      .mockImplementationOnce(async () => {
        controller.abort();
        return Response.json({ ReportRequestStatus: { Status: "Pending" } });
      });
    await expect(syncMicrosoftAds(config, range, { fetch, env, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
