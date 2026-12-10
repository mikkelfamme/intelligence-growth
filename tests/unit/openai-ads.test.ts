import { describe, expect, it, vi } from "vitest";
import { syncOpenAIAds, verifyOpenAIAds } from "../../src/integrations/openai-ads";
import type { SourceRuntime } from "../../src/integrations/source-contract";

const key = "fixture-openai-ads-key";
const account = { id: "adacct_fixture", timezone: "Europe/Copenhagen", currency_code: "DKK" };
const range = { from: "2026-11-24", to: "2026-11-25" };
const row = {
  campaign_id: "cmpn_fixture", campaign_name: "Eksempelkampagne", ad_account_id: account.id,
  readable_time: range.from, timezone: account.timezone, spend: "20.40", impressions: 1200, clicks: 20,
  conversions: 3, order_created_attributed_sales: "80.50", order_created_attributed_sales_currency: "DKK",
};

function runtime(fetch: typeof globalThis.fetch): SourceRuntime {
  return { mode: "production", fetch, env: { OPENAI_ADS_API_KEY: key }, now: () => new Date("2026-11-26T08:00:00Z") };
}

const page = (data: unknown[], cursor?: string) => Response.json({ data, has_more: Boolean(cursor), last_id: cursor });

describe("OpenAI Ads v1 read-only integration", () => {
  it("verifies the account's own currency and timezone with one authenticated GET", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(account));
    await expect(verifyOpenAIAds({ openAiAdsAccount: account.id }, runtime(fetch)))
      .resolves.toEqual({ id: account.id, timezone: account.timezone, currency: "DKK" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL("https://api.ads.openai.com/v1/ad_account"), expect.objectContaining({
      method: "GET", redirect: "error", headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    }));
  });

  it("keeps delivery, conversion goals and attributed purchase value in their own measures across pages", async () => {
    const cursor = "start=1795474800:end=1795561200:entity_id=cmpn_fixture";
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(page([row], cursor))
      .mockResolvedValueOnce(page([{ ...row, readable_time: range.to, spend: 21.65 }]));

    const { facts, warnings } = await syncOpenAIAds({}, range, runtime(fetch));
    expect(warnings).toEqual([]);
    expect(facts.media).toEqual([
      expect.objectContaining({ source: "openai_ads", accountId: account.id, campaignId: row.campaign_id,
        date: range.from, sourceTimezone: account.timezone, channel: "openai_ads", grain: "campaign", quality: "ok",
        spend: "20.4", currency: "DKK", funding: "cash", impressions: 1200, clicks: 20 }),
      expect.objectContaining({ date: range.to, spend: "21.65" }),
    ]);
    expect(facts.media[1].externalId).not.toBe(facts.media[0].externalId);
    expect(facts.attribution).toHaveLength(4);
    expect(facts.attribution.slice(0, 2)).toEqual([
      expect.objectContaining({ conversionAction: "openai_ads.goal_conversions", count: "3", value: null,
        attributionWindow: "30d_click_1d_view", dateBasis: "ad_event_time" }),
      expect.objectContaining({ conversionAction: "openai_ads.attributed_purchase_value", count: null, value: "80.5", currency: "DKK" }),
    ]);
    expect(facts.business).toEqual([]);
    const first = new URL(String(fetch.mock.calls[1][0]));
    const second = new URL(String(fetch.mock.calls[2][0]));
    expect(first.origin + first.pathname).toBe("https://api.ads.openai.com/v1/ad_account/insights");
    expect(JSON.parse(first.searchParams.get("time_ranges[]")!)).toEqual({ type: "date_range", since: range.from, until: range.to, timezone: account.timezone });
    expect(first.searchParams.get("aggregation_level")).toBe("campaign");
    expect(first.searchParams.get("time_granularity")).toBe("daily");
    expect(first.searchParams.get("attribution_window_days")).toBe("30");
    expect(first.searchParams.get("view_through_attribution_window_days")).toBe("1");
    expect(first.searchParams.getAll("fields[]")).toContain("order_created_attributed_sales_currency");
    expect(second.searchParams.get("after")).toBe(cursor);
    second.searchParams.delete("after");
    expect(second.href).toBe(first.href);
    expect(fetch.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "GET", "GET"]);
  });

  it("preserves a reported zero, flags missing delivery and attribution, and never fills in missing currency", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(page([
      { ...row, spend: 0, impressions: null, conversions: null, order_created_attributed_sales_currency: null },
    ]));
    const { facts, warnings } = await syncOpenAIAds({}, range, runtime(fetch));
    expect(facts.media[0]).toMatchObject({ spend: "0", impressions: null, quality: "partial" });
    expect(facts.attribution).toEqual([expect.objectContaining({ value: "80.5", count: null, currency: undefined, quality: "partial" })]);
    expect(warnings).toEqual([expect.stringContaining("1 af 2"), expect.stringContaining("visninger"), expect.stringContaining("tilskrevet købsværdi")]);
  });

  it("reports the API's retention and excludes unfinished days in the ad account's timezone", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(page([row]));
    const { warnings } = await syncOpenAIAds({}, { from: "2025-11-01", to: "2026-11-27" }, {
      ...runtime(fetch), now: () => new Date("2026-11-25T23:30:00Z"),
    });
    const params = new URL(String(fetch.mock.calls[1][0])).searchParams;
    expect(JSON.parse(params.get("time_ranges[]")!)).toEqual({
      type: "date_range", since: "2025-11-26", until: "2026-11-25", timezone: account.timezone,
    });
    expect(warnings[0]).toContain("365 afsluttede dage");
  });

  it("fails closed for a mismatched configured account or invalid provider timezone", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ ...account, timezone: "Unknown/Timezone" }));
    await expect(syncOpenAIAds({ openAiAdsAccount: "adacct_different" }, range, runtime(fetch))).rejects.toMatchObject({ code: "missing_scope" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(verifyOpenAIAds({}, runtime(fetch))).rejects.toMatchObject({ code: "schema_changed" });
  });

  it("aborts a repeated cursor, duplicate campaign grain, or out-of-range result before returning facts", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(page([row], "fixture-cursor"))
      .mockResolvedValueOnce(page([{ ...row, readable_time: range.to }], "fixture-cursor"))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(page([row, row]))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(page([{ ...row, readable_time: "2026-11-17" }]));
    await expect(syncOpenAIAds({}, range, runtime(fetch))).rejects.toMatchObject({ code: "incomplete_source", retryable: true });
    await expect(syncOpenAIAds({}, range, runtime(fetch))).rejects.toMatchObject({ code: "schema_changed" });
    await expect(syncOpenAIAds({}, range, runtime(fetch))).rejects.toMatchObject({ code: "schema_changed" });
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it("honors the API request ceiling and returns a sanitized access error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(new Response(`Private error body ${key}`, { status: 401 }));
    await expect(syncOpenAIAds({ maxRequestsPerRun: 1 }, range, runtime(fetch))).rejects.toMatchObject({ code: "external_budget_reached" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(verifyOpenAIAds({}, runtime(fetch))).rejects.toMatchObject({
      code: "invalid_credentials", message: expect.not.stringContaining(key),
    });
    await expect(verifyOpenAIAds({}, { env: {}, fetch })).rejects.toMatchObject({ code: "source_not_configured" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
