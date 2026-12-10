import { BIGQUERY_API, MART_MAPPING_CANDIDATES, syncBigQuery, verifyBigQuery } from "./bigquery";
import { BIGQUERY_READ_SCOPE, GOOGLE_ADS_SCOPE, SEARCH_CONSOLE_READ_SCOPE } from "./google-auth";
import { GA4_API, GA4_READ_SCOPE, syncGa4, verifyGa4 } from "./ga4";
import { GOOGLE_ADS_API, GOOGLE_ADS_RELEASE, syncGoogleAds, verifyGoogleAds } from "./google-ads";
import { META_API, syncMeta, verifyMeta } from "./meta";
import { MICROSOFT_ADS_API, MICROSOFT_ADS_SCOPE, syncMicrosoftAds, verifyMicrosoftAds } from "./microsoft-ads";
import { OPENAI_ADS_API, syncOpenAIAds, verifyOpenAIAds } from "./openai-ads";
import { SEARCH_CONSOLE_INSPECTION_API, syncSearchConsole, verifySearchConsole } from "./search-console";
import { PAGESPEED_API, VERIFIED_PARKING_LINK, checkPageSpeed, fetchParkingStatus } from "./seo";
import {
  SOURCE_PROVIDERS, SourceError, dateRangeSchema, emptySourceFacts, enumerateDays, nowIso, runtimeMode,
  sourceConfigSchema, sourceSyncSummary, stableKey, type SourceCapability, type SourceConfig, type SourceFacts,
  type SourceProvider, type SourceRange, type SourceRuntime, type SourceStatus, type SourceSync,
  type SourceVerification, type MappingCoverage,
} from "./source-contract";

export * from "./source-contract";

const labels: Record<SourceProvider, string> = {
  bigquery: "BigQuery", google_ads: "Google Ads", ga4: "GA4", meta: "Meta", search_console: "Search Console",
  microsoft_ads: "Bing Ads", openai_ads: "OpenAI Ads",
  pagespeed: "PageSpeed", tickets: "Billetsystem", parking: "Parkering", manual: "Manuelle data",
};
export const SOURCE_CAPABILITIES: Record<SourceProvider, ReadonlyArray<string>> = {
  bigquery: ["metadata", "read_only_reporting", "schema_fingerprint", "dry_run", "quota"],
  google_ads: ["account_metadata", "campaign_daily", "budget_draft", "search_exclusion_draft"],
  ga4: ["property", "observed_web", "utm_sessions"],
  meta: ["account_metadata", "campaign_daily", "attribution", "ad_set_exclusion_draft"],
  search_console: ["property", "search_history", "exact_url_inspection"],
  microsoft_ads: ["account_metadata", "campaign_daily"],
  openai_ads: ["account_metadata", "campaign_daily"],
  pagespeed: ["lighthouse_lab", "crux_field"],
  tickets: ["import_template", "map_events", "pseudonymization"],
  parking: ["official_link", "optional_availability"],
  manual: ["import_template", "validate", "commit"],
};

const scopedProviders: Partial<Record<SourceProvider, string[]>> = {
  bigquery: [BIGQUERY_READ_SCOPE, "bigquery.jobs.create", "bigquery.tables.get", "bigquery.tables.getData"],
  google_ads: [GOOGLE_ADS_SCOPE, "developer token", "ad account read"],
  ga4: [GA4_READ_SCOPE],
  meta: ["ads_read"],
  search_console: [SEARCH_CONSOLE_READ_SCOPE, "verified property"],
  microsoft_ads: [MICROSOFT_ADS_SCOPE, "developer token", "customer and account reporting access"],
  openai_ads: ["Advertiser API key", "selected ad account"],
  pagespeed: ["PageSpeed Insights API key"],
};

const aliases: Record<string, SourceProvider> = {
  "google-ads": "google_ads", google: "google_ads", "search-console": "search_console",
  gsc: "search_console", "page-speed": "pagespeed", ticketing: "tickets", "tickets-export": "tickets",
  "bing-ads": "microsoft_ads", bing: "microsoft_ads", "openai-ads": "openai_ads",
};

export function asSourceProvider(input: string): SourceProvider {
  const normalized = input.trim().toLowerCase();
  if ((SOURCE_PROVIDERS as readonly string[]).includes(normalized)) return normalized as SourceProvider;
  const alias = Object.hasOwn(aliases, normalized) ? aliases[normalized] : undefined;
  if (alias) return alias;
  throw new SourceError("unsupported_source", "Denne forbindelse har ingen runtimeadapter.", 422);
}

function positiveEnv(value: string | undefined) {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export function configuredSource(
  inputProvider: string,
  config: SourceConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SourceConfig {
  const provider = asSourceProvider(inputProvider);
  const shared: SourceConfig = { maxRequestsPerRun: positiveEnv(env.EXTERNAL_MAX_REQUESTS_PER_RUN) };
  let values: SourceConfig = {};
  switch (provider) {
    case "bigquery":
      values = {
        project: env.BIGQUERY_PROJECT_ID, dataset: env.BIGQUERY_DATASET,
        region: env.BIGQUERY_LOCATION, maxBytesPerQuery: positiveEnv(env.BIGQUERY_MAX_BYTES_PER_QUERY),
        dailyBytesLimit: positiveEnv(env.BIGQUERY_DAILY_BYTES_LIMIT), lookbackDays: 7,
        ...(env.BIGQUERY_DATASET === "marketing_mart" ? { mappings: MART_MAPPING_CANDIDATES } : {}),
      };
      break;
    case "google_ads":
      values = {
        googleAccounts: env.GOOGLE_ADS_ACCOUNT_IDS?.split(",").map((part) => part.trim()).filter(Boolean),
        lookbackDays: 14,
      };
      break;
    case "ga4":
      values = { ga4PropertyId: env.GA4_PROPERTY_ID, lookbackDays: 7 };
      break;
    case "meta":
      values = { metaAccount: env.META_ACCOUNT_ID, lookbackDays: 14 };
      break;
    case "search_console":
      values = { property: env.SEARCH_CONSOLE_PROPERTY, lookbackDays: 4 };
      break;
    case "microsoft_ads":
      values = { microsoftAdsAccount: env.MICROSOFT_ADS_ACCOUNT_ID, microsoftAdsCustomer: env.MICROSOFT_ADS_CUSTOMER_ID, lookbackDays: 7 };
      break;
    case "openai_ads":
      values = { openAiAdsAccount: env.OPENAI_ADS_ACCOUNT_ID, lookbackDays: 7 };
      break;
    case "pagespeed":
      values = { url: env.PAGESPEED_TEST_URL };
      break;
  }
  return sourceConfigSchema.parse({ ...shared, ...values, ...config });
}

function fixtureProblem(config: SourceConfig) {
  const problems: Record<NonNullable<SourceConfig["failureFixture"]>, SourceError> = {
    authentication: new SourceError("invalid_credentials", "Syntetisk 401 fra kilden.", 401),
    permission: new SourceError("missing_scope", "Syntetisk 403 fra kilden.", 403),
    rate: new SourceError("rate_limited", "Syntetisk 429 fra kilden.", 429, true, 1_000),
    timeout: new SourceError("source_timeout", "Syntetisk timeout fra kilden.", 504, true),
    schema: new SourceError("schema_changed", "Syntetisk ændring i kildefelter.", 502),
    pagination: new SourceError("incomplete_source", "Syntetisk ufuldstændig paginering.", 502, true),
  };
  if (config.failureFixture) throw problems[config.failureFixture];
}

function requiredSettings(provider: SourceProvider, config: SourceConfig, runtime: SourceRuntime) {
  const env = runtime.env ?? process.env;
  const missing: string[] = [];
  switch (provider) {
    case "bigquery":
      if (!config.project) missing.push("BIGQUERY_PROJECT_ID");
      if (!config.dataset) missing.push("BIGQUERY_DATASET");
      if (!config.region) missing.push("BIGQUERY_LOCATION");
      if (!runtime.accessToken && !env.GOOGLE_APPLICATION_CREDENTIALS && env.BIGQUERY_USE_ADC !== "true") {
        missing.push("BigQuery-runtimeidentitet via ADC eller workload identity");
      }
      break;
    case "google_ads":
      if (!config.googleAccounts?.length) missing.push("Google Ads-konto-id'er");
      if (!env.GOOGLE_ADS_DEVELOPER_TOKEN) missing.push("GOOGLE_ADS_DEVELOPER_TOKEN");
      if (!runtime.accessToken) {
        for (const key of ["GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN"]) {
          if (!env[key]) missing.push(key);
        }
      }
      break;
    case "ga4":
      if (!config.ga4PropertyId) missing.push("GA4-property-id");
      if (!runtime.accessToken && !env.GOOGLE_APPLICATION_CREDENTIALS && env.GA4_USE_ADC !== "true") {
        missing.push("Google-runtimeidentitet med analytics.readonly");
      }
      break;
    case "meta":
      if (!config.metaAccount) missing.push("Meta-annoncekonto-id");
      if (!env.META_ACCESS_TOKEN) missing.push("META_ACCESS_TOKEN med ads_read");
      break;
    case "search_console":
      if (!config.property) missing.push("SEARCH_CONSOLE_PROPERTY");
      if (!runtime.accessToken && !env.GOOGLE_APPLICATION_CREDENTIALS && env.SEARCH_CONSOLE_USE_ADC !== "true") {
        missing.push("Search Console-runtimeidentitet med verificeret property-adgang");
      }
      break;
    case "microsoft_ads":
      if (!config.microsoftAdsCustomer || !config.microsoftAdsAccount) missing.push("Bing-kunde-id og annoncekonto-id");
      for (const key of ["MICROSOFT_ADS_CLIENT_ID", "MICROSOFT_ADS_REFRESH_TOKEN", "MICROSOFT_ADS_DEVELOPER_TOKEN"]) {
        if (!env[key]) missing.push(key);
      }
      break;
    case "openai_ads":
      if (!env.OPENAI_ADS_API_KEY) missing.push("Annoncekontoens API-nøgle fra OpenAI Ads Manager");
      break;
    case "pagespeed":
      if (!env.PAGESPEED_API_KEY && !env.GOOGLE_PAGESPEED_API_KEY) missing.push("GOOGLE_PAGESPEED_API_KEY");
      if (!config.url) missing.push("Godkendt test-URL på akvarium.example");
      if (!config.activated) missing.push("Aktivér en konkret, afgrænset PageSpeed-test");
      break;
    case "tickets":
      if (!env.IDENTITY_HMAC_KEY || !env.IDENTITY_HMAC_KEY_VERSION) missing.push("Versioneret server-HMAC til billetidentiteter");
      missing.push("Verificeret leverandørskema og feltmapping");
      break;
    case "parking":
      if (!env.PARKING_API_URL || !env.PARKING_ALLOWED_HOSTS || !positiveEnv(env.PARKING_MAX_AGE_MINUTES)) {
        missing.push("Autoriseret parkeringsfeed, værtsnavn og udløbsregel");
      }
      break;
  }
  return missing;
}

function makeCapabilities(provider: SourceProvider, state: SourceCapability["status"], detail: string) {
  return SOURCE_CAPABILITIES[provider].map((id) => ({ id, status: state, detail }));
}

function verificationError(error: unknown) {
  if (error instanceof SourceError) return error;
  return new SourceError("source_error", "Kildekontrollen kunne ikke gennemføres.", 502);
}

export function sourceSetup(inputProvider: string, raw: SourceConfig = {}, runtime: SourceRuntime = {}): SourceVerification {
  const provider = asSourceProvider(inputProvider);
  const config = configuredSource(provider, raw, runtime.env);
  const fixture = ["demo", "test"].includes(runtimeMode(runtime));
  const missing = (provider === "manual" || fixture) ? [] : requiredSettings(provider, config, runtime);
  const status: SourceStatus = config.paused ? "paused"
    : (missing.length && provider !== "tickets" && provider !== "parking") ? "not_configured"
    : missing.length ? "partial" : "configured";
  return {
    provider, status, checkedAt: nowIso(runtime), liveVerified: false,
    source: fixture ? "fixture" : "configuration",
    scopes: scopedProviders[provider] ?? [],
    capabilities: makeCapabilities(provider, "not_verified", `Kontrollér ${labels[provider]}-forbindelsen.`),
    missing,
  };
}

export async function verifySource(
  inputProvider: string,
  raw: SourceConfig = {},
  runtime: SourceRuntime = {},
): Promise<SourceVerification> {
  const result = sourceSetup(inputProvider, raw, runtime);
  const { provider } = result;
  const config = configuredSource(provider, raw, runtime.env);
  if (config.paused) return result;

  try {
    if (result.source === "fixture") {
      fixtureProblem(config);
      return {
        ...result,
        status: "working",
        capabilities: makeCapabilities(provider, "supported", "Automatisk fixture. Runtimeadgang er ikke verificeret."),
        metadata: { fixture: true, label: labels[provider] },
      };
    }
    if (provider === "manual" || provider === "tickets") {
      return {
        ...result,
        status: result.missing.length ? "partial" : "working",
        capabilities: makeCapabilities(provider, "supported", provider === "tickets" ? "Importer autoriserede rækker med dokumenteret mapping." : "CSV-/Excel-import er tilgængelig."),
      };
    }
    if (provider === "parking" && result.missing.length) {
      return { ...result, metadata: { link: VERIFIED_PARKING_LINK }, capabilities: [
        { id: "official_link", status: "supported", detail: "Officiel vejvisning og parkering." },
        { id: "optional_availability", status: "not_verified", detail: "Tilslut en autoriseret tælling med kendt udløbstid." },
      ] };
    }
    if (result.missing.length) return result;
    let metadata: Record<string, unknown>;
    switch (provider) {
      case "bigquery":
        metadata = { ...await verifyBigQuery(config, runtime), apiVersion: BIGQUERY_API };
        return {
          ...result,
          source: "provider",
          status: "partial",
          capabilities: [
            { id: "metadata", status: "supported", detail: "Runtimeidentiteten læste metadata og validerede påkrævede felter." },
            { id: "read_only_reporting", status: "not_verified", detail: "Kør en afgrænset synkronisering for at verificere indhold og datodækning." },
            { id: "scope", status: "partial", detail: "Læsning af data, dækning og forventede omkostninger afstemmes ved første synkronisering." },
          ],
          metadata,
        };
      case "google_ads":
        metadata = { accounts: await verifyGoogleAds(config, runtime), apiVersion: GOOGLE_ADS_API, release: GOOGLE_ADS_RELEASE };
        break;
      case "ga4":
        metadata = { property: await verifyGa4(config, runtime), apiVersion: GA4_API };
        break;
      case "meta":
        metadata = { account: await verifyMeta(config, runtime), apiVersion: META_API };
        break;
      case "search_console":
        metadata = { property: await verifySearchConsole(config, runtime), apiVersion: SEARCH_CONSOLE_INSPECTION_API };
        break;
      case "microsoft_ads":
        metadata = { account: await verifyMicrosoftAds(config, runtime), apiVersion: MICROSOFT_ADS_API };
        break;
      case "openai_ads":
        metadata = { account: await verifyOpenAIAds(config, runtime), apiVersion: OPENAI_ADS_API };
        break;
      case "pagespeed":
        metadata = { observation: await checkPageSpeed(config.url!, "mobile", runtime), apiVersion: PAGESPEED_API };
        return { ...result, source: "provider", status: "working", liveVerified: true,
          capabilities: [
            { id: "lighthouse_lab", status: "supported", detail: "Verificeret, separat Lighthouse-laboratorieobservation." },
            { id: "crux_field", status: "partial", detail: "Feltmålinger findes kun ved tilstrækkelig dækning." },
          ], metadata };
      case "parking": {
        const observation = await fetchParkingStatus(runtime);
        return {
          ...result, source: "provider", status: observation.state === "fresh" ? "working" : "stale",
          liveVerified: observation.state === "fresh", metadata: observation,
          capabilities: makeCapabilities(provider, observation.state === "fresh" ? "supported" : "partial", "Vis tal inden for feedets godkendte udløbstid."),
        };
      }
    }
    return {
      ...result, source: "provider", status: "partial", metadata,
      capabilities: makeCapabilities(provider, "not_verified", "Kontoadgang er verificeret. Synkronisering og hver data-capability afstemmes særskilt."),
    };
  } catch (error) {
    const failure = verificationError(error);
    return {
      ...result,
      status: ["missing_scope", "invalid_credentials"].includes(failure.code) ? "missing_permission" : "error",
      error: { code: failure.code, message: failure.message, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs },
    };
  }
}

function syncFixture(provider: SourceProvider, config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  fixtureProblem(config);
  const facts = emptySourceFacts();
  const warnings = [];
  const now = nowIso(runtime);
  const dates = enumerateDays(range);
  let gaps = 0;
  for (const date of dates) {
    const dayNumber = Date.parse(date) / 86_400_000;
    const base = (dayNumber % 97 + 97) % 97;
    for (const channel of ["google_ads", "meta", "print", "streaming"]) {
      if (provider !== "bigquery" && provider !== channel && !(provider === "manual" && ["print", "streaming"].includes(channel))) continue;
      if ((channel === "google_ads" && base % 17 === 0) || (channel === "meta" && base % 13 === 0)) {
        gaps += 1;
        continue;
      }
      const spend = String(40 + base + (channel === "google_ads" ? 125 : 25));
      const accountId = `fixture_${channel}`;
      const campaignId = `fixture_${channel}_campaign`;
      facts.media.push({
        source: channel, accountId, date, campaignId,
        campaignName: `Eksempelkampagne ${labels[channel as SourceProvider] ?? channel}`,
        externalId: stableKey(channel, accountId, date, campaignId),
        observedAt: now, sourceTimezone: "Europe/Copenhagen", quality: "ok", grain: "campaign",
        product: "dagsbillet", market: "DK", channel, spend, currency: "DKK", funding: "cash",
        impressions: 2500 + base * 100, clicks: channel === "print" ? null : 110 + base,
        clickKind: channel === "meta" ? "meta_all_clicks" : "fixture_link_clicks",
      });
    }
    if (provider === "bigquery") facts.business.push({
      source: "ga4", accountId: "fixture_ga4", date, externalId: stableKey("ga4_fixture", date),
      observedAt: now, sourceTimezone: "Europe/Copenhagen", quality: "ok", currency: "DKK",
      orders: null, scans: null, revenue: null, outcomeType: "observed_web",
      sessions: 3050 + 3 * base, users: 2300 + base, observedTransactions: 25 + base,
      observedRevenue: String((25 + base) * 400), coverage: "demonstrationsdata",
    });
    if (provider === "bigquery" || provider === "search_console") facts.search.push({
      source: "search_console", accountId: "sc-domain:akvarium.example", date, externalId: stableKey("search_console_fixture", date),
      observedAt: now, sourceTimezone: "America/Los_Angeles", quality: "ok", property: "sc-domain:akvarium.example",
      grain: "site", searchType: "web", position: "7.8", clicks: 400 + base * 2, impressions: 6000 + base * 9,
    });
  }
  if (gaps) warnings.push(`${gaps} syntetiske Google Ads-/Meta-dage mangler for at afprøve delvis dækning.`);
  return { facts, warnings };
}

export async function syncSource(
  inputProvider: string,
  raw: SourceConfig,
  selectedRange: SourceRange,
  runtime: SourceRuntime = {},
): Promise<SourceSync> {
  const provider = asSourceProvider(inputProvider);
  const config = configuredSource(provider, raw, runtime.env);
  const range = dateRangeSchema.parse(selectedRange);
  if (config.paused) throw new SourceError("source_paused", "Forbindelsen er sat på pause.", 409);
  if (["demo", "test"].includes(runtimeMode(runtime))) {
    const { facts, warnings } = syncFixture(provider, config, range, runtime);
    return { provider, ...facts, ...sourceSyncSummary(range, facts, warnings), source: "fixture", liveVerified: false };
  }
  if (!config.activated) throw new SourceError("source_not_activated", "Aktivér den valgte læseforbindelse før planlagt synkronisering.", 409);
  const missing = requiredSettings(provider, config, runtime);
  if (missing.length) throw new SourceError("source_not_configured", `Opsætning kræves. Mangler ${missing.join(", ")}.`, 409);
  let result: { facts: SourceFacts; warnings: string[]; schemaFingerprints?: Record<string, string>; coverageByMapping?: MappingCoverage };
  switch (provider) {
    case "bigquery":
      result = await syncBigQuery(config, range, runtime);
      break;
    case "google_ads":
      result = await syncGoogleAds(config, range, runtime);
      break;
    case "ga4":
      result = await syncGa4(config, range, runtime);
      break;
    case "meta":
      result = await syncMeta(config, range, runtime);
      break;
    case "search_console":
      result = await syncSearchConsole(config, range, runtime);
      break;
    case "microsoft_ads":
      result = await syncMicrosoftAds(config, range, runtime);
      break;
    case "openai_ads":
      result = await syncOpenAIAds(config, range, runtime);
      break;
    default:
      throw new SourceError("unsupported_source_sync", "Brug den særskilte kontrol eller importfunktion for denne kilde.", 422);
  }
  const summary = sourceSyncSummary(range, result.facts, result.warnings);
  return {
    provider, ...result.facts, ...summary,
    source: "provider",
    liveVerified: summary.coverageStatus === "complete",
    schemaFingerprints: result.schemaFingerprints,
    coverageByMapping: result.coverageByMapping,
    watermark: summary.coveredTo ?? undefined,
  };
}
