import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { googleAccessToken } from "./google-auth";
import { requestJson } from "./http";
import {
  SourceError, dateCount, emptySourceFacts, failUnconfigured, normalizeCount, normalizePlatformObservation, nowIso,
  parseSourceDate, schemaError, stableKey, type SourceBusinessRow, type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const GA4_API = "v1beta";
export const GA4_READ_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const origin = `https://analyticsdata.googleapis.com/${GA4_API}`;
const source = "ga4";
export const GA4_SHOP_SOURCE = "ga4_shop";
const pageSize = 1_000;
const maxReportRows = 30_000;
const defaultRequestLimit = 40;
const minimumRemainingTokens = 5;
const integer = "TYPE_INTEGER";
const currency = "TYPE_CURRENCY";

const manualDimensions = ["sessionManualSource", "sessionManualMedium", "sessionManualCampaignName"];
const missingTags = ["(not set)", "(other)", "(direct)", "(none)"];
const webFilter = { filter: { fieldName: "platform", stringFilter: { matchType: "EXACT", value: "web", caseSensitive: false } } };
const propertyReport = {
  dimensions: ["date"], metrics: { sessions: integer, totalUsers: integer, transactions: integer, purchaseRevenue: currency },
  filter: webFilter, label: "dagstal",
};
const utmReport = {
  dimensions: ["date", ...manualDimensions], metrics: { sessions: integer, ecommercePurchases: integer, purchaseRevenue: currency },
  filter: { andGroup: { expressions: [webFilter, ...manualDimensions.map(fieldName => ({
    notExpression: { filter: { fieldName, inListFilter: { values: missingTags, caseSensitive: false } } },
  }))] } }, label: "UTM-tal",
};
function shopReport(hostname: string) {
  return {
    dimensions: ["date", "hostName"], metrics: { ecommercePurchases: integer, purchaseRevenue: currency },
    filter: { filter: { fieldName: "hostName", stringFilter: { matchType: "EXACT", value: hostname, caseSensitive: true } } },
    label: `webshoptal for ${hostname}`,
  };
}
type ReportDefinition = typeof propertyReport | typeof utmReport | ReturnType<typeof shopReport>;

const scalar = z.object({ value: z.string().max(4_000).optional() });
const reportRow = z.object({ dimensionValues: z.array(scalar).max(4), metricValues: z.array(scalar).max(4) });
const quota = z.object({ remaining: z.number().int().nonnegative().default(0) }).optional();
const resultSchema = z.object({
  dimensionHeaders: z.array(z.object({ name: z.string() })).max(4).default([]),
  metricHeaders: z.array(z.object({ name: z.string(), type: z.string() })).max(4).default([]),
  rows: z.array(reportRow).max(pageSize).default([]),
  rowCount: z.number().int().nonnegative().safe().default(0),
  metadata: z.object({
    timeZone: z.string().min(1).max(100), currencyCode: z.string().regex(/^[A-Z]{3}$/),
    dataLossFromOtherRow: z.boolean().optional(), subjectToThresholding: z.boolean().optional(),
    samplingMetadatas: z.array(z.unknown()).optional(), dataTruncationReasons: z.array(z.unknown()).optional(),
    schemaRestrictionResponse: z.object({
      activeMetricRestrictions: z.array(z.object({ metricName: z.string() })).optional(),
    }).optional(),
  }),
  propertyQuota: z.object({ tokensPerDay: quota, tokensPerHour: quota, tokensPerProjectPerHour: quota }).optional(),
});
type ReportResult = z.infer<typeof resultSchema>;

function timezone(value: string) {
  try {
    if (/^[+-]/.test(value)) throw new RangeError("Offset is not a reporting timezone");
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw schemaError("GA4.timeZone");
  }
}

class Ga4Client {
  readonly propertyId: string;
  private readonly quotaProject?: string;
  private token?: string;
  private requests = 0;
  private remainingTokens = Infinity;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    const propertyId = config.ga4PropertyId;
    if (!propertyId || !/^\d{1,20}$/.test(propertyId)) failUnconfigured("Angiv id'et for den valgte GA4-ejendom.");
    this.propertyId = propertyId;
    this.quotaProject = (runtime.env ?? process.env).GA4_QUOTA_PROJECT_ID;
    if (this.quotaProject && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(this.quotaProject)) {
      failUnconfigured("Angiv et gyldigt Google Cloud-projekt til GA4-kvoten.");
    }
  }

  async page(report: ReportDefinition, range: SourceRange, offset: number, limit = pageSize) {
    if (this.remainingTokens < minimumRemainingTokens) {
      throw new SourceError("rate_limited", "GA4 har få rapporttokens tilbage. Vent på, at kildekvoten fornyes.", 429, true, 60_000);
    }
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? defaultRequestLimit)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for GA4-rapportkald.", 429);
    }
    this.token ??= await googleAccessToken(GA4_READ_SCOPE, this.runtime);
    const metricNames = Object.keys(report.metrics);
    const url = `${origin}/properties/${this.propertyId}:runReport`;
    const raw = await requestJson(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`, "content-type": "application/json",
        ...(this.quotaProject ? { "x-goog-user-project": this.quotaProject } : {}),
      },
      body: JSON.stringify({
        dateRanges: [{ startDate: range.from, endDate: range.to }],
        dimensions: report.dimensions.map(name => ({ name })), metrics: metricNames.map(name => ({ name })),
        dimensionFilter: report.filter, orderBys: report.dimensions.map(dimensionName => ({ dimension: { dimensionName } })),
        offset: String(offset), limit: String(limit), returnPropertyQuota: true, keepEmptyRows: true,
      }),
    }, { fetch: this.runtime.fetch, signal: this.runtime.signal, timeoutMs: 14_000, maxResponseBytes: 3 * 1024 * 1024 });
    const result = resultSchema.safeParse(raw);
    if (!result.success) throw schemaError("GA4.runReport");
    const page = result.data;
    const hasHeaders = page.rowCount || page.rows.length || page.dimensionHeaders.length || page.metricHeaders.length;
    if (hasHeaders && (
      JSON.stringify(page.dimensionHeaders.map(header => header.name)) !== JSON.stringify(report.dimensions)
      || JSON.stringify(page.metricHeaders.map(({ name, type }) => [name, type])) !== JSON.stringify(Object.entries(report.metrics))
    )) throw schemaError("GA4.report_headers");
    if (page.rows.length > limit || page.rows.some(row => row.dimensionValues.length !== report.dimensions.length || row.metricValues.length !== metricNames.length)) {
      throw schemaError("GA4.report_rows");
    }
    for (const bucket of Object.values(page.propertyQuota ?? {})) {
      if (bucket) this.remainingTokens = Math.min(this.remainingTokens, bucket.remaining);
    }
    return { ...page, metadata: { ...page.metadata, timeZone: timezone(page.metadata.timeZone) } };
  }
}

export async function verifyGa4(config: SourceConfig, runtime: SourceRuntime) {
  const client = new Ga4Client(config, runtime);
  const result = await client.page(config.ga4UtmOnly ? utmReport : propertyReport, { from: "yesterday", to: "yesterday" }, 0, 1);
  return { propertyId: client.propertyId, currency: result.metadata.currencyCode, timezone: result.metadata.timeZone, utmOnly: config.ga4UtmOnly === true };
}

function reportWarnings(report: ReportDefinition, metadata: ReportResult["metadata"]) {
  const label = `GA4 ${report.label}`;
  const warnings: string[] = [];
  if (metadata.dataLossFromOtherRow) warnings.push(`${label} samlede nogle målinger i kategorien (other).`);
  if (metadata.subjectToThresholding) warnings.push(`${label} er omfattet af GA4's privatlivstærskel.`);
  if (metadata.samplingMetadatas?.length) warnings.push(`${label} er beregnet fra en stikprøve.`);
  if (metadata.dataTruncationReasons?.length) warnings.push(`${label} dækker en afkortet periode ifølge GA4.`);
  if (metadata.schemaRestrictionResponse?.activeMetricRestrictions?.length) warnings.push(`${label} har målinger, som læseadgangen ikke omfatter.`);
  return warnings;
}

async function loadReport(client: Ga4Client, report: ReportDefinition, range: SourceRange) {
  let first = await client.page(report, range, 0);
  if (first.rowCount > maxReportRows) {
    throw new SourceError("source_response_limit", "GA4-rapporten er for stor. Vælg en kortere periode.", 413);
  }
  const { rowCount } = first;
  const { currencyCode, timeZone } = first.metadata;
  const rows: ReportResult["rows"] = [];
  const warnings = new Set<string>();
  const restrictedMetrics = new Set<string>();
  while (true) {
    if (first.rowCount !== rowCount || first.metadata.currencyCode !== currencyCode || first.metadata.timeZone !== timeZone
      || rows.length + first.rows.length > rowCount || (rows.length < rowCount && !first.rows.length)) {
      throw new SourceError("incomplete_source", "GA4-rapportens dækning eller definition ændrede sig under hentning.", 502, true);
    }
    rows.push(...first.rows);
    for (const warning of reportWarnings(report, first.metadata)) warnings.add(warning);
    for (const restriction of first.metadata.schemaRestrictionResponse?.activeMetricRestrictions ?? []) {
      restrictedMetrics.add(restriction.metricName);
    }
    if (rows.length === rowCount) return { rows, warnings, restrictedMetrics, currencyCode, timeZone };
    first = await client.page(report, range, rows.length);
  }
}

function dateFromRow(value: string | undefined, range: SourceRange) {
  if (!value || !/^\d{8}$/.test(value)) throw schemaError("GA4.date");
  const date = parseSourceDate(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`);
  if (date < range.from || date > range.to) throw schemaError("GA4.date_range");
  return date;
}

async function loadShopFacts(client: Ga4Client, hostname: string, range: SourceRange, observedAt: string, expectedMetadata?: {
  currencyCode: string;
  timeZone: string;
}) {
  const report = shopReport(hostname);
  const { rows, warnings, restrictedMetrics, currencyCode, timeZone } = await loadReport(client, report, range);
  if (expectedMetadata && (expectedMetadata.currencyCode !== currencyCode || expectedMetadata.timeZone !== timeZone)) {
    throw schemaError("GA4.shop_metadata");
  }
  const today = Temporal.Instant.from(observedAt).toZonedDateTimeISO(timeZone).toPlainDate().toString();
  const accountId = client.propertyId;
  const dates = new Set<string>();
  const facts: SourceBusinessRow[] = [];
  let missingMetrics = false;
  for (const row of rows) {
    const date = dateFromRow(row.dimensionValues[0].value, range);
    if (row.dimensionValues[1].value !== hostname) throw schemaError("GA4.shop_hostname");
    if (dates.has(date)) throw schemaError("GA4.shop_grain");
    dates.add(date);
    const purchases = restrictedMetrics.has("ecommercePurchases") ? null : normalizeCount(row.metricValues[0].value, "GA4.ecommercePurchases");
    const revenue = restrictedMetrics.has("purchaseRevenue") ? null : normalizePlatformObservation(row.metricValues[1].value, "GA4.purchaseRevenue");
    if (revenue !== null && !/^-?\d{1,16}(?:\.\d{1,8})?$/.test(revenue)) throw schemaError("GA4.shop_revenue");
    const complete = purchases !== null && revenue !== null;
    missingMetrics ||= !complete;
    if (purchases === null && revenue === null) continue;
    facts.push({
      source: GA4_SHOP_SOURCE, accountId, date, observedAt, sourceTimezone: timeZone, currency: currencyCode,
      externalId: stableKey(GA4_SHOP_SOURCE, accountId, hostname, date),
      quality: complete && date < today && !warnings.size ? "ok" : "partial",
      observedTransactions: purchases, observedRevenue: revenue,
      orders: null, revenue: null, scans: null, outcomeType: "observed_web",
    });
  }
  if (dates.size < dateCount(range)) warnings.add(`GA4 returnerede ${report.label} for ${dates.size} af ${dateCount(range)} valgte datoer.`);
  if (missingMetrics) warnings.add(`Nogle ${report.label} mangler køb eller omsætning.`);
  return { facts, warnings };
}

export async function syncGa4(config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  const client = new Ga4Client(config, runtime);
  const observedAt = nowIso(runtime);
  const accountId = client.propertyId;
  const facts = emptySourceFacts();
  const warnings: string[] = [];
  let expectedMetadata: { currencyCode: string; timeZone: string } | undefined;
  for (const report of config.ga4UtmOnly ? [utmReport] : [propertyReport, utmReport]) {
    const { rows, warnings: reportProblems, restrictedMetrics, currencyCode, timeZone } = await loadReport(client, report, range);
    if (expectedMetadata && (expectedMetadata.currencyCode !== currencyCode || expectedMetadata.timeZone !== timeZone)) {
      throw schemaError("GA4.report_metadata");
    }
    expectedMetadata = { currencyCode, timeZone };
    warnings.push(...reportProblems);
    const today = Temporal.Instant.from(observedAt).toZonedDateTimeISO(timeZone).toPlainDate().toString();
    const dates = new Set<string>();
    const keys = new Set<string>();
    let missingMetrics = false;
    let omittedTags = false;
    for (const row of rows) {
      const date = dateFromRow(row.dimensionValues[0].value, range);
      const metricValues = Object.fromEntries(Object.keys(report.metrics).map((name, index) => (
        [name, restrictedMetrics.has(name) ? null : row.metricValues[index].value]
      )));
      const sessions = normalizeCount(metricValues.sessions, "GA4.sessions");
      const webRevenue = normalizePlatformObservation(metricValues.purchaseRevenue, "GA4.purchaseRevenue");
      const common = { source, accountId, date, observedAt, sourceTimezone: timeZone, currency: currencyCode };
      const interim = date >= today || reportProblems.size > 0;

      if (report === propertyReport) {
        const users = normalizeCount(metricValues.totalUsers, "GA4.totalUsers");
        const observedTransactions = normalizeCount(metricValues.transactions, "GA4.transactions");
        const complete = sessions !== null && users !== null && observedTransactions !== null && webRevenue !== null;
        missingMetrics ||= !complete;
        facts.business.push({
          ...common, externalId: stableKey(source, accountId, date), quality: complete && !interim ? "ok" : "partial",
          sessions, users, observedTransactions, observedRevenue: webRevenue, orders: null, revenue: null, scans: null,
          outcomeType: "observed_web", coverage: "ga4_data_api_web",
        });
      } else {
        const [utmSource, utmMedium, utmCampaign] = row.dimensionValues.slice(1).map(value => value.value ?? "");
        if ([utmSource, utmMedium, utmCampaign].some(value => !value || value.length > 250 || value !== value.trim() || missingTags.includes(value.toLowerCase()))) {
          omittedTags = true;
          continue;
        }
        const purchases = normalizeCount(metricValues.ecommercePurchases, "GA4.ecommercePurchases");
        const complete = sessions !== null && purchases !== null && webRevenue !== null;
        missingMetrics ||= !complete;
        if (sessions === null && purchases === null && webRevenue === null) continue;
        const externalId = stableKey(source, accountId, date, utmSource, utmMedium, utmCampaign);
        if (keys.has(externalId)) throw schemaError("GA4.utm_grain");
        keys.add(externalId);
        facts.webCampaigns.push({
          ...common, externalId, quality: complete && !interim ? "ok" : "partial",
          utmSource, utmMedium, utmCampaign, sessions, purchases, webRevenue,
        });
      }
      if (report === propertyReport && dates.has(date)) throw schemaError("GA4.daily_grain");
      dates.add(date);
    }
    if (dates.size < dateCount(range)) warnings.push(`GA4 returnerede ${report.label} for ${dates.size} af ${dateCount(range)} valgte datoer.`);
    if (missingMetrics) warnings.push(`Nogle ${report.label} fra GA4 mangler målinger.`);
    if (omittedTags) warnings.push("GA4 rækker med ufuldstændige eller ugyldige UTM-tags blev udeladt.");
  }
  if (config.ga4ShopHostname) {
    const hostname = config.ga4ShopHostname.toLowerCase();
    try {
      const shop = await loadShopFacts(client, hostname, range, observedAt, expectedMetadata);
      facts.business.push(...shop.facts);
      warnings.push(...shop.warnings);
    } catch (error) {
      if (!(error instanceof SourceError) || error.code === "cancelled" || runtime.signal?.aborted) throw error;
      warnings.push(`GA4-webshoptal for ${hostname} kunne ikke hentes. ${error.message}`);
    }
  }
  if (expectedMetadata && range.to >= Temporal.Instant.from(observedAt).toZonedDateTimeISO(expectedMetadata.timeZone).toPlainDate().toString()) {
    warnings.push("Dagens GA4-tal er foreløbige og kan ændre sig.");
  }
  return { facts, warnings };
}
