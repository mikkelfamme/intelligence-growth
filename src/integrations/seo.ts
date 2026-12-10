import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import type { LookupFunction } from "node:net";
import { load } from "cheerio";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { requestJson } from "./http";
import { SourceError, failUnconfigured, nowIso, schemaError, type SourceRuntime } from "./source-contract";

export const SITE_PUBLIC_HOSTS = ["akvarium.example", "www.akvarium.example"] as const;
export const VERIFIED_PARKING_LINK = "https://www.akvarium.example/find-vej-og-parkering";
export const PAGESPEED_API = "v5";
export const PAGESPEED_DISCOVERY_REVISION = "20261123";
const acceptedContentTypes = /^text\/html\b|^application\/xhtml\+xml\b/i;
const defaultSizeLimit = 2_000_000;
const redirectCodes = new Set([301, 302, 303, 307, 308]);

export interface PublicAddress {
  address: string;
  family: number;
}
interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}
export interface SeoTransport {
  resolve: (host: string) => Promise<PublicAddress[]>;
  get: (url: URL, address: PublicAddress, maxBytes: number, signal: AbortSignal) => Promise<PinnedResponse>;
}
export interface PageCheckOptions {
  // These are server-owned policy. Only url is user input.
  allowedHosts?: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  now?: () => Date;
  signal?: AbortSignal;
  transport?: SeoTransport;
}

function unsafeUrl(message: string): never {
  throw new SourceError("url_not_allowed", message, 422);
}

export function parseAllowedUrl(raw: string, allowedHosts: readonly string[] = SITE_PUBLIC_HOSTS) {
  if (raw.length > 2000) return unsafeUrl("Sideadressen er for lang.");
  let result: URL;
  try {
    result = new URL(raw);
  } catch {
    return unsafeUrl("Indtast en gyldig HTTPS-adresse.");
  }
  if (result.protocol !== "https:" || result.username || result.password || result.port || !allowedHosts.includes(result.hostname)) {
    return unsafeUrl("URL-kontrollen læser kun HTTPS-sider på godkendte domæner.");
  }
  result.hash = "";
  return result;
}

export function isPublicAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const address = ipaddr.process(value);
  if (address.range() !== "unicast") return false;
  // Global IPv6 unicast is allocated from 2000::/3. In particular, do not accept local
  // or transition addresses even if an address classifier returns a generic range.
  if (address.kind() === "ipv6" && (address.toByteArray()[0] & 0xe0) !== 0x20) return false;
  return true;
}

export function createPinnedLookup(pinned: PublicAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

async function defaultResolve(host: string) {
  return await lookup(host, { all: true, order: "verbatim" });
}

const headerValue = (value: string | string[] | undefined) => Array.isArray(value) ? value.join(", ") : value ?? "";

async function httpsGet(url: URL, address: PublicAddress, maxBytes: number, signal: AbortSignal) {
  return await new Promise<PinnedResponse>((resolve, reject) => {
    const call = request(url, {
      method: "GET",
      agent: false,
      signal,
      lookup: createPinnedLookup(address),
      servername: url.hostname,
      headers: {
        "user-agent": "IntelligenceGrowth/1.0 page check",
        accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.5",
        "accept-encoding": "identity",
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (redirectCodes.has(status) || status === 304) {
        resolve({ status, headers: response.headers, body: "" });
        response.destroy();
        return;
      }
      const advertisedLength = Number(headerValue(response.headers["content-length"]));
      const encoding = headerValue(response.headers["content-encoding"]);
      if (advertisedLength > maxBytes || (encoding && encoding.toLowerCase() !== "identity")) {
        reject(new SourceError("page_response_limit", "Siden overskred grænsen for størrelse eller komprimering.", 413));
        response.destroy();
        return;
      }
      let byteLength = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        byteLength += chunk.length;
        if (byteLength > maxBytes) {
          reject(new SourceError("page_response_limit", "Sidens HTML overskred den tilladte størrelse.", 413));
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on("error", reject);
      response.on("end", () => resolve({ status, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    call.on("error", reject);
    call.end();
  });
}

const secureTransport: SeoTransport = { resolve: defaultResolve, get: httpsGet };

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function fetchPublic(input: URL, options: PageCheckOptions, signal: AbortSignal) {
  const transport = options.transport ?? secureTransport;
  const redirects: { from: string; to: string; status: number }[] = [];
  const seen = new Set<string>();
  let url = input;
  try {
    while (true) {
      if (seen.has(url.href)) throw new SourceError("redirect_loop", "URL-kontrollen fandt en redirect-løkke.", 422);
      seen.add(url.href);
      const answers = await withAbort(transport.resolve(url.hostname), signal);
      if (!answers.length) throw new SourceError("source_unavailable", "Domænets DNS gav ingen adresser.", 502, true);
      if (answers.some(({ address, family }) => ![4, 6].includes(family) || !isPublicAddress(address))) {
        return unsafeUrl("Et godkendt domæne pegede på en intern eller reserveret netværksadresse.");
      }
      // The connection uses only an address from this validated lookup. No second DNS lookup is possible.
      const pinned = answers.find(({ family }) => family === 4) ?? answers[0];
      const reply = await transport.get(url, pinned, options.maxBytes ?? defaultSizeLimit, signal);
      if (Buffer.byteLength(reply.body) > (options.maxBytes ?? defaultSizeLimit)) {
        throw new SourceError("page_response_limit", "Svaret oversteg kontrolgrænsen.", 413);
      }
      if (!redirectCodes.has(reply.status)) return { ...reply, finalUrl: url, redirects };
      const location = headerValue(reply.headers.location);
      if (!location || redirects.length >= (options.maxRedirects ?? 4)) {
        throw new SourceError("redirect_limit", "Redirectkæden kunne ikke valideres inden for den tilladte grænse.", 422);
      }
      let destination: URL;
      try {
        destination = new URL(location, url);
      } catch {
        return unsafeUrl("Siden redirectede til en ugyldig URL.");
      }
      const next = parseAllowedUrl(destination.href, options.allowedHosts);
      redirects.push({ from: url.href, to: next.href, status: reply.status });
      url = next;
    }
  } catch (error) {
    if (error instanceof SourceError) throw error;
    if (options.signal?.aborted) throw new SourceError("cancelled", "URL-kontrollen blev afbrudt.", 409);
    if (signal.aborted) throw new SourceError("source_timeout", "URL-kontrollen overskred tidsgrænsen.", 504, true);
    throw new SourceError("source_unavailable", "URL-kontrollen kunne ikke læse den offentlige server.", 502, true);
  }
}

function robotsDecision(text: string, path: string, agent = "googlebot") {
  const groups: { agents: string[]; rules: { allow: boolean; pattern: string }[] }[] = [];
  let group: typeof groups[number] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index < 0) continue;
    const field = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).split("#")[0].trim();
    if (field === "user-agent") {
      if (!group || group.rules.length) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && value.startsWith("/") && (field === "allow" || field === "disallow")) {
      if (group.rules.length < 2_000) group.rules.push({ allow: field === "allow", pattern: value.slice(0, 400) });
    }
  }
  const specific = groups.filter(({ agents }) => agents.includes(agent.toLowerCase()));
  const selected = specific.length ? specific : groups.filter(({ agents }) => agents.includes("*"));
  let best = { length: -1, allow: true };
  for (const { allow, pattern } of selected.flatMap(({ rules }) => rules)) {
    const end = pattern.endsWith("$");
    const content = end ? pattern.slice(0, -1) : pattern;
    const parts = content.split("*").filter(Boolean);
    if (!parts.length || !path.startsWith(parts[0])) continue;
    let index = parts[0].length;
    let match = true;
    for (const [partIndex, part] of parts.slice(1).entries()) {
      const last = partIndex === parts.length - 2;
      const next = end && last ? path.length - part.length : path.indexOf(part, index);
      if (next < index || !path.startsWith(part, next)) {
        match = false;
        break;
      }
      index = next + part.length;
    }
    if (!match || (end && !content.endsWith("*") && index !== path.length)) continue;
    const effectiveLength = parts.reduce((sum, part) => sum + part.length, 0);
    if (effectiveLength > best.length || (effectiveLength === best.length && allow)) best = { length: effectiveLength, allow };
  }
  return best.allow;
}

export interface PageCheckResult {
  source: "seo_http" | "fixture";
  checkedAt: string;
  url: string;
  finalUrl: string;
  httpStatus: number;
  redirects: Array<{ from: string; to: string; status: number }>;
  canonical: string | null;
  title: string | null;
  description?: string | null;
  h1: string[];
  language: string | null;
  robotsMeta: string[];
  xRobotsTag: string | null;
  robotsTxt: {
    googlebotAllowed: boolean | null;
    status: "fetched" | "not_found" | "unavailable";
  };
  noindex: boolean | null;
  htmlReadable: boolean;
  textLength: number;
  links: Array<{ url: string; text: string }>;
}

function checkedSignal(options: PageCheckOptions) {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 12_000);
  return options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
}

export async function checkPage(raw: string, options: PageCheckOptions = {}): Promise<PageCheckResult> {
  const url = parseAllowedUrl(raw, options.allowedHosts);
  const signal = checkedSignal(options);
  const page = await fetchPublic(url, options, signal);
  const contentType = headerValue(page.headers["content-type"]);
  const html = acceptedContentTypes.test(contentType) ? page.body : "";
  const lexed = load(html);
  const limit = (value: string, max = 300) => value.replace(/\s+/g, " ").trim().slice(0, max);
  const title = limit(lexed("title").first().text()) || null;
  const description = lexed("meta[name]").filter((_, element) => lexed(element).attr("name")?.toLowerCase() === "description")
    .first().attr("content");
  const h1 = lexed("h1").slice(0, 12).map((_, element) => limit(lexed(element).text())).get().filter(Boolean);
  const language = lexed("html").attr("lang")?.slice(0, 32) ?? null;
  const robotsMeta = lexed("meta").filter((_, element) => {
    const name = lexed(element).attr("name")?.toLowerCase();
    return name === "robots" || name === "googlebot";
  }).map((_, element) => limit(lexed(element).attr("content") ?? "")).get().filter(Boolean);
  const xRobotsTag = limit(headerValue(page.headers["x-robots-tag"])) || null;
  const noindexDirective = /(?:^|[,:;\s])(?:noindex|none)(?:$|[,;\s])/i;
  const disallowed = [...robotsMeta, xRobotsTag ?? ""].some((item) => noindexDirective.test(item));
  const rawCanonical = lexed('link[rel~="canonical"]').first().attr("href");
  let canonical: string | null = null;
  try {
    const resolved = rawCanonical ? new URL(rawCanonical, page.finalUrl) : null;
    if (resolved && /^https?:$/.test(resolved.protocol) && !resolved.username && !resolved.password) canonical = resolved.href;
  } catch {
    // Handle malformed metadata as an unreported canonical.
  }

  const links: PageCheckResult["links"] = [];
  const seen = new Set<string>();
  for (const element of lexed("a[href]").toArray()) {
    const href = lexed(element).attr("href");
    if (links.length >= 15) break;
    if (!href) continue;
    try {
      const resolved = parseAllowedUrl(new URL(href, page.finalUrl).href, options.allowedHosts);
      if (seen.has(resolved.href)) continue;
      seen.add(resolved.href);
      links.push({ url: resolved.href, text: limit(lexed(element).text(), 100) });
    } catch {
      // The technical observation only samples approved internal links.
    }
  }
  lexed("script,style,noscript,svg,template,[hidden]").remove();
  const textLength = lexed("body").text().replace(/\s+/g, " ").trim().length;
  let robotsTxt: PageCheckResult["robotsTxt"] = { googlebotAllowed: null, status: "unavailable" };
  try {
    const robots = await fetchPublic(new URL("/robots.txt", page.finalUrl), { ...options, maxBytes: 512_000 }, signal);
    if (robots.status === 404) robotsTxt = { googlebotAllowed: true, status: "not_found" };
    if (robots.status >= 200 && robots.status < 300 && /^text\/plain/i.test(headerValue(robots.headers["content-type"]))) {
      robotsTxt = { googlebotAllowed: robotsDecision(robots.body, page.finalUrl.pathname + page.finalUrl.search), status: "fetched" };
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // A robots observation can be missing despite a valid HTML response.
  }
  return {
    source: "seo_http",
    checkedAt: (options.now?.() ?? new Date()).toISOString(),
    url: url.href,
    finalUrl: page.finalUrl.href,
    httpStatus: page.status,
    redirects: page.redirects,
    canonical,
    title,
    description: description ? limit(description) || null : null,
    h1,
    language,
    robotsMeta,
    xRobotsTag,
    robotsTxt,
    noindex: disallowed ? true : html ? false : null,
    htmlReadable: Boolean(html && textLength),
    textLength,
    links,
  };
}

export function demoPageCheck(raw: string, checkedAt: string): PageCheckResult {
  const url = parseAllowedUrl(raw);
  const noindex = url.pathname.includes("vinter");
  return {
    source: "fixture", checkedAt, url: url.href, finalUrl: url.href,
    httpStatus: 200, redirects: [], canonical: url.href, title: "Eksempel på sæsonside",
    description: "Eksempeltekst til de syntetiske SEO-data.",
    h1: ["Eksempel på sæsonside"], language: "da", robotsMeta: noindex ? ["noindex"] : [],
    xRobotsTag: null, robotsTxt: { status: "fetched", googlebotAllowed: true }, noindex,
    htmlReadable: true, textLength: 456, links: [{ url: VERIFIED_PARKING_LINK, text: "Find vej og parkering" }],
  };
}

const lightObservation = z.object({
  lighthouseResult: z.object({
    fetchTime: z.string().optional(),
    finalDisplayedUrl: z.string().optional(),
    lighthouseVersion: z.string(),
    categories: z.record(z.string(), z.object({ score: z.number().nullable() })).optional(),
    audits: z.record(z.string(), z.object({
      score: z.number().nullable().optional(),
      numericValue: z.number().optional(),
    })).optional(),
  }),
  loadingExperience: z.object({
    overall_category: z.string().optional(),
    metrics: z.record(z.string(), z.object({
      percentile: z.number().optional(),
      category: z.string().optional(),
    })).optional(),
  }).optional(),
});

export async function checkPageSpeed(raw: string, strategy: "mobile" | "desktop", runtime: SourceRuntime = {}) {
  const target = parseAllowedUrl(raw);
  const env = runtime.env ?? process.env;
  const key = env.PAGESPEED_API_KEY ?? env.GOOGLE_PAGESPEED_API_KEY;
  if (!key) return failUnconfigured("Angiv en PageSpeed API-nøgle og aktivér forbindelsen.");
  const url = new URL(`https://pagespeedonline.googleapis.com/pagespeedonline/${PAGESPEED_API}/runPagespeed`);
  url.search = new URLSearchParams({ url: target.href, strategy, key }).toString();
  for (const category of ["performance", "accessibility", "seo"]) url.searchParams.append("category", category);
  const response = await requestJson(url, {}, {
    fetch: runtime.fetch, signal: runtime.signal, timeoutMs: 55_000, maxResponseBytes: 16_777_216,
  });
  const parsed = lightObservation.safeParse(response);
  if (!parsed.success) throw schemaError("PageSpeed.Lighthouse");
  const { lighthouseResult, loadingExperience } = parsed.data;
  const audit = (name: string) => lighthouseResult.audits?.[name]?.numericValue ?? null;
  return {
    source: "pagespeed_insights",
    checkedAt: nowIso(runtime),
    requestedUrl: target.href,
    strategy,
    lab: {
      version: lighthouseResult.lighthouseVersion,
      observedAt: lighthouseResult.fetchTime ?? null,
      finalUrl: lighthouseResult.finalDisplayedUrl ?? null,
      rendered: true,
      categoryScores: lighthouseResult.categories ?? {},
      firstContentfulPaintMs: audit("first-contentful-paint"),
      largestContentfulPaintMs: audit("largest-contentful-paint"),
      cumulativeLayoutShift: audit("cumulative-layout-shift"),
      totalBlockingTimeMs: audit("total-blocking-time"),
    },
    field: loadingExperience?.metrics && Object.keys(loadingExperience.metrics).length
      ? { coverage: loadingExperience.overall_category ?? null, metrics: loadingExperience.metrics }
      : null,
  };
}

const parkingSchema = z.object({
  available: z.number().int().nonnegative().max(100_000),
  measuredAt: z.iso.datetime({ offset: true }),
  sourceName: z.string().min(1).max(100),
});

export function parkingObservation(payload: unknown, now: Date, ttlMinutes: number) {
  const parsed = parkingSchema.safeParse(payload);
  const validTtl = Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 60;
  const age = parsed.success ? now.getTime() - Date.parse(parsed.data.measuredAt) : Infinity;
  const fresh = parsed.success && validTtl && age >= 0 && age <= ttlMinutes * 60_000;
  return {
    link: VERIFIED_PARKING_LINK,
    state: fresh ? "fresh" : parsed.success ? "stale" : "link_only",
    available: fresh ? parsed.data.available : null,
    measuredAt: parsed.success ? parsed.data.measuredAt : null,
    source: parsed.success ? parsed.data.sourceName : null,
    expiresAt: parsed.success && validTtl ? new Date(Date.parse(parsed.data.measuredAt) + ttlMinutes * 60_000).toISOString() : null,
  };
}

export async function fetchParkingStatus(runtime: SourceRuntime = {}, options: PageCheckOptions = {}) {
  const env = runtime.env ?? process.env;
  const now = runtime.now?.() ?? new Date();
  const base = env.PARKING_API_URL;
  if (!base) return parkingObservation(undefined, now, 0);
  const allowedHosts = env.PARKING_ALLOWED_HOSTS?.split(",").map((host) => host.trim()).filter(Boolean);
  if (!allowedHosts?.length) return failUnconfigured("Godkend parkeringsfeedets præcise værtsnavn på serveren.");
  const approvedOptions = { ...options, allowedHosts, maxBytes: 32_768, maxRedirects: 0, timeoutMs: 4_000, signal: runtime.signal };
  const target = parseAllowedUrl(base, allowedHosts);
  const result = await fetchPublic(target, approvedOptions, checkedSignal(approvedOptions));
  if (result.status !== 200) throw new SourceError("source_unavailable", "Parkeringsfeedet er ikke tilgængeligt.", 502, true);
  try {
    const payload: unknown = JSON.parse(result.body);
    if (!parkingSchema.safeParse(payload).success) throw schemaError("parking.feed");
    return parkingObservation(payload, now, Number(env.PARKING_MAX_AGE_MINUTES));
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw schemaError("parking.feed");
  }
}
