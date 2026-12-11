// Datatillid: hvor friske er kilderne, og er tallene demo eller live?
//
// Ren funktion uden I/O, så den kan bruges i både server og browser og testes direkte.
// Forventet forsinkelse pr. kilde er den normale eksportforsinkelse, ikke et mål.

export type TrustOrigin = "live" | "demo" | "fixture" | "none";
export type FreshnessState = "fresh" | "partial" | "delayed" | "stale" | "error" | "not_configured";
export type DataMode = "demo" | "live" | "mixed" | "none";

export type SourceFreshness = {
  id: string;
  provider: string;
  label: string;
  origin: TrustOrigin;
  state: FreshnessState;
  coveredTo: string | null;
  lagDays: number | null;
  expectedLagDays: number;
  note: string;
};

export type DataTrust = {
  mode: DataMode;
  state: FreshnessState;
  today: string;
  sources: SourceFreshness[];
  attention: SourceFreshness[];
  oldestCoveredTo: string | null;
  summary: string;
};

type ConnectionLike = { id: string; data: Record<string, unknown>; archivedAt?: string | null };

// Normal forsinkelse i hele dage fra kildens seneste komplette dag til i dag.
export const expectedLagDays: Record<string, number> = {
  google_ads: 1, meta: 1, microsoft_ads: 1, openai_ads: 1, bigquery: 1, tickets: 1,
  ga4: 2, search_console: 3, klaviyo: 0,
};

const providerLabels: Record<string, string> = {
  google_ads: "Google Ads", meta: "Meta Ads", microsoft_ads: "Microsoft Ads", openai_ads: "OpenAI Ads", bigquery: "BigQuery",
  ga4: "GA4", search_console: "Search Console", klaviyo: "Klaviyo", tickets: "Ordresystem",
};

const errorStatuses = new Set(["failed", "error", "permission_denied", "missing_permission", "forbidden", "invalid_credentials"]);
const unconfiguredStatuses = new Set(["not_configured", "unverified", ""]);
const stateRank: Record<FreshnessState, number> = { fresh: 0, not_configured: 1, partial: 2, delayed: 3, stale: 4, error: 5 };
const partialStatuses = new Set(["partial", "incomplete", "withheld"]);

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function daysBetween(from: string, to: string) {
  const start = Date.parse(from + "T12:00:00Z");
  const end = Date.parse(to + "T12:00:00Z");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

function originOf(data: Record<string, unknown>, mode: string): TrustOrigin {
  const source = text(data.source);
  if (source === "provider" && data.liveVerified !== false) return mode === "demo" ? "demo" : "live";
  if (source === "fixture") return "fixture";
  if (source === "import" || source === "observed") return mode === "demo" ? "demo" : "live";
  return mode === "demo" && text(data.coveredTo) ? "demo" : "none";
}

export function sourceFreshness(connection: ConnectionLike, today: string, mode: string): SourceFreshness {
  const data = connection.data;
  const provider = text(data.provider) || connection.id;
  const label = text(data.name) || providerLabels[provider] || provider;
  const status = text(data.status);
  const coveredTo = /^\d{4}-\d{2}-\d{2}$/.test(text(data.coveredTo)) ? text(data.coveredTo) : null;
  const expected = expectedLagDays[provider] ?? 1;
  const lagDays = coveredTo ? daysBetween(coveredTo, today) : null;
  const origin = originOf(data, mode);
  const base = { id: connection.id, provider, label, origin, coveredTo, lagDays, expectedLagDays: expected };

  if (errorStatuses.has(status) || text(data.lastErrorCode)) {
    return { ...base, state: "error", note: status === "missing_permission" || status === "permission_denied" ? "Mangler tilladelse" : "Seneste hentning fejlede" };
  }
  if (!coveredTo) {
    if (unconfiguredStatuses.has(status)) return { ...base, state: "not_configured", note: "Ikke sat op" };
    if (status === "stale" || status === "missing") return { ...base, state: "stale", note: "Ingen datodækning" };
    return { ...base, state: "not_configured", note: "Konfigureret uden registreret datodækning" };
  }
  const lag = lagDays ?? 0;
  if (lag <= expected && partialStatuses.has(status)) return { ...base, state: "partial", note: "Delvis dækning i perioden" };
  if (lag <= expected) return { ...base, state: "fresh", note: lag <= 0 ? "Opdateret i dag" : `Normal forsinkelse (${expected} ${expected === 1 ? "dag" : "dage"})` };
  if (lag <= expected + 2) return { ...base, state: "delayed", note: `${lag - expected} ${lag - expected === 1 ? "dag" : "dage"} mere end normalt` };
  return { ...base, state: "stale", note: `${lag} dage gammel` };
}

export function dataTrust(connections: ConnectionLike[], options: { today: string; mode: string; ignore?: string[] }): DataTrust {
  const ignore = new Set(options.ignore ?? []);
  const sources = connections
    .filter((entry) => !entry.archivedAt && !ignore.has(text(entry.data.provider)))
    .map((entry) => sourceFreshness(entry, options.today, options.mode))
    .sort((a, b) => stateRank[b.state] - stateRank[a.state] || a.label.localeCompare(b.label, "da"));
  const used = sources.filter((source) => source.state !== "not_configured");
  const attention = used.filter((source) => source.state !== "fresh");
  const origins = new Set(used.map((source) => source.origin === "fixture" ? "demo" : source.origin).filter((origin) => origin !== "none"));
  const mode: DataMode = options.mode === "demo" ? "demo"
    : origins.size === 0 ? "none" : origins.size > 1 ? "mixed" : origins.has("live") ? "live" : "demo";
  const state = used.reduce<FreshnessState>((worst, source) => stateRank[source.state] > stateRank[worst] ? source.state : worst, used.length ? "fresh" : "not_configured");
  const oldestCoveredTo = used.map((source) => source.coveredTo).filter((value): value is string => Boolean(value)).sort()[0] ?? null;
  return { mode, state, today: options.today, sources, attention, oldestCoveredTo, summary: summarize(state, attention, used.length) };
}

function summarize(state: FreshnessState, attention: SourceFreshness[], used: number) {
  if (!used) return "Ingen datakilder er sat op";
  if (state === "fresh") return used === 1 ? "Kilden er opdateret" : `Alle ${used} kilder er opdateret`;
  const names = attention.slice(0, 2).map((source) => source.label).join(" og ");
  const more = attention.length > 2 ? ` +${attention.length - 2}` : "";
  if (state === "error") return `Fejl i ${names}${more}`;
  if (state === "stale") return `Forældede data: ${names}${more}`;
  if (state === "partial") return `Delvis dækning: ${names}${more}`;
  return `Forsinket: ${names}${more}`;
}

export function initials(name: string) {
  const parts = name.trim().split(/[\s\-_.@]+/).filter(Boolean);
  if (!parts.length) return "?";
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[parts.length - 1][0];
  return letters.toLocaleUpperCase("da-DK");
}
