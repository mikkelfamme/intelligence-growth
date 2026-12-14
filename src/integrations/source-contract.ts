import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { z } from "zod";
import { workspaceConfig, workspacePrimaryGoogleAccount } from "../config/workspace";

export const SOURCE_PROVIDERS = [
  "bigquery", "google_ads", "ga4", "meta", "search_console", "microsoft_ads", "openai_ads", "pagespeed", "tickets", "parking", "manual",
] as const;
export type SourceProvider = typeof SOURCE_PROVIDERS[number];
export const BIGQUERY_SEARCH_ROWS_PER_RUN = 450_000;
/** Kontoen med konverteringshandlingerne (rollen primary). Navnet er bevaret af hensyn til eksisterende kode. */
export const GOOGLE_ADS_B2C_ACCOUNT = workspacePrimaryGoogleAccount;
export const GOOGLE_ADS_B2C_ACTION_SOURCE = "google_ads_b2c_actions";
export const GOOGLE_ADS_B2C_CONVERSION_ACTIONS = {
  purchase: `google_ads.purchase.${workspaceConfig.googleAdsPurchaseAction}`,
  storeVisits: `google_ads.store_visits.${workspaceConfig.googleAdsStoreVisitsAction}`,
} as const;

export class SourceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export const dateText = z.iso.date();
export const dateRangeSchema = z.object({ from: dateText, to: dateText }).refine(
  ({ from, to }) => from <= to && Date.parse(to) - Date.parse(from) <= 365 * 5 * 86_400_000,
  "Vælg en sammenhængende periode på højst fem år.",
);
export type SourceRange = z.infer<typeof dateRangeSchema>;

export const bigQueryMappingSchema = z.object({
  table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  dataset: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/).optional(),
  role: z.enum([
    "ga4", "paid_account", "google_segment", "meta_campaign", "gsc_site", "gsc_query", "gsc_page", "ga4_utm",
    "microsoft_account", "google_b2c_action",
  ]),
  optional: z.boolean().optional(),
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type BigQueryMapping = z.infer<typeof bigQueryMappingSchema>;

export const sourceConfigSchema = z.object({
  project: z.string().regex(/^[a-z][a-z0-9-]{4,62}$/).optional(),
  dataset: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/).optional(),
  region: z.string().regex(/^[A-Za-z0-9-]{2,40}$/).optional(),
  maxBytesPerQuery: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  dailyBytesLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  maxRequestsPerRun: z.number().int().positive().max(500).optional(),
  lookbackDays: z.number().int().nonnegative().max(365).optional(),
  mappings: z.array(bigQueryMappingSchema).min(1).max(12).optional(),
  activated: z.boolean().optional(),
  paused: z.boolean().optional(),
  property: z.string().max(500).optional(),
  attributionWindow: z.string().max(100).optional(),
  searchGrain: z.enum(["site", "page", "query"]).optional(),
  searchType: z.enum(["web", "image", "video", "news", "discover", "googleNews"]).optional(),
  ga4PropertyId: z.string().regex(/^\d{1,20}$/).optional(),
  ga4UtmOnly: z.boolean().optional(),
  ga4ShopHostname: z.hostname().max(253).optional(),
  sourceTimezone: z.string().max(100).optional(),
  ga4Timezone: z.string().max(100).optional(),
  metaTimezone: z.string().max(100).optional(),
  accountTimezones: z.record(z.string().regex(/^\d{10}$/), z.string().max(100)).optional(),
  googleAccounts: z.array(z.string().regex(/^\d{10}$/)).min(1).max(20).optional(),
  grantAccounts: z.array(z.string().regex(/^\d{10}$/)).max(20).optional(),
  metaAccount: z.string().regex(/^(act_)?\d{5,24}$/).optional(),
  metaAction: z.string().regex(/^[A-Za-z0-9_.]{1,100}$/).optional(),
  microsoftAdsAccount: z.string().regex(/^\d{1,20}$/).optional(),
  microsoftAdsCustomer: z.string().regex(/^\d{1,20}$/).optional(),
  openAiAdsAccount: z.string().trim().min(1).max(120).optional(),
  url: z.string().max(2000).optional(),
  failureFixture: z.enum(["authentication", "permission", "rate", "timeout", "schema", "pagination"]).optional(),
});
export type SourceConfig = z.input<typeof sourceConfigSchema>;

export type SourceStatus = "not_configured" | "configured" | "working" | "partial" | "stale"
  | "missing_permission" | "error" | "paused";
export interface SourceCapability {
  id: string;
  status: "supported" | "partial" | "unsupported" | "not_verified";
  detail: string;
}
export interface SourceVerification {
  provider: SourceProvider;
  status: SourceStatus;
  checkedAt: string;
  liveVerified: boolean;
  source: "provider" | "fixture" | "configuration";
  scopes: string[];
  capabilities: SourceCapability[];
  missing: string[];
  error?: { code: string; message: string; retryable: boolean; retryAfterMs?: number };
  metadata?: Record<string, unknown>;
}

interface RowBase {
  source: string;
  accountId: string;
  date: string;
  externalId: string;
  observedAt: string;
  sourceTimezone?: string;
  quality: "ok" | "partial" | "missing" | "stale" | "withheld";
}
export interface SourceMediaRow extends RowBase {
  campaignId?: string;
  campaignName?: string;
  campaignType?: string;
  product?: string;
  market?: string;
  channel: string;
  spend: string | null;
  impressions: number | null;
  clicks: number | null;
  currency?: string;
  funding: "cash" | "grant";
  grain: "account" | "campaign" | "campaign_segment";
  clickKind: string;
  device?: string;
  network?: string;
}
export interface SourceBusinessRow extends RowBase {
  product?: string;
  market?: string;
  orders: number | null;
  revenue: string | null;
  scans: number | null;
  currency: string;
  outcomeType: "observed_web" | "business_actual";
  coverage?: string;
  sessions?: number | null;
  users?: number | null;
  observedTransactions?: number | null;
  observedRevenue?: string | null;
}
export interface SourceSearchRow extends RowBase {
  property: string;
  page?: string;
  query?: string;
  searchType: string;
  grain: "site" | "page" | "query";
  impressions: number | null;
  clicks: number | null;
  position: string | null;
}
export interface SourceAttributionRow extends RowBase {
  campaignId?: string;
  grain: SourceMediaRow["grain"];
  conversionAction: string;
  attributionWindow: string;
  dateBasis: string;
  value: string | null;
  count: string | null;
  currency?: string;
}
export interface SourceWebCampaignRow extends RowBase {
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  currency: string;
  sessions: number | null;
  purchases: number | null;
  webRevenue: string | null;
}
export interface SourceGuestEvent {
  eventId: string;
  source: string;
  sourceEventId: string;
  schemaVersion: "1.0";
  type: "order_paid" | "order_refunded" | "visit_date_changed" | "ticket_scanned"
    | "membership_started" | "membership_renewed" | "membership_expired" | "consent_changed";
  occurredAt: string;
  receivedAt: string;
  subjectKey: string;
  orderKey?: string;
  ticketKey?: string;
  properties: Record<string, string | number | boolean | null>;
}
export interface SourceFacts {
  media: SourceMediaRow[];
  business: SourceBusinessRow[];
  search: SourceSearchRow[];
  attribution: SourceAttributionRow[];
  webCampaigns: SourceWebCampaignRow[];
  events: SourceGuestEvent[];
}
export type BigQueryAvailabilityEntry = {
  from: string | null;
  to: string | null;
  status: "available" | "empty" | "missing_access" | "not_found";
  message?: string;
};
export type BigQueryAvailability = Record<string, BigQueryAvailabilityEntry>;
export type MappingCoverage = Record<string, Omit<BigQueryAvailabilityEntry, "status"> & {
  status?: BigQueryAvailabilityEntry["status"];
  days: number;
  rows: number;
}>;
export interface SourceSync extends SourceFacts {
  provider: SourceProvider;
  source: "provider" | "fixture";
  // False until authorization, data definition, historical coverage and source-timezone are confirmed.
  liveVerified: boolean;
  coverageStatus: "complete" | "partial" | "missing";
  coveredFrom: string | null;
  coveredTo: string | null;
  missingDates: string[];
  warnings: string[];
  schemaFingerprints?: Record<string, string>;
  coverageByMapping?: MappingCoverage;
  cursor?: string;
  watermark?: string;
}

export interface SourceRuntime {
  env?: Readonly<Record<string, string | undefined>>;
  mode?: "demo" | "test" | "development" | "production";
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  signal?: AbortSignal;
  accessToken?: (scope: string) => Promise<string>;
  bigQueryQuotaProject?: string;
  reserveBigQueryBytes?: (bytes: number, dailyLimit: number) => Promise<void | ((billedBytes: number) => Promise<void>)>;
}

export const emptySourceFacts = (): SourceFacts => ({
  media: [], business: [], search: [], attribution: [], webCampaigns: [], events: [],
});

export function sourceFingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function stableKey(...segments: Array<string | number | undefined>) {
  return JSON.stringify(segments);
}

export function normalizeDecimal(input: unknown, field: string): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== "number" && typeof input !== "string") throw schemaError(field);
  if (typeof input === "string" && !/^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(input)) throw schemaError(field);
  let normalized: Decimal;
  try {
    normalized = new Decimal(input);
  } catch {
    throw schemaError(field);
  }
  if (!normalized.isFinite() || Math.abs(normalized.e) > 38) throw schemaError(field);
  return normalized.toFixed();
}

export function normalizePlatformObservation(input: unknown, field: string): string | null {
  const decimal = normalizeDecimal(input, field);
  // Position and platform attribution carry floating provider estimates. Actual
  // ledger amounts and currency precision are handled separately.
  return decimal === null ? null : new Decimal(decimal).toDecimalPlaces(8).toFixed();
}

export function normalizeCount(input: unknown, field: string): number | null {
  const value = normalizeDecimal(input, field);
  if (value === null) return null;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) throw schemaError(field);
  return count;
}

export function requiredString(input: unknown, field: string): string {
  if (typeof input !== "string" || input.length === 0) throw schemaError(field);
  return input;
}

export function currencyCode(input: unknown): string | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  if (typeof input !== "string" || !/^[A-Z]{3}$/.test(input)) throw schemaError("currency");
  return input;
}

/**
 * `detail` beskriver afvigelsen med feltsti og type, fx "jobReference.jobId: too_small".
 * Den må aldrig indeholde værdier eller rækker fra kilden.
 */
export function schemaError(field: string, detail?: string) {
  return new SourceError("schema_changed", `Kildens svar matcher ikke den låste kontrakt for ${field}.${detail ? ` Afvigelse: ${detail}.` : ""}`, 502);
}

export type ContractIssue = { path: string; code: string; expected?: string; received?: string };

/** Typen af en værdi uden selve værdien. */
export function valueType(value: unknown) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/** Zod-afvigelser som sti, kode, forventet og modtaget type. Værdier medtages aldrig. */
export function contractIssues(issues: readonly { path: readonly PropertyKey[]; code: string; expected?: unknown }[], input: unknown): ContractIssue[] {
  return issues.slice(0, 10).map(issue => {
    let current: unknown = input;
    for (const key of issue.path) current = current !== null && typeof current === "object" ? (current as Record<PropertyKey, unknown>)[key] : undefined;
    return {
      path: issue.path.map(String).join(".") || "(rod)",
      code: issue.code,
      ...(typeof issue.expected === "string" ? { expected: issue.expected } : {}),
      received: valueType(current),
    };
  });
}

/**
 * Logger et kontraktbrud til driftsloggen (kun struktur, aldrig værdier) og returnerer fejlen.
 * Fejlbeskeden får den første afvigelse med, så den kan ses direkte i appen.
 */
export function contractViolation(source: string, contract: string, details: { issues?: ContractIssue[]; [key: string]: unknown } = {}) {
  const first = details.issues?.[0];
  console.warn(JSON.stringify({ event: "source_contract_violation", source, contract, ...details }));
  return schemaError(contract, first ? `${first.path}: ${first.code}${first.expected ? ` (forventet ${first.expected}, fik ${first.received})` : ""}` : undefined);
}

export function runtimeMode(runtime: SourceRuntime) {
  return runtime.mode ?? runtime.env?.APP_MODE ?? process.env.APP_MODE ?? "development";
}

export function nowIso(runtime: SourceRuntime) {
  return (runtime.now?.() ?? new Date()).toISOString();
}

export function failUnconfigured(message: string): never {
  throw new SourceError("source_not_configured", message, 409);
}

export function parseSourceDate(input: unknown) {
  const result = dateText.safeParse(input);
  if (!result.success) throw schemaError("date");
  return result.data;
}

export function dateCount(range: SourceRange) {
  return (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000 + 1;
}

export function enumerateDays(range: SourceRange) {
  return Array.from({ length: dateCount(range) }, (_, offset) => (
    new Date(Date.parse(range.from) + offset * 86_400_000).toISOString().slice(0, 10)
  ));
}

export function sourceSyncSummary(range: SourceRange, facts: SourceFacts, warnings: string[] = []) {
  const dates = new Set([
    ...facts.media.map((row) => row.date),
    ...facts.business.map((row) => row.date),
    ...facts.search.map((row) => row.date),
    ...facts.webCampaigns.map((row) => row.date),
  ]);
  const missingDates = enumerateDays(range).filter((day) => !dates.has(day));
  const datesSorted = [...dates].sort();
  const coverageStatus = dates.size === 0 ? "missing" : missingDates.length || warnings.length ? "partial" : "complete";
  return {
    coverageStatus: coverageStatus as SourceSync["coverageStatus"],
    coveredFrom: datesSorted[0] ?? null,
    coveredTo: datesSorted.at(-1) ?? null,
    missingDates,
    warnings,
  };
}
