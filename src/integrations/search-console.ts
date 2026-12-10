import { z } from "zod";
import { SEARCH_CONSOLE_READ_SCOPE, googleAccessToken } from "./google-auth";
import { requestJson } from "./http";
import {
  SourceError, dateCount, emptySourceFacts, normalizeCount, normalizePlatformObservation,
  nowIso, parseSourceDate, schemaError, stableKey, type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const SEARCH_CONSOLE_SITE_API = "webmasters/v3";
export const SEARCH_CONSOLE_INSPECTION_API = "v1";
export const SEARCH_CONSOLE_DISCOVERY_REVISION = "20261123";
const origin = "https://searchconsole.googleapis.com";

const siteSchema = z.object({ siteUrl: z.string(), permissionLevel: z.string() });
const sitesSchema = z.object({ siteEntry: z.array(siteSchema).optional() });
const rowSchema = z.object({
  keys: z.array(z.string()),
  clicks: z.number(),
  impressions: z.number(),
  position: z.number().optional(),
});
const historySchema = z.object({ rows: z.array(rowSchema).optional(), responseAggregationType: z.string().optional() });
const inspectionSchema = z.object({
  inspectionResult: z.object({
    inspectionResultLink: z.url().optional(),
    indexStatusResult: z.object({
      verdict: z.string().optional(),
      coverageState: z.string().optional(),
      robotsTxtState: z.string().optional(),
      indexingState: z.string().optional(),
      pageFetchState: z.string().optional(),
      lastCrawlTime: z.string().optional(),
      googleCanonical: z.string().optional(),
      userCanonical: z.string().optional(),
      sitemap: z.array(z.string()).optional(),
      referringUrls: z.array(z.string()).optional(),
    }).optional(),
  }),
});

export function propertyContainsUrl(property: string, url: URL) {
  if (url.protocol !== "https:") return false;
  if (property.startsWith("sc-domain:")) {
    const name = property.slice("sc-domain:".length).toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(name)) return false;
    return url.hostname === name || url.hostname.endsWith(`.${name}`);
  }
  try {
    const prefix = new URL(property);
    return !prefix.username && !prefix.password && !prefix.search && !prefix.hash &&
      prefix.origin === url.origin && url.href.startsWith(prefix.href);
  } catch {
    return false;
  }
}

class Client {
  private requests = 0;
  private token?: string;
  readonly property: string;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    const property = config.property;
    if (!property) throw new SourceError("source_not_configured", "Angiv en verificeret Search Console-property, inklusive præcist URL-præfiks eller sc-domain.", 409);
    if (!property.startsWith("sc-domain:") && !property.startsWith("https://")) {
      throw new SourceError("validation_error", "Search Console-property skal være et HTTPS-præfiks eller en sc-domain-property.");
    }
    this.property = property;
  }

  async send(path: string, body?: object) {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? 24)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for Search Console API-kald.", 429);
    }
    this.token ??= await googleAccessToken(SEARCH_CONSOLE_READ_SCOPE, this.runtime);
    return await requestJson(`${origin}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, { fetch: this.runtime.fetch, signal: this.runtime.signal });
  }

  async verify() {
    const sites = sitesSchema.safeParse(await this.send(`${SEARCH_CONSOLE_SITE_API}/sites`));
    if (!sites.success) throw schemaError("Search Console.sites");
    const match = sites.data.siteEntry?.find((site) => site.siteUrl === this.property);
    if (!match || match.permissionLevel === "siteUnverifiedUser") {
      throw new SourceError("missing_scope", "Runtimeidentiteten har ikke verificeret adgang til den valgte Search Console-property.", 403);
    }
    return match;
  }
}

export async function verifySearchConsole(config: SourceConfig, runtime: SourceRuntime) {
  return await new Client(config, runtime).verify();
}

export async function inspectSearchConsole(url: string, config: SourceConfig, runtime: SourceRuntime) {
  const client = new Client(config, runtime);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SourceError("validation_error", "Indtast en gyldig HTTPS-sideadresse.");
  }
  if (parsed.username || parsed.password || parsed.hash || !propertyContainsUrl(client.property, parsed)) {
    throw new SourceError("missing_scope", "Den præcise URL ligger uden for den valgte Search Console-property.", 403);
  }
  const response = await client.send(`${SEARCH_CONSOLE_INSPECTION_API}/urlInspection/index:inspect`, {
    inspectionUrl: parsed.toString(), siteUrl: client.property, languageCode: "da-DK",
  });
  const inspection = inspectionSchema.safeParse(response);
  if (!inspection.success) throw schemaError("Search Console.inspect");
  return {
    source: "search_console_url_inspection",
    checkedAt: nowIso(runtime),
    property: client.property,
    url: parsed.toString(),
    inspectionResult: inspection.data.inspectionResult,
  };
}

export async function syncSearchConsole(config: SourceConfig, range: SourceRange, runtime: SourceRuntime, page?: string) {
  const client = new Client(config, runtime);
  if (page && !propertyContainsUrl(client.property, new URL(page))) {
    throw new SourceError("missing_scope", "Siden ligger uden for den valgte Search Console-ejendom.", 403);
  }
  await client.verify();
  const grain = page ? "query" : config.searchGrain ?? "site";
  const warnings: string[] = [];
  const type = config.searchType ?? "web";
  const dimensions = grain === "site" ? ["date"] : ["date", grain];
  const facts = emptySourceFacts();
  const days = new Set<string>();
  const unique = new Set<string>();
  const rowLimit = grain === "site" ? 2000 : 10_000;
  const observedAt = nowIso(runtime);
  let rowsReturned = 0;
  let startRow = 0;
  do {
    const reply = await client.send(`${SEARCH_CONSOLE_SITE_API}/sites/${encodeURIComponent(client.property)}/searchAnalytics/query`, {
      startDate: range.from, endDate: range.to, dimensions, type, dataState: "final", rowLimit, startRow,
      aggregationType: grain === "site" ? "byProperty" : "auto",
      ...(page ? { dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "equals", expression: page }] }] } : {}),
    });
    const result = historySchema.safeParse(reply);
    if (!result.success) throw schemaError("Search Console.history");
    const rows = result.data.rows ?? [];
    rowsReturned = rows.length;
    if (rowsReturned > rowLimit) throw schemaError("Search Console.row_limit");
    for (const row of rows) {
      if (row.keys.length !== dimensions.length) throw schemaError("Search Console.grain");
      const date = parseSourceDate(row.keys[0]);
      if (date < range.from || date > range.to) throw schemaError("Search Console.date_filter");
      days.add(date);
      const externalId = stableKey("search_console", client.property, type, grain, ...row.keys);
      if (unique.has(externalId)) throw schemaError("Search Console.unique_grain");
      unique.add(externalId);
      facts.search.push({
        source: "search_console", accountId: client.property, externalId, observedAt,
        sourceTimezone: "America/Los_Angeles", quality: grain === "site" ? "ok" : "partial",
        date, property: client.property, grain, searchType: type,
        ...(grain === "page" ? { page: row.keys[1] } : {}),
        ...(grain === "query" ? { query: row.keys[1] } : {}),
        ...(page ? { page } : {}),
        clicks: normalizeCount(row.clicks, "Search Console.clicks"),
        impressions: normalizeCount(row.impressions, "Search Console.impressions"),
        position: normalizePlatformObservation(row.position, "Search Console.position"),
      });
    }
    startRow += rowsReturned;
    if (rowsReturned === rowLimit && startRow >= 100_000) {
      throw new SourceError("incomplete_source", "Search Console nåede pagineringsgrænsen. Vælg en kortere periode.", 502);
    }
  } while (rowsReturned === rowLimit);
  if (days.size < dateCount(range)) warnings.push(`Search Console returnerede ${days.size} af ${dateCount(range)} kalenderdatoer.`);
  if (grain !== "site") warnings.push("Search Analytics returnerer toprækker og begrænser detaljer. Brug property-total til samlet dækning.");
  return { facts, warnings };
}
