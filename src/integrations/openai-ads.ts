import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { requestJson } from "./http";
import {
  SourceError, currencyCode, dateCount, emptySourceFacts, failUnconfigured, normalizeCount, normalizeDecimal,
  normalizePlatformObservation, nowIso, schemaError, stableKey, type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const OPENAI_ADS_API = "v1";
const origin = `https://api.ads.openai.com/${OPENAI_ADS_API}`;
const provider = "openai_ads";
const pageSize = 500;
const maxPages = 40;
const clickWindowDays = 30;
const viewWindowDays = 1;
const dateBasis = "ad_event_time";
const accountId = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
const timeZone = z.string().min(1).max(100);
const metric = z.union([z.number(), z.string().max(100)]).nullish();
const accountSchema = z.object({
  id: accountId,
  timezone: timeZone,
  currency_code: z.string().regex(/^[A-Z]{3}$/),
});
const rowSchema = z.object({
  campaign_id: accountId,
  campaign_name: z.string().max(512).nullish(),
  ad_account_id: accountId.nullish(),
  readable_time: z.iso.date(),
  timezone: timeZone.nullish(),
  spend: metric,
  impressions: metric,
  clicks: metric,
  conversions: metric,
  order_created_attributed_sales: metric,
  order_created_attributed_sales_currency: z.string().nullish(),
});
const pageSchema = z.object({
  data: z.array(rowSchema).max(pageSize),
  has_more: z.boolean(),
  last_id: z.string().min(1).max(1024).nullish(),
});
const reportFields = [
  "campaign.id", "campaign.name", "metadata.readable_time", "metadata.timezone",
  "campaign.impressions", "campaign.clicks", "campaign.spend", "conversions",
  "order_created_attributed_sales", "order_created_attributed_sales_currency",
];

function canonicalTimeZone(value: string) {
  try {
    if (/^[+-]/.test(value)) throw new RangeError("Offset must not replace the reporting timezone");
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw schemaError("OpenAI Ads.timezone");
  }
}

class Client {
  private readonly key: string;
  private requests = 0;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    const key = (runtime.env ?? process.env).OPENAI_ADS_API_KEY?.trim();
    if (!key) failUnconfigured("Tilslut en læsenøgle fra organisationens Ads Manager-konto.");
    this.key = key;
  }

  async get(path: "/ad_account" | "/ad_account/insights", parameters?: URLSearchParams) {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? maxPages + 1)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for OpenAI Ads API-kald.", 429);
    }
    const url = new URL(`${origin}${path}`);
    url.search = parameters?.toString() ?? "";
    return await requestJson(url, { method: "GET", headers: { authorization: `Bearer ${this.key}`, accept: "application/json" } }, {
      fetch: this.runtime.fetch,
      signal: this.runtime.signal,
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 12_000,
    });
  }

  async account() {
    const response = accountSchema.safeParse(await this.get("/ad_account"));
    if (!response.success) throw schemaError("OpenAI Ads.ad_account");
    const { id, timezone, currency_code } = response.data;
    if (this.config.openAiAdsAccount && id !== this.config.openAiAdsAccount) {
      throw new SourceError("missing_scope", "OpenAI Ads-nøglen tilhører en anden annoncekonto end den valgte.", 403);
    }
    return { id, timezone: canonicalTimeZone(timezone), currency: currency_code };
  }
}

export async function verifyOpenAIAds(config: SourceConfig, runtime: SourceRuntime) {
  return await new Client(config, runtime).account();
}

export async function syncOpenAIAds(config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  const client = new Client(config, runtime);
  const account = await client.account();
  const facts = emptySourceFacts();
  const warnings: string[] = [];
  const observedAt = nowIso(runtime);
  const localDay = Temporal.Instant.from(observedAt).toZonedDateTimeISO(account.timezone).toPlainDate();
  const earliest = localDay.subtract({ days: 365 }).toString();
  const latest = localDay.subtract({ days: 1 }).toString();
  const from = range.from < earliest ? earliest : range.from;
  const to = range.to > latest ? latest : range.to;
  if (from !== range.from || to !== range.to) {
    warnings.push("OpenAI Ads-rapporten dækker op til 365 afsluttede dage efter annoncekontoens tidszone.");
  }
  if (from > to) return { facts, warnings };

  const parameters = new URLSearchParams({
    aggregation_level: "campaign",
    time_granularity: "daily",
    limit: String(pageSize),
    attribution_window_days: String(clickWindowDays),
    view_through_attribution_window_days: String(viewWindowDays),
    attribution_time_basis: dateBasis,
  });
  parameters.append("time_ranges[]", JSON.stringify({ type: "date_range", since: from, until: to, timezone: account.timezone }));
  for (const field of reportFields) parameters.append("fields[]", field);

  const keys = new Set<string>();
  const dates = new Set<string>();
  const cursors = new Set<string>();
  const attributionWindow = `${clickWindowDays}d_click_${viewWindowDays}d_view`;
  let incompleteDelivery = false;
  let incompleteAttribution = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const response = pageSchema.safeParse(await client.get("/ad_account/insights", parameters));
    if (!response.success) throw schemaError("OpenAI Ads.insights");
    for (const row of response.data.data) {
      const date = row.readable_time;
      const campaignId = row.campaign_id;
      if (date < from || date > to || (row.ad_account_id && row.ad_account_id !== account.id)
        || (row.timezone && canonicalTimeZone(row.timezone) !== account.timezone)) {
        throw schemaError("OpenAI Ads.report_scope");
      }
      const externalId = stableKey(provider, account.id, "campaign", date, campaignId);
      if (keys.has(externalId)) throw schemaError("OpenAI Ads.campaign_grain");
      keys.add(externalId);
      dates.add(date);

      const spend = normalizeDecimal(row.spend, "OpenAI Ads.spend");
      const impressions = normalizeCount(row.impressions, "OpenAI Ads.impressions");
      const clicks = normalizeCount(row.clicks, "OpenAI Ads.clicks");
      const complete = spend !== null && impressions !== null && clicks !== null;
      incompleteDelivery ||= !complete;
      const campaignDay = { source: provider, accountId: account.id, date, observedAt, sourceTimezone: account.timezone, campaignId, grain: "campaign" as const };
      facts.media.push({
        ...campaignDay, externalId, quality: complete ? "ok" : "partial",
        campaignName: row.campaign_name ?? undefined, channel: provider, spend, impressions, clicks,
        currency: account.currency, funding: "cash", clickKind: "openai_ads_clicks",
      });

      const count = normalizePlatformObservation(row.conversions, "OpenAI Ads.conversions");
      const value = normalizePlatformObservation(row.order_created_attributed_sales, "OpenAI Ads.order_created_attributed_sales");
      const salesCurrency = currencyCode(row.order_created_attributed_sales_currency);
      incompleteAttribution ||= count === null || value === null || salesCurrency !== account.currency;
      if (count !== null) facts.attribution.push({
        ...campaignDay, externalId: stableKey(externalId, "goals"), quality: "ok", conversionAction: "openai_ads.goal_conversions",
        attributionWindow, dateBasis, count, value: null, currency: account.currency,
      });
      if (value !== null) facts.attribution.push({
        ...campaignDay, externalId: stableKey(externalId, "purchase_value"), quality: salesCurrency === account.currency ? "ok" : "partial",
        conversionAction: "openai_ads.attributed_purchase_value", attributionWindow, dateBasis, count: null, value, currency: salesCurrency,
      });
    }
    if (!response.data.has_more) break;
    const cursor = response.data.last_id;
    if (!cursor || !response.data.data.length || cursors.has(cursor) || page === maxPages) {
      throw new SourceError("incomplete_source", "OpenAI Ads leverede ufuldstændig paginering. Prøv igen eller afgræns perioden.", 502, true);
    }
    cursors.add(cursor);
    parameters.set("after", cursor);
  }

  if (dates.size < dateCount(range)) warnings.push(`OpenAI Ads returnerede kampagnedata for ${dates.size} af ${dateCount(range)} valgte datoer.`);
  if (incompleteDelivery) warnings.push("Nogle kampagnedage fra OpenAI Ads mangler visninger, klik eller forbrug.");
  if (incompleteAttribution) warnings.push("Nogle kampagnedage fra OpenAI Ads mangler målkonverteringer eller tilskrevet købsværdi i kontoens valuta.");
  return { facts, warnings };
}
