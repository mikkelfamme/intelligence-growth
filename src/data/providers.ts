// Live-kilder for dagens tal: GA4 Data API, Google Ads API og Meta Marketing API.
// Hver kilde giver dagens værdi indtil nu og gårsdagens værdi til samme klokkeslæt,
// så forsiden kan sammenligne "i dag til kl. 10" med "i går til kl. 10".
//
// Kilderne slås til med LIVE_SOURCES (fx "ga4,google_ads,meta") og kræver deres egne nøgler
// fra Secret Manager. Konto-id'er læses fra miljøet, aldrig fra koden.

import { workspaceConfig } from "../config/workspace";
import { googleAdsAccountList, grantGoogleAdsAccounts } from "../config/google-ads-accounts";
import { GA4_API, GA4_READ_SCOPE } from "../integrations/ga4";
import { GOOGLE_ADS_API } from "../integrations/google-ads";
import { GOOGLE_ADS_SCOPE, googleAccessToken } from "../integrations/google-auth";
import { requestJson } from "../integrations/http";
import { META_API } from "../integrations/meta";
import type { SourceRuntime } from "../integrations/source-contract";
import { shift } from "../domain/today";
import type { LiveProvider } from "./live";

type Env = Readonly<Record<string, string | undefined>>;
type Values = Record<string, { value: number | null; comparisonSoFar?: number | null }>;
type HourRow = { date: string; hour: number; values: Record<string, number> };

const LIVE_TIMEOUT_MS = 6_000;

export function enabledSources(env: Env = process.env) {
  return new Set((env.LIVE_SOURCES ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean));
}

/** Time på døgnet i arbejdsrummets tidszone (0–23). */
export function localHour(asOf: string, timeZone = workspaceConfig.timeZone) {
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(new Date(asOf));
  return Number(hour);
}

/** Summer timerækker: i dag i alt og i går for timer, der er afsluttet i dag. */
export function sumHours(rows: HourRow[], today: string, hour: number, metrics: string[]): Values {
  const yesterday = shift(today, -1);
  const out: Values = {};
  for (const metric of metrics) {
    let todayValue = 0;
    let soFar = 0;
    let seenToday = false;
    let seenYesterday = false;
    for (const row of rows) {
      const value = row.values[metric];
      if (value === undefined || !Number.isFinite(value)) continue;
      if (row.date === today) { todayValue += value; seenToday = true; }
      else if (row.date === yesterday && row.hour < hour) { soFar += value; seenYesterday = true; }
      else if (row.date === yesterday) seenYesterday = true;
    }
    out[metric] = { value: seenToday ? todayValue : 0, comparisonSoFar: seenYesterday ? soFar : null };
  }
  return out;
}

const compactDate = (value: string) => /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}` : value;
const number = (value: unknown) => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const digits = (value: string) => value.replace(/\D/g, "");
const list = (value: string | undefined) => (value ?? "").split(",").map(digits).filter(Boolean);

export function ga4Provider(runtime: SourceRuntime = {}): LiveProvider {
  const env = runtime.env ?? process.env;
  const property = digits(env.GA4_PROPERTY_ID ?? env.WORKSPACE_GA4_PROPERTY_ID ?? "");
  return {
    id: "ga4", label: "GA4", metrics: ["revenue", "orders"],
    configured: () => enabledSources(env).has("ga4") && property.length > 0,
    async fetch(today, asOf) {
      const token = await googleAccessToken(GA4_READ_SCOPE, runtime);
      const quota = env.GA4_QUOTA_PROJECT_ID;
      const reply = await requestJson(`https://analyticsdata.googleapis.com/${GA4_API}/properties/${property}:runReport`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(quota ? { "x-goog-user-project": quota } : {}) },
        body: JSON.stringify({
          dateRanges: [{ startDate: shift(today, -1), endDate: today }],
          dimensions: [{ name: "date" }, { name: "hour" }],
          metrics: [{ name: "purchaseRevenue" }, { name: "transactions" }],
          limit: "100",
        }),
      }, { fetch: runtime.fetch, signal: runtime.signal, timeoutMs: LIVE_TIMEOUT_MS }) as { rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }> };
      const rows: HourRow[] = (reply.rows ?? []).map((row) => ({
        date: compactDate(row.dimensionValues?.[0]?.value ?? ""),
        hour: number(row.dimensionValues?.[1]?.value),
        values: { revenue: number(row.metricValues?.[0]?.value), orders: number(row.metricValues?.[1]?.value) },
      }));
      return sumHours(rows, today, localHour(asOf), ["revenue", "orders"]);
    },
  };
}

/**
 * Google Ads-konti til live-tal: GOOGLE_ADS_ACCOUNT_IDS, ellers de konfigurerede konti
 * (WORKSPACE_GOOGLE_ADS_ACCOUNTS eller de ældre B2C/B2B-variabler). Konti med rollen grants
 * og konti i LIVE_EXCLUDED_GOOGLE_ADS_ACCOUNTS udelades. Demokonti bruges aldrig.
 */
export function googleAdsAccounts(env: Env = process.env) {
  const configured = googleAdsAccountList(env, { demo: false });
  const excluded = new Set([...list(env.LIVE_EXCLUDED_GOOGLE_ADS_ACCOUNTS), ...grantGoogleAdsAccounts(configured)]);
  const chosen = list(env.GOOGLE_ADS_ACCOUNT_IDS);
  const fallback = configured.filter((account) => account.role !== "grants").map((account) => account.id);
  return [...new Set(chosen.length ? chosen : fallback)].filter((id) => id.length === 10 && !excluded.has(id));
}

export function googleAdsProvider(runtime: SourceRuntime = {}): LiveProvider {
  const env = runtime.env ?? process.env;
  const accounts = googleAdsAccounts(env);
  return {
    id: "google_ads", label: "Google Ads", metrics: ["spend", "clicks", "impressions"],
    configured: () => enabledSources(env).has("google_ads") && accounts.length > 0 && Boolean(env.GOOGLE_ADS_DEVELOPER_TOKEN),
    async fetch(today, asOf) {
      const token = await googleAccessToken(GOOGLE_ADS_SCOPE, runtime);
      const login = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? "");
      const query = `SELECT segments.date, segments.hour, metrics.cost_micros, metrics.clicks, metrics.impressions FROM customer WHERE segments.date BETWEEN '${shift(today, -1)}' AND '${today}'`;
      const replies = await Promise.all(accounts.map((account) => requestJson(`https://googleads.googleapis.com/${GOOGLE_ADS_API}/customers/${account}/googleAds:search`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`, "content-type": "application/json",
          "developer-token": env.GOOGLE_ADS_DEVELOPER_TOKEN ?? "",
          ...(login.length === 10 ? { "login-customer-id": login } : {}),
        },
        body: JSON.stringify({ query }),
      }, { fetch: runtime.fetch, signal: runtime.signal, timeoutMs: LIVE_TIMEOUT_MS }) as Promise<{ results?: Array<{ segments?: { date?: string; hour?: number }; metrics?: { costMicros?: string; clicks?: string; impressions?: string } }> }>));
      const rows: HourRow[] = replies.flatMap((reply) => (reply.results ?? []).map((row) => ({
        date: row.segments?.date ?? "", hour: number(row.segments?.hour),
        values: { spend: number(row.metrics?.costMicros) / 1_000_000, clicks: number(row.metrics?.clicks), impressions: number(row.metrics?.impressions) },
      })));
      return sumHours(rows, today, localHour(asOf), ["spend", "clicks", "impressions"]);
    },
  };
}

export function metaProvider(runtime: SourceRuntime = {}): LiveProvider {
  const env = runtime.env ?? process.env;
  const account = digits(env.META_ACCOUNT_ID ?? env.WORKSPACE_META_ACCOUNT_ID ?? "");
  return {
    id: "meta", label: "Meta", metrics: ["spend", "clicks", "impressions"],
    configured: () => enabledSources(env).has("meta") && account.length >= 5 && Boolean(env.META_ACCESS_TOKEN),
    async fetch(today, asOf) {
      const url = new URL(`https://graph.facebook.com/${META_API}/act_${account}/insights`);
      url.search = new URLSearchParams({
        fields: "spend,clicks,impressions",
        time_range: JSON.stringify({ since: shift(today, -1), until: today }),
        time_increment: "1",
        breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
        level: "account", limit: "100",
      }).toString();
      const reply = await requestJson(url, { headers: { authorization: `Bearer ${env.META_ACCESS_TOKEN}` } },
        { fetch: runtime.fetch, signal: runtime.signal, timeoutMs: LIVE_TIMEOUT_MS }) as { data?: Array<Record<string, string | undefined>> };
      const rows: HourRow[] = (reply.data ?? []).map((row) => ({
        date: row.date_start ?? "",
        hour: number((row.hourly_stats_aggregated_by_advertiser_time_zone ?? "").slice(0, 2)),
        values: { spend: number(row.spend), clicks: number(row.clicks), impressions: number(row.impressions) },
      }));
      return sumHours(rows, today, localHour(asOf), ["spend", "clicks", "impressions"]);
    },
  };
}

export function liveProviders(runtime: SourceRuntime = {}): LiveProvider[] {
  return [ga4Provider(runtime), googleAdsProvider(runtime), metaProvider(runtime)];
}
