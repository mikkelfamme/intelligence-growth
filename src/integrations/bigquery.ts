import { workspaceGrantAccounts } from "../config/workspace";
import Decimal from "decimal.js";
import { z } from "zod";
import { BIGQUERY_READ_SCOPE, googleAccessToken } from "./google-auth";
import { requestJson } from "./http";
import {
  BIGQUERY_SEARCH_ROWS_PER_RUN, GOOGLE_ADS_B2C_ACCOUNT, GOOGLE_ADS_B2C_ACTION_SOURCE, GOOGLE_ADS_B2C_CONVERSION_ACTIONS,
  SourceError, currencyCode, dateCount, emptySourceFacts, enumerateDays, failUnconfigured, normalizeCount,
  normalizeDecimal, normalizePlatformObservation, nowIso, parseSourceDate, requiredString, sourceFingerprint,
  contractIssues, contractViolation, valueType,
  stableKey, type BigQueryAvailability, type BigQueryAvailabilityEntry, type BigQueryMapping, type SourceAttributionRow, type SourceConfig,
  type MappingCoverage, type SourceFacts, type SourceMediaRow, type SourceRange, type SourceRuntime,
} from "./source-contract";

type MappingRole = BigQueryMapping["role"];
type DataRow = Record<string, unknown>;

const baseUrl = "https://bigquery.googleapis.com/bigquery/v2";
const maxRows = 75_000;

export const BIGQUERY_API = "v2";
export const BIGQUERY_DISCOVERY_REVISION = "20261117";

export const MART_MAPPING_CANDIDATES: BigQueryMapping[] = [
  { table: "vw_control_center_business_daily", role: "ga4" },
  { table: "vw_control_center_paid_daily", role: "paid_account" },
  { table: "vw_control_center_paid_google_segmented", role: "google_segment" },
  { table: "meta_campaign_daily", role: "meta_campaign" },
  { table: "gsc_daily", role: "gsc_site" },
];

/**
 * Konverteringstabellen fra Google Ads-overførslen til BigQuery. Tabellens suffiks er overførslens
 * kunde-id: managerkontoen (MCC), når overførslen kører fra en MCC, ellers kontoen selv.
 * WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID angiver suffikset; uden den bruges den primære konto
 * fra WORKSPACE_GOOGLE_ADS_ACCOUNTS. Uden et gyldigt id springes tabellen over.
 */
export function googleAdsConversionTable(transferCustomerId: string | undefined, primaryAccount: string) {
  const id = (transferCustomerId?.trim() || primaryAccount).replace(/[-\s]/g, "");
  return /^\d{10}$/.test(id) ? `p_ads_AccountConversionStats_${id}` : null;
}

export const GOOGLE_ADS_CONVERSION_TABLE = googleAdsConversionTable(process.env.WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID, GOOGLE_ADS_B2C_ACCOUNT);

export const WORKSPACE_MAPPINGS: BigQueryMapping[] = [
  ...MART_MAPPING_CANDIDATES,
  { table: "gsc_query_daily", role: "gsc_query" },
  { table: "gsc_page_daily", role: "gsc_page" },
  { table: "vw_utm_campaign_daily", role: "ga4_utm" },
  { table: "campaign_performance_daily", dataset: "microsoft_ads", role: "microsoft_account", optional: true },
  ...(GOOGLE_ADS_CONVERSION_TABLE
    ? [{ table: GOOGLE_ADS_CONVERSION_TABLE, dataset: "google_ads", role: "google_b2c_action", optional: true } satisfies BigQueryMapping]
    : []),
];

const countTypes = ["INTEGER", "INT64", "NUMERIC", "BIGNUMERIC", "DECIMAL", "BIGDECIMAL"];
const decimalTypes = [...countTypes, "FLOAT", "FLOAT64"];
const b2cActionResources = new Map(Object.values(GOOGLE_ADS_B2C_CONVERSION_ACTIONS).map(action => [
  `customers/${GOOGLE_ADS_B2C_ACCOUNT}/conversionActions/${action.split(".").at(-1)}`, action,
]));
const b2cActionFields = {
  segments_date: ["DATE"], customer_id: ["INTEGER", "INT64"], segments_conversion_action: ["STRING"],
  metrics_conversions: decimalTypes, metrics_conversions_value: decimalTypes,
};
const deliveryFields = {
  date: ["DATE"], impressions: countTypes, clicks: countTypes,
};
const searchFields = {
  ...deliveryFields, site_url: ["STRING"], search_type: ["STRING"], average_position: decimalTypes,
};
const utmDimensions = ["utm_source", "utm_medium", "utm_campaign"] as const;
const fieldTypes: Record<MappingRole, Record<string, string[]>> = {
  ga4: {
    date: ["DATE"], sessions: countTypes, users: countTypes, transactions: countTypes,
    revenue_dkk: decimalTypes, metric_class: ["STRING"], source_status: ["STRING"], loaded_at: ["TIMESTAMP"],
  },
  paid_account: {
    ...deliveryFields, platform: ["STRING"], account_id: ["STRING"], currency: ["STRING"], spend: decimalTypes,
    platform_conversions: decimalTypes, platform_conversion_value: decimalTypes,
  },
  google_segment: {
    ...deliveryFields, account_id: ["STRING"], currency: ["STRING"], campaign_id: ["STRING"],
    campaign_name: ["STRING"], campaign_type: ["STRING"], device: ["STRING"], ad_network: ["STRING"],
    spend: decimalTypes, platform_conversions: decimalTypes, platform_conversion_value: decimalTypes,
  },
  meta_campaign: {
    ...deliveryFields, campaign_id: ["STRING"], campaign_name: ["STRING"], spend_dkk: decimalTypes,
    purchases: decimalTypes, purchase_value_dkk: decimalTypes,
  },
  microsoft_account: { date: ["DATE"], account_id: ["STRING"], clicks: countTypes, spend: decimalTypes },
  google_b2c_action: {
    date: ["DATE"], account_id: ["STRING"], action: ["STRING"], conversions: decimalTypes, value: decimalTypes,
  },
  gsc_site: searchFields,
  gsc_query: { ...searchFields, query: ["STRING"] },
  gsc_page: { ...searchFields, url: ["STRING"] },
  ga4_utm: {
    date: ["DATE"], utm_source: ["STRING"], utm_medium: ["STRING"], utm_campaign: ["STRING"],
    sessions: countTypes, transactions: countTypes, purchase_revenue_dkk: decimalTypes,
  },
};

const columnSchema = z.object({ name: z.string(), type: z.string(), mode: z.string().optional() });
const columns = z.object({ fields: z.array(columnSchema).min(1) });
const tableSchema = z.object({
  schema: columns,
  location: z.string().optional(),
  lastModifiedTime: z.string().optional(),
  view: z.object({ query: z.string() }).optional(),
});
const queryErrorSchema = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })) }) });
// Kontrakten følger BigQuery v2 QueryResponse/GetQueryResultsResponse (discovery-dokumentet).
// Ukendte felter (kind, queryId, cacheHit, totalSlotMs, creationTime …) ignoreres.
const jobSchema = z.object({
  // Dry runs og forespørgsler uden job (JOB_CREATION_OPTIONAL) har et jobReference uden job-id,
  // eller med et tomt job-id. Begge betyder »intet job at hente resultater fra«.
  jobReference: z.object({
    jobId: z.string().optional().transform(value => value || undefined),
    location: z.string().optional(),
  }).optional(),
  jobComplete: z.boolean().optional(),
  errors: z.array(z.unknown()).optional(),
  totalBytesProcessed: z.string().optional(),
  totalBytesBilled: z.unknown().optional(),
  // TableSchema.fields er valgfrit i API'et. loadQuery kræver felter, før rækker læses.
  schema: z.object({ fields: z.array(columnSchema).optional() }).optional(),
  pageToken: z.string().optional(),
  rows: z.array(z.object({ f: z.array(z.object({ v: z.unknown() })) })).optional(),
  totalRows: z.string().optional(),
});

/** Kontraktbrud fra BigQuery: logges med struktur (stier, typer, job-reference), aldrig værdier eller rækker. */
function violation(contract: string, details: Parameters<typeof contractViolation>[2] = {}) {
  return contractViolation("bigquery", contract, details);
}

function responseShape(input: unknown) {
  const object = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  const reference = object?.jobReference !== null && typeof object?.jobReference === "object" ? object.jobReference as Record<string, unknown> : undefined;
  return {
    received: valueType(input),
    keys: object ? Object.keys(object).sort() : [],
    jobReference: reference ? {
      jobId: typeof reference.jobId === "string" ? reference.jobId || "(tom)" : valueType(reference.jobId),
      location: typeof reference.location === "string" ? reference.location : valueType(reference.location),
    } : valueType(object?.jobReference),
    jobComplete: object ? (typeof object.jobComplete === "boolean" ? object.jobComplete : valueType(object.jobComplete)) : "undefined",
  };
}

function extractFields(schema: z.infer<typeof columns>, role: MappingRole, metadata = false) {
  const actual = new Map(schema.fields.map((column) => [column.name, column.type.toUpperCase()]));
  const fields = metadata && role === "google_b2c_action" ? b2cActionFields
    : metadata && role === "gsc_query" ? { ...fieldTypes[role], is_anonymized_query: ["BOOLEAN", "BOOL"] }
      : fieldTypes[role];
  for (const [name, types] of Object.entries(fields)) {
    const type = actual.get(name);
    if (!type || !types.includes(type)) {
      throw violation(`${role}.${name}`, { issues: [{ path: name, code: type ? "invalid_type" : "missing_column", expected: types.join("|"), received: type ?? "mangler" }] });
    }
  }
}

function queryOptions(config: SourceConfig) {
  if (!config.project || !config.dataset || !config.region) {
    return failUnconfigured("Angiv BigQuery-projekt, datasæt og verificeret region.");
  }
  const configuredMappings = config.mappings ?? (config.dataset === "marketing_mart" ? MART_MAPPING_CANDIDATES : []);
  const mappings = config.googleAccounts && !config.googleAccounts.includes(GOOGLE_ADS_B2C_ACCOUNT)
    ? configuredMappings.filter(({ role }) => role !== "google_b2c_action")
    : configuredMappings;
  if (!mappings.length) return failUnconfigured("Tilføj mindst én eksplicit BigQuery-kildemapping.");
  const roles = new Set(mappings.map(({ role }) => role));
  const tables = new Set(mappings.map(({ table }) => table));
  if (roles.size !== mappings.length || tables.size !== mappings.length) {
    throw new SourceError("invalid_source_mapping", "Hver BigQuery-kilderolle og tabel skal være entydig.");
  }
  return {
    project: config.project, dataset: config.dataset, region: config.region, mappings,
    googleAccounts: config.googleAccounts, property: config.property, microsoftAdsAccount: config.microsoftAdsAccount,
  };
}

class Client {
  private requests = 0;
  private token?: string;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {}

  async send(path: string, body?: object) {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? 80)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for BigQuery API-kald.", 429);
    }
    this.token ??= await googleAccessToken(BIGQUERY_READ_SCOPE, this.runtime);
    return requestJson(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(this.runtime.bigQueryQuotaProject ? { "x-goog-user-project": this.runtime.bigQueryQuotaProject } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, {
      fetch: this.runtime.fetch, signal: this.runtime.signal, timeoutMs: 16_000,
      classifyError: (payload, response) => {
        if (response.status !== 400) return undefined;
        const parsed = queryErrorSchema.safeParse(payload);
        if (parsed.success && parsed.data.error.errors.some(({ reason }) => reason === "bytesBilledLimitExceeded")) {
          return new SourceError("query_budget_reached", "BigQuery-forespørgslen overskred loftet for fakturerede byte.", 429);
        }
        return undefined;
      },
    });
  }
}

function optionalFailure(mapping: BigQueryMapping, error: unknown): BigQueryAvailabilityEntry {
  if (!mapping.optional || !(error instanceof SourceError)) throw error;
  const identity = mapping.dataset ? `${mapping.dataset}.${mapping.table}` : mapping.table;
  if (error.code === "missing_scope") {
    return { from: null, to: null, status: "missing_access", message: `BigQuery mangler læseadgang til ${identity}.` };
  }
  if (error.code === "source_not_found") {
    return { from: null, to: null, status: "not_found", message: `BigQuery kunne ikke finde ${identity}.` };
  }
  throw error;
}

async function inspectTables(client: Client, options: ReturnType<typeof queryOptions>) {
  const tables: Record<string, { fingerprint: string; fields: z.infer<typeof columns>["fields"]; modifiedAt?: string }> = Object.create(null);
  const unavailable: BigQueryAvailability = Object.create(null);
  for (const mapping of options.mappings) {
    const { table, role, expectedFingerprint } = mapping;
    const path = `/projects/${options.project}/datasets/${mapping.dataset ?? options.dataset}/tables/${table}`;
    const candidate = await client.send(path).catch(error => {
      unavailable[table] = optionalFailure(mapping, error);
      return null;
    });
    if (unavailable[table]) continue;
    const parsed = tableSchema.safeParse(candidate);
    if (!parsed.success) {
      throw violation(`BigQuery.${table}`, { step: "table_metadata", table, issues: contractIssues(parsed.error.issues, candidate), ...responseShape(candidate) });
    }
    const metadata = parsed.data;
    if (metadata.location && metadata.location.toLowerCase() !== options.region.toLowerCase()) {
      throw new SourceError("source_region_mismatch", "BigQuery-kildens faktiske region afviger fra den valgte.", 422);
    }
    extractFields(metadata.schema, role, true);
    const fingerprint = sourceFingerprint({
      fields: [...metadata.schema.fields].sort((a, b) => a.name.localeCompare(b.name)),
      view: metadata.view?.query,
    });
    if (expectedFingerprint && expectedFingerprint !== fingerprint) {
      throw violation(`${table}.fingerprint`, { step: "table_metadata", table, expectedFingerprint, fingerprint, columns: metadata.schema.fields.map(({ name, type }) => `${name}:${type}`) });
    }
    tables[table] = { fingerprint, fields: metadata.schema.fields, modifiedAt: metadata.lastModifiedTime };
  }
  return { tables, unavailable };
}

export async function verifyBigQuery(config: SourceConfig, runtime: SourceRuntime) {
  const options = queryOptions(config);
  const { tables, unavailable } = await inspectTables(new Client(config, runtime), options);
  return {
    region: options.region,
    tables,
    ...(Object.keys(unavailable).length ? { unavailable } : {}),
    mappings: options.mappings.map((mapping) => ({
      ...mapping,
      expectedFingerprint: tables[mapping.table]?.fingerprint ?? mapping.expectedFingerprint,
    })),
  };
}

function scopedQuery(config: ReturnType<typeof queryOptions>, mapping: BigQueryMapping, range: SourceRange) {
  const { role } = mapping;
  const dateColumn = role === "google_b2c_action" ? "_PARTITIONDATE" : "date";
  const filters = [`${dateColumn} BETWEEN @range_start AND @range_end`];
  const queryParameters: Array<{
    name: string;
    parameterType: { type: "DATE" | "STRING" } | { type: "ARRAY"; arrayType: { type: "STRING" } };
    parameterValue: { value: string } | { arrayValues: { value: string }[] };
  }> = [
    { name: "range_start", parameterType: { type: "DATE" }, parameterValue: { value: range.from } },
    { name: "range_end", parameterType: { type: "DATE" }, parameterValue: { value: range.to } },
  ];
  if (config.googleAccounts?.length && (role === "google_segment" || role === "paid_account")) {
    filters.push(role === "paid_account"
      ? "(platform <> 'Google Ads' OR account_id IN UNNEST(@google_account_ids))"
      : "account_id IN UNNEST(@google_account_ids)");
    queryParameters.push({
      name: "google_account_ids", parameterType: { type: "ARRAY", arrayType: { type: "STRING" } },
      parameterValue: { arrayValues: config.googleAccounts.map((value) => ({ value })) },
    });
  }
  if (config.property && (role === "gsc_site" || role === "gsc_query" || role === "gsc_page")) {
    filters.push("site_url = @site_property");
    queryParameters.push({ name: "site_property", parameterType: { type: "STRING" }, parameterValue: { value: config.property } });
  }
  if (role === "gsc_query" || role === "gsc_page") {
    const dimension = role === "gsc_query" ? "`query`" : "url";
    filters.push(`NULLIF(TRIM(${dimension}), '') IS NOT NULL`);
    if (role === "gsc_query") filters.push("is_anonymized_query IS FALSE", "`query` <> '(anonymized)'");
  }
  if (role === "ga4_utm") {
    filters.push(...utmDimensions.map((field) => `NULLIF(TRIM(${field}), '') <> '(not set)'`));
  }
  if (role === "microsoft_account") {
    filters.push("NULLIF(TRIM(account_id), '') IS NOT NULL");
    if (config.microsoftAdsAccount) {
      filters.push("account_id = @microsoft_account_id");
      queryParameters.push({ name: "microsoft_account_id", parameterType: { type: "STRING" }, parameterValue: { value: config.microsoftAdsAccount } });
    }
  }
  if (role === "google_b2c_action") {
    filters.push("segments_date = _PARTITIONDATE", `customer_id = ${GOOGLE_ADS_B2C_ACCOUNT}`,
      `segments_conversion_action IN (${[...b2cActionResources.keys()].map(resource => `'${resource}'`).join(", ")})`);
  }
  return {
    from: `\`${config.project}.${mapping.dataset ?? config.dataset}.${mapping.table}\` WHERE ${filters.join(" AND ")}`,
    queryParameters,
  };
}

function queryInput(
  config: ReturnType<typeof queryOptions>,
  mapping: BigQueryMapping,
  range: SourceRange,
  cap: number,
  boundsOnly = false,
) {
  const { role } = mapping;
  const { from, queryParameters } = scopedQuery(config, mapping, range);

  let projection = Object.keys(fieldTypes[role]).join(", ");
  let groupBy = "";
  if (boundsOnly) {
    const dateColumn = role === "google_b2c_action" ? "segments_date" : "date";
    projection = `MIN(${dateColumn}) AS first_date, MAX(${dateColumn}) AS last_date`;
  } else if (role === "gsc_query" || role === "gsc_page") {
    const dimension = role === "gsc_query" ? "`query`" : "url";
    projection = `date, site_url, LOWER(search_type) AS search_type, ${dimension},
      SUM(impressions) AS impressions, SUM(clicks) AS clicks,
      IF(COUNTIF(impressions > 0 AND average_position IS NULL) > 0, NULL,
        SAFE_DIVIDE(SUM(average_position * impressions), SUM(impressions))) AS average_position`;
    groupBy = " GROUP BY 1, 2, 3, 4";
  } else if (role === "ga4_utm") {
    projection = `date, ${utmDimensions.join(", ")}, SUM(sessions) AS sessions, SUM(transactions) AS transactions,
      SUM(ROUND(CAST(purchase_revenue_dkk AS NUMERIC), 2)) AS purchase_revenue_dkk`;
    groupBy = " GROUP BY date, " + utmDimensions.join(", ");
  } else if (role === "microsoft_account") {
    projection = "date, account_id, SUM(clicks) AS clicks, SUM(spend) AS spend";
    groupBy = " GROUP BY date, account_id";
  } else if (role === "google_b2c_action") {
    projection = `segments_date AS date, CAST(customer_id AS STRING) AS account_id, segments_conversion_action AS action,
      SUM(metrics_conversions) AS conversions, SUM(metrics_conversions_value) AS value`;
    groupBy = " GROUP BY segments_date, customer_id, segments_conversion_action";
  }

  return {
    query: `SELECT ${projection} FROM ${from}${groupBy}`,
    useLegacySql: false,
    parameterMode: "NAMED",
    queryParameters,
    location: config.region,
    maximumBytesBilled: String(cap),
    timeoutMs: 8_000,
    maxResults: boundsOnly ? 1 : 10_000,
  };
}

function parseJob(input: unknown, step: "dry_run" | "query" | "poll" | "page") {
  const parsed = jobSchema.safeParse(input);
  if (!parsed.success) {
    throw violation("BigQuery.results", { step, issues: contractIssues(parsed.error.issues, input), ...responseShape(input) });
  }
  if (parsed.data.errors?.length) {
    throw new SourceError("incomplete_source", "BigQuery meldte en fejl i forespørgslen. Det gyldige snapshot er bevaret.", 502);
  }
  return parsed.data;
}

function queryRanges(range: SourceRange, role: MappingRole) {
  // Search Console keyword exports exceed the BigQuery result limit for a typical month.
  // Page exports have fewer rows but require more bytes for a long date range.
  const size = role === "gsc_query" ? 14 : role === "gsc_page" ? 28 : undefined;
  if (!size || dateCount(range) <= size) return [range];
  const days = enumerateDays(range);
  const batches: SourceRange[] = [];
  for (let start = 0; start < days.length; start += size) {
    batches.push({ from: days[start], to: days[Math.min(start + size, days.length) - 1] });
  }
  return batches;
}

function recordRows(
  result: z.infer<typeof jobSchema>,
  columnsList: z.infer<typeof columns>["fields"],
) {
  return (result.rows ?? []).map(({ f }) => {
    if (f.length !== columnsList.length) {
      throw violation("BigQuery.row", { issues: [{ path: "rows.f", code: "column_count", expected: String(columnsList.length), received: String(f.length) }] });
    }
    return Object.fromEntries(columnsList.map((column, index) => [column.name, f[index].v]));
  });
}

async function loadQuery(
  client: Client,
  options: ReturnType<typeof queryOptions>,
  input: ReturnType<typeof queryInput>,
  cap: number,
  dailyLimit: number,
  runtime: SourceRuntime,
  validateSchema: (schema: z.infer<typeof columns>) => void,
) {
  const path = `/projects/${options.project}/queries`;
  const dryRun = parseJob(await client.send(path, { ...input, dryRun: true }), "dry_run");
  const estimated = dryRun.totalBytesProcessed ? Number(dryRun.totalBytesProcessed) : null;
  if (estimated === null || !Number.isSafeInteger(estimated) || estimated < 0) {
    throw violation("BigQuery.totalBytesProcessed", { step: "dry_run", issues: [{ path: "totalBytesProcessed", code: dryRun.totalBytesProcessed === undefined ? "missing" : "invalid_format", expected: "heltal som tekst", received: valueType(dryRun.totalBytesProcessed) }] });
  }
  if (estimated > cap) throw new SourceError("query_budget_reached", "BigQuery dry run overskred loftet pr. forespørgsel.", 429);
  if (!runtime.reserveBigQueryBytes) return failUnconfigured("BigQuery kræver et vedvarende budgetregister til byteforbrug.");
  const settle = await runtime.reserveBigQueryBytes(cap, dailyLimit);

  let job = parseJob(await client.send(path, input), "query");
  const billed = job.totalBytesBilled;
  if (settle && job.jobComplete === true && typeof billed === "string" && /^\d+$/.test(billed)) {
    const bytes = Number(billed);
    if (Number.isSafeInteger(bytes) && bytes <= cap) {
      await settle(bytes).catch(() => undefined);
    }
  }
  const ref = job.jobReference;
  const resultPath = ref?.jobId
    ? `${path}/${encodeURIComponent(ref.jobId)}?location=${encodeURIComponent(ref.location ?? options.region)}&maxResults=${input.maxResults}&timeoutMs=5000`
    : null;
  for (let poll = 0; job.jobComplete === false && poll < 15 && resultPath; poll += 1) {
    job = parseJob(await client.send(resultPath), "poll");
  }
  if (job.jobComplete !== true) {
    throw new SourceError("incomplete_source", "BigQuery-jobbet leverede ikke et komplet svar.", 502, true);
  }
  // Et færdigt job skal beskrive sine kolonner. Uden dem kan rækkerne ikke læses sikkert.
  if (!job.schema?.fields?.length) {
    throw violation("BigQuery.schema", { step: "query", issues: [{ path: "schema.fields", code: job.schema ? "too_small" : "missing", expected: "array med mindst én kolonne", received: job.schema ? valueType(job.schema.fields) : "undefined" }], jobComplete: job.jobComplete, jobReference: { jobId: job.jobReference?.jobId ? "sat" : "mangler" } });
  }
  const schema = { fields: job.schema.fields };
  validateSchema(schema);
  const selectedColumns = schema.fields;
  const rows: DataRow[] = recordRows(job, selectedColumns);
  const expectedRows = job.totalRows === undefined ? null : Number(job.totalRows);
  if (expectedRows !== null && (!Number.isSafeInteger(expectedRows) || expectedRows < 0 || expectedRows > maxRows)) {
    throw new SourceError("source_response_limit", "BigQuery-resultatet er for stort til denne kørsel.", 413);
  }
  const pageTokens = new Set<string>();
  for (let page = 0; job.pageToken; page += 1) {
    if (!resultPath || page >= 49 || pageTokens.has(job.pageToken)) {
      throw new SourceError("incomplete_source", "BigQuery returnerede ufuldstændig paginering.", 502, true);
    }
    pageTokens.add(job.pageToken);
    job = parseJob(await client.send(`${resultPath}&pageToken=${encodeURIComponent(job.pageToken)}`), "page");
    if (job.jobComplete !== true) throw new SourceError("incomplete_source", "En BigQuery-side er ufuldstændig.", 502, true);
    if (job.schema?.fields && JSON.stringify(job.schema.fields) !== JSON.stringify(selectedColumns)) {
      throw violation("BigQuery.page_schema", { step: "page", columns: selectedColumns.map(({ name, type }) => `${name}:${type}`), pageColumns: job.schema.fields.map(({ name, type }) => `${name}:${type}`) });
    }
    rows.push(...recordRows(job, selectedColumns));
    if (rows.length > maxRows) throw new SourceError("source_response_limit", "Afgræns BigQuery-perioden og kør igen.", 413);
  }
  if (expectedRows !== null && rows.length !== expectedRows) {
    throw new SourceError("incomplete_source", "BigQuery-rækkeantallet kunne ikke afstemmes.", 502, true);
  }
  return rows;
}

function validateBoundsSchema(schema: z.infer<typeof columns>) {
  const fields = new Map(schema.fields.map(({ name, type }) => [name, type.toUpperCase()]));
  if (schema.fields.length !== 2 || fields.get("first_date") !== "DATE" || fields.get("last_date") !== "DATE") {
    throw violation("BigQuery.coverage", { step: "bounds_schema", columns: schema.fields.map(({ name, type }) => `${name}:${type}`), issues: [{ path: "schema.fields", code: "unexpected_columns", expected: "first_date:DATE,last_date:DATE" }] });
  }
}

async function findMappingBounds(loadBounds: (range: SourceRange) => Promise<BigQueryAvailabilityEntry>): Promise<BigQueryAvailabilityEntry> {
  // Keep the full legal DATE domain. Expensive queries can search each edge in
  // narrower ranges while preserving the original partition limit and quota.
  const fullRange = { from: "0001-01-01", to: "9999-12-31" };
  const probed = new Map<string, BigQueryAvailabilityEntry | null>();
  async function probe(range: SourceRange) {
    const key = `${range.from}:${range.to}`;
    const previous = probed.get(key);
    if (previous !== undefined) return previous;
    const result = await loadBounds(range).catch(error => {
      if (error instanceof SourceError && error.code === "query_budget_reached" && range.from < range.to) return null;
      throw error;
    });
    probed.set(key, result);
    return result;
  }
  async function findEdge(range: SourceRange, edge: "from" | "to"): Promise<string | null> {
    const result = await probe(range);
    if (result !== null) return result[edge];
    const day = 86_400_000;
    const midpoint = Date.parse(range.from) + Math.floor((dateCount(range) - 1) / 2) * day;
    const left = { from: range.from, to: new Date(midpoint).toISOString().slice(0, 10) };
    const right = { from: new Date(midpoint + day).toISOString().slice(0, 10), to: range.to };
    const [first, second] = edge === "from" ? [left, right] : [right, left];
    return await findEdge(first, edge) ?? await findEdge(second, edge);
  }
  const whole = await probe(fullRange);
  if (whole !== null) return whole;
  const from = await findEdge(fullRange, "from");
  const to = await findEdge(fullRange, "to");
  if (from && to && from <= to) return { from, to, status: "available" };
  if (!from && !to) return { from: null, to: null, status: "empty" };
  throw violation("BigQuery.coverage", { step: "bounds_search", issues: [{ path: "first_date/last_date", code: "inconsistent_edges", received: `${from ? "dato" : "ingen"}/${to ? "dato" : "ingen"}` }] });
}

export async function discoverBigQueryCoverage(config: SourceConfig, runtime: SourceRuntime): Promise<BigQueryAvailability> {
  const options = queryOptions(config);
  if (!config.maxBytesPerQuery || !config.dailyBytesLimit) {
    return failUnconfigured("Angiv maksimum bytes pr. forespørgsel og pr. lokal forretningsdag.");
  }
  const cap = Math.min(config.maxBytesPerQuery, config.dailyBytesLimit);
  const client = new Client(config, runtime);
  const { unavailable } = await inspectTables(client, options);
  const availability: BigQueryAvailability = Object.assign(Object.create(null), unavailable);
  for (const mapping of options.mappings) {
    if (availability[mapping.table]) continue;
    const dailyLimit = config.dailyBytesLimit;
    availability[mapping.table] = await findMappingBounds(async range => {
      const input = queryInput(options, mapping, range, cap, true);
      const rows = await loadQuery(client, options, input, cap, dailyLimit, runtime, validateBoundsSchema);
      if (rows.length !== 1) throw violation("BigQuery.coverage", { step: "bounds", table: mapping.table, issues: [{ path: "rows", code: "row_count", expected: "1", received: String(rows.length) }] });
      const [bounds] = rows;
      if (bounds.first_date === null && bounds.last_date === null) return { from: null, to: null, status: "empty" };
      const from = parseSourceDate(bounds.first_date);
      const to = parseSourceDate(bounds.last_date);
      if (from < range.from || to > range.to || from > to) {
        throw violation("BigQuery.coverage", { step: "bounds", table: mapping.table, issues: [{ path: "first_date/last_date", code: "outside_requested_range" }] });
      }
      return { from, to, status: "available" };
    }).catch(error => optionalFailure(mapping, error));
  }
  return availability;
}

function optionalString(value: unknown, field: string) {
  return value === null || value === undefined ? undefined : requiredString(value, field);
}

function observedTime(value: unknown, fallback: string) {
  if (typeof value !== "string") return fallback;
  const time = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : fallback;
}

function pushMedia(facts: SourceFacts, input: SourceMediaRow, row: DataRow, window?: string) {
  facts.media.push(input);
  const isMeta = input.source === "meta";
  const count = normalizePlatformObservation(
    input.grain === "campaign" && isMeta ? row.purchases : row.platform_conversions, "platform_conversions",
  );
  const value = normalizePlatformObservation(
    input.grain === "campaign" && isMeta ? row.purchase_value_dkk : row.platform_conversion_value,
    "platform_conversion_value",
  );
  if (count === null && value === null) return;
  const attribution: SourceAttributionRow = {
    source: input.source,
    date: input.date,
    observedAt: input.observedAt,
    sourceTimezone: input.sourceTimezone,
    quality: window ? input.quality : "partial",
    accountId: input.accountId,
    campaignId: input.campaignId,
    externalId: `${input.externalId}:attribution`,
    grain: input.grain,
    conversionAction: isMeta ? "offsite_conversion.fb_pixel_purchase" : "google_ads.conversions",
    attributionWindow: window ?? "ukendt",
    dateBasis: isMeta ? "source_DateStart" : "source_segments_date",
    count,
    value,
    currency: input.currency,
  };
  facts.attribution.push(attribution);
}

export function mapBigQueryRows(
  mapping: BigQueryMapping,
  rows: DataRow[],
  config: SourceConfig,
  observedAt: string,
  facts = emptySourceFacts(),
) {
  const unique = new Set<string>();
  const grantAccounts = new Set(config.grantAccounts ?? workspaceGrantAccounts);
  for (const row of rows) {
    const date = parseSourceDate(row.date);
    let key: string;
    if (mapping.role === "ga4") {
      const accountId = config.ga4PropertyId ?? "ukendt";
      key = stableKey("ga4", accountId, date);
      const quality = row.source_status === "SUCCESS" ? "ok" : "partial";
      facts.business.push({
        source: "ga4", externalId: key, accountId, date,
        observedAt: observedTime(row.loaded_at, observedAt), sourceTimezone: config.ga4Timezone, quality,
        sessions: normalizeCount(row.sessions, "sessions"), users: normalizeCount(row.users, "users"),
        observedTransactions: normalizeCount(row.transactions, "transactions"),
        observedRevenue: normalizeDecimal(row.revenue_dkk, "revenue_dkk"),
        orders: null, scans: null, revenue: null, currency: "DKK", outcomeType: "observed_web",
        coverage: String(row.metric_class ?? "source_definition_unknown"),
      });
    } else if (mapping.role === "ga4_utm") {
      const accountId = config.ga4PropertyId ?? "ukendt";
      const [utmSource, utmMedium, utmCampaign] = utmDimensions.map((field) => {
        const value = requiredString(row[field], field);
        if (!value.trim() || value.trim() === "(not set)") throw violation(`ga4_utm.${field}`, { issues: [{ path: field, code: "empty_or_not_set" }] });
        return value;
      });
      const sessions = normalizeCount(row.sessions, "sessions");
      const purchases = normalizeCount(row.transactions, "transactions");
      const webRevenue = normalizeDecimal(row.purchase_revenue_dkk, "purchase_revenue_dkk");
      if (sessions === null && purchases === null && webRevenue === null) throw violation("ga4_utm.metrics", { issues: [{ path: "sessions/transactions/purchase_revenue_dkk", code: "all_null" }] });
      key = stableKey("ga4", accountId, date, utmSource, utmMedium, utmCampaign);
      facts.webCampaigns.push({
        source: "ga4", externalId: key, accountId, date, observedAt, sourceTimezone: config.ga4Timezone,
        quality: config.ga4PropertyId && config.ga4Timezone && sessions !== null && purchases !== null && webRevenue !== null
          ? "ok" : "partial",
        utmSource, utmMedium, utmCampaign, sessions, purchases, webRevenue, currency: "DKK",
      });
    } else if (mapping.role === "gsc_site" || mapping.role === "gsc_query" || mapping.role === "gsc_page") {
      const property = requiredString(row.site_url, "site_url");
      const type = requiredString(row.search_type, "search_type").toLowerCase();
      const searchType = type === "google_news" || type === "googlenews" ? "googleNews" : type;
      const query = mapping.role === "gsc_query" ? requiredString(row.query, "query") : undefined;
      const page = mapping.role === "gsc_page" ? requiredString(row.url, "url") : undefined;
      if ((query !== undefined && (!query.trim() || query === "(anonymized)")) || (page !== undefined && !page.trim())) {
        throw violation(`${mapping.role}.dimension`, { issues: [{ path: mapping.role === "gsc_query" ? "query" : "url", code: "empty_or_anonymized" }] });
      }
      const grain = mapping.role === "gsc_query" ? "query" : mapping.role === "gsc_page" ? "page" : "site";
      const impressions = normalizeCount(row.impressions, "impressions");
      const clicks = normalizeCount(row.clicks, "clicks");
      const position = normalizePlatformObservation(row.average_position, "average_position");
      key = grain === "site" ? stableKey("search_console", property, searchType, date)
        : stableKey("search_console", property, searchType, date, grain, query ?? page);
      facts.search.push({
        source: "search_console", externalId: key, accountId: property, property, searchType,
        date, observedAt, sourceTimezone: "America/Los_Angeles", grain, query, page, impressions, clicks, position,
        quality: impressions === null || clicks === null || (impressions > 0 && position === null) ? "partial" : "ok",
      });
    } else if (mapping.role === "microsoft_account") {
      const accountId = requiredString(row.account_id, "account_id");
      key = stableKey("microsoft_ads", accountId, "account", date);
      facts.media.push({
        source: "microsoft_ads", channel: "microsoft_ads", externalId: key, accountId, date, observedAt,
        quality: "partial", grain: "account", funding: "cash", clickKind: "microsoft_ads_clicks",
        clicks: normalizeCount(row.clicks, "clicks"), spend: normalizeDecimal(row.spend, "spend"), impressions: null,
      });
    } else if (mapping.role === "google_b2c_action") {
      const accountId = requiredString(row.account_id, "account_id");
      const conversionAction = b2cActionResources.get(requiredString(row.action, "action"));
      if (accountId !== GOOGLE_ADS_B2C_ACCOUNT || !conversionAction) {
        throw violation("google_b2c_action.scope", { issues: [{ path: accountId !== GOOGLE_ADS_B2C_ACCOUNT ? "account_id" : "action", code: "outside_scope" }] });
      }

      const purchase = conversionAction === GOOGLE_ADS_B2C_CONVERSION_ACTIONS.purchase;
      const count = normalizePlatformObservation(row.conversions, "conversions");
      const value = purchase ? normalizePlatformObservation(row.value, "value") : null;
      if (count === null && value === null) continue;

      key = stableKey(GOOGLE_ADS_B2C_ACTION_SOURCE, accountId, "account", date, conversionAction);
      facts.attribution.push({
        source: GOOGLE_ADS_B2C_ACTION_SOURCE, externalId: key, accountId, date, observedAt,
        sourceTimezone: "Europe/Copenhagen", currency: "DKK", grain: "account", conversionAction,
        attributionWindow: config.attributionWindow ?? "ukendt", dateBasis: "source_segments_date", count, value,
        quality: config.attributionWindow && count !== null && (!purchase || value !== null) ? "ok" : "partial",
      });
    } else {
      const source = mapping.role === "meta_campaign" || row.platform === "Meta" ? "meta" : "google_ads";
      if (mapping.role === "paid_account" && source === "google_ads" && row.platform !== "Google Ads") {
        throw violation("paid_account.platform", { issues: [{ path: "platform", code: "unknown_platform", expected: "Google Ads|Meta" }] });
      }
      const accountId = source === "meta" && config.metaAccount
        ? config.metaAccount.replace(/^act_/, "")
        : mapping.role === "meta_campaign" ? "meta" : requiredString(row.account_id, "account_id");
      const campaignId = mapping.role === "paid_account" ? undefined : requiredString(row.campaign_id, "campaign_id");
      const campaignName = optionalString(row.campaign_name, "campaign_name");
      const campaignType = optionalString(row.campaign_type, "campaign_type");
      const device = optionalString(row.device, "device");
      const network = optionalString(row.ad_network, "ad_network");
      const grain = mapping.role === "paid_account" ? "account"
        : mapping.role === "google_segment" ? "campaign_segment" : "campaign";
      const currency = mapping.role === "meta_campaign" ? "DKK" : currencyCode(row.currency);
      key = stableKey(source, accountId, grain, date, campaignId, device, network);
      const sourceTimezone = source === "meta" ? config.metaTimezone : config.accountTimezones?.[accountId];
      const rawSpend = normalizeDecimal(mapping.role === "meta_campaign" ? row.spend_dkk : row.spend, "spend");
      // The verified upstream Google view divides integer cost_micros with FLOAT arithmetic.
      // Recover its six-decimal micros precision before storing decimal ledger values.
      const knownGoogleMicrosView = ["vw_control_center_paid_daily", "vw_control_center_paid_google_segmented"].includes(mapping.table);
      const spend = rawSpend !== null && knownGoogleMicrosView
        ? new Decimal(rawSpend).toDecimalPlaces(source === "google_ads" ? 6 : 2).toFixed() : rawSpend;
      const impressions = normalizeCount(row.impressions, "impressions");
      const clicks = normalizeCount(row.clicks, "clicks");
      pushMedia(facts, {
        source, externalId: key, accountId, date, observedAt, sourceTimezone,
        quality: currency && sourceTimezone && spend !== null && impressions !== null && clicks !== null ? "ok" : "partial",
        channel: source, campaignId, campaignName, campaignType, device, network, grain, spend,
        impressions, clicks, currency, funding: grantAccounts.has(accountId) ? "grant" : "cash",
        clickKind: source === "meta" ? "meta_all_clicks" : "google_ads_clicks",
      }, row, config.attributionWindow);
    }

    if (unique.has(key)) throw new SourceError("duplicate_source_grain", `BigQuery-rækker i ${mapping.role} har samme kildenøgle.`, 422);
    unique.add(key);
  }
  return facts;
}

export async function syncBigQuery(config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  const options = queryOptions(config);
  if (!config.maxBytesPerQuery || !config.dailyBytesLimit) {
    return failUnconfigured("Angiv maksimum bytes pr. forespørgsel og pr. lokal forretningsdag.");
  }
  const cap = Math.min(config.maxBytesPerQuery, config.dailyBytesLimit);
  const client = new Client(config, runtime);
  const { tables: tableMetadata, unavailable } = await inspectTables(client, options);
  const observedAt = nowIso(runtime);
  const facts = emptySourceFacts();
  const warnings: string[] = [];
  const coverageByMapping: MappingCoverage = Object.create(null);
  const requestedDays = dateCount(range);
  for (const mapping of options.mappings) {
    const observedDays = new Set<string>();
    let rowCount = 0;
    const batches = unavailable[mapping.table] ? [] : queryRanges(range, mapping.role);
    for (const batch of batches) {
      const input = queryInput(options, mapping, batch, cap);
      const rows = await loadQuery(client, options, input, cap, config.dailyBytesLimit, runtime, schema => extractFields(schema, mapping.role)).catch(error => {
        unavailable[mapping.table] = optionalFailure(mapping, error);
        return null;
      });
      if (!rows) break;
      if (mapping.role.startsWith("gsc_") && facts.search.length + rows.length > BIGQUERY_SEARCH_ROWS_PER_RUN) {
        throw new SourceError("source_response_limit", "Vælg en kortere periode. Search Console har flere rækker, end der kan hentes i én kørsel.", 413);
      }
      for (const row of rows) {
        const date = parseSourceDate(row.date);
        if (date < batch.from || date > batch.to) throw violation(`${mapping.role}.date_filter`, { table: mapping.table, issues: [{ path: "date", code: "outside_requested_range" }] });
        observedDays.add(date);
      }
      mapBigQueryRows(mapping, rows, config, observedAt, facts);
      rowCount += rows.length;
    }
    const days = [...observedDays].sort();
    const unavailableSource = unavailable[mapping.table];
    coverageByMapping[mapping.table] = {
      ...unavailableSource, from: days[0] ?? null, to: days.at(-1) ?? null, days: days.length, rows: rowCount,
    };
    if (unavailableSource?.message) {
      warnings.push(unavailableSource.message);
    } else if (days.length < requestedDays) {
      const measurement = mapping.role === "ga4_utm" ? "målinger med en fuld UTM-kombination" : "data";
      warnings.push(`${mapping.table} har ${measurement} på ${days.length} af ${requestedDays} valgte datoer.`);
    }
  }
  if (facts.media.some((row) => row.quality !== "ok")) warnings.push("Nogle mediedata mangler valuta, tidszone eller målefelter.");
  if (facts.attribution.length && !config.attributionWindow) warnings.push("Attributionsvinduet er endnu ukendt.");
  if (facts.business.some((row) => row.quality !== "ok")) warnings.push("GA4 har meldt ufuldstændige dagstal.");
  if (facts.search.some((row) => row.quality !== "ok")) warnings.push("Nogle Search Console-rækker mangler målefelter.");
  if (facts.webCampaigns.some((row) => row.quality !== "ok")) warnings.push("Nogle UTM-rækker mangler kontooplysninger eller målefelter.");

  return {
    facts, warnings, coverageByMapping,
    schemaFingerprints: Object.fromEntries(Object.entries(tableMetadata).map(([table, metadata]) => [table, metadata.fingerprint])),
  };
}
