import { z } from "zod";
import { readMode } from "../db/config";
import { publishSnapshot, readKeywordSources, readKeywordTotals, readSearch, type CanonicalFacts, type SearchFactFilters } from "../db/facts";
import { fingerprint, list } from "../db/store";
import { workspaceCampaignAccounts } from "../config/workspace";
import {
  collectKeywordFacts, keywordExclusionMatcher, keywordExclusionModes, keywordExclusionQueryLimit,
  keywordLanguages, keywordMarkets, keywordPage, keywordPageSchema, keywordSortSchema, keywordText,
  parseKeywordExclusions, suggestKeywordCandidates, type KeywordObservation, type KeywordSort, type PlannerIdea,
} from "../domain/keywords";
import { googleAdsKeywordIdeas } from "../integrations/google-ads";
import { propertyContainsUrl, syncSearchConsole } from "../integrations/search-console";
import { SourceError, configuredSource, sourceConfigSchema, sourceSetup, type SourceConfig } from "../integrations/sources";
import { AppError, appAsOf, scopeFor, type Fields } from "./contracts";
import { sourceRuntime } from "./sources-service";

const keywordSource = "search_console_keywords";
const fixtureSource = "search_console_keywords_demo";
const domainProperty = "sc-domain:akvarium.example";
const propertySchema = z.string().max(500).refine(value => value === domainProperty || keywordPage(value) !== null,
  "Vælg en Search Console-ejendom for akvarium.example.");
const researchInput = z.object({
  q: z.string().trim().max(160).optional(),
  page: keywordPageSchema.optional(),
  property: propertySchema.optional(),
});
const filteredResearchInput = researchInput.extend({
  exclude: z.string().max(keywordExclusionQueryLimit).default(""),
  excludeMatch: z.enum(keywordExclusionModes).default("words"),
  keywordSort: keywordSortSchema.shape.field.optional(),
  keywordDirection: keywordSortSchema.shape.direction.optional(),
});
const plannerInput = z.object({
  term: keywordText,
  account: z.string().regex(/^\d{10}$/).optional(),
  page: keywordPageSchema.optional(),
  market: z.enum(["DK", "SE", "DE"]).default("DK"),
  language: z.enum(["da", "en", "sv", "de"]).default("da"),
});

async function activeSources(provider: "search_console" | "google_ads", mode: string): Promise<SourceConfig[]> {
  if (mode !== "production") return [];
  const records = await list("connection", { filters: { provider }, limit: 100 });
  return records.flatMap(record => {
    const parsed = sourceConfigSchema.safeParse(record.data.config);
    if (!parsed.success || parsed.data.activated !== true || parsed.data.paused === true) return [];
    try {
      const config = configuredSource(provider, parsed.data);
      const setup = sourceSetup(provider, config, { mode: readMode() });
      return setup.status === "configured" ? [config] : [];
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SourceError) return [];
      throw error;
    }
  });
}

type SearchSources = Awaited<ReturnType<typeof readKeywordSources>>;

function singleSearchBasis(rows: SearchSources, page?: string) {
  const propertyOnly = !page && rows.some(row => !row.hasPage);
  const basis = propertyOnly ? rows.filter(row => !row.hasPage) : rows;
  const sources = basis.map(row => row.source);
  const preferred = [fixtureSource, keywordSource, "search_console"].find(source => sources.includes(source));
  return { source: preferred ?? sources[0], propertyOnly };
}

function accountOptions(configs: SourceConfig[]) {
  return [...new Set(configs.flatMap(config => config.googleAccounts ?? []))].map(id => {
    const account = workspaceCampaignAccounts.find(candidate => candidate.accountId === id);
    return { id, label: account ? `${account.name} · ${id}` : id };
  });
}

export type KeywordResearch = {
  period: { from: string; to: string };
  property: string | null;
  properties: string[];
  page: string | null;
  status: "ready" | "all_hidden" | "no_match" | "no_measurements";
  evidenceMode: "demo" | "provider" | "local";
  sort: KeywordSort | null;
  observed: KeywordObservation[];
  totalObserved: number;
  ideas: ReturnType<typeof suggestKeywordCandidates>;
  hidden: { observed: number; ideas: number };
  searchConsoleReady: boolean;
  plannerAccounts: ReturnType<typeof accountOptions>;
  connectionUrl: string;
  limited: boolean;
};

export async function keywordResearch(params: Fields, mode: string): Promise<KeywordResearch> {
  const { from, to } = scopeFor(params, appAsOf(mode));
  const filters = filteredResearchInput.parse(params);
  const page = filters.page ? keywordPage(filters.page)! : undefined;
  const range: SearchFactFilters = { from, to, grain: "query", searchType: "web", page };
  const [searchSources, consoleConnections, adsConnections] = await Promise.all([
    readKeywordSources(range),
    activeSources("search_console", mode),
    activeSources("google_ads", mode),
  ]);
  const propertyRows = searchSources.filter(row => propertySchema.safeParse(row.property).success);
  const available = new Set([
    ...propertyRows.map(row => row.property),
    ...consoleConnections.flatMap(config => config.property && propertySchema.safeParse(config.property).success ? [config.property] : []),
  ]);
  const property = filters.property ?? (available.has(domainProperty) ? domainProperty : [...available].sort()[0]) ?? null;
  const basis = singleSearchBasis(propertyRows.filter(row => row.property === property), page);
  const collector = collectKeywordFacts(filters.q);
  if (property && basis.source) await readKeywordTotals({ ...range, property, source: basis.source }, basis.propertyOnly, collector.add);
  const sort: KeywordSort | null = filters.keywordSort ? {
    field: filters.keywordSort,
    direction: filters.keywordDirection ?? (filters.keywordSort === "position" ? "asc" : "desc"),
  } : null;
  const observed = collector.observations(sort ?? undefined);
  const ideas = suggestKeywordCandidates(filters.q ?? "", observed.map(item => item.query));
  const hidden = keywordExclusionMatcher(parseKeywordExclusions(filters.exclude), filters.excludeMatch);
  const visibleObserved = observed.filter(item => !hidden(item.query));
  const visibleIdeas = ideas.filter(item => !hidden(item.text));
  const linked = consoleConnections.some(config => config.property && config.property === property &&
    (!page || propertyContainsUrl(config.property, new URL(page))));
  return {
    period: { from, to },
    property,
    properties: [...available].sort(),
    page: page ?? null,
    status: visibleObserved.length ? "ready" : observed.length ? "all_hidden" : basis.source ? "no_match" : "no_measurements",
    evidenceMode: mode === "demo" ? "demo" : basis.source && [keywordSource, "search_console"].includes(basis.source) ? "provider" : "local",
    sort,
    observed: visibleObserved.slice(0, 60),
    totalObserved: visibleObserved.length,
    ideas: visibleIdeas,
    hidden: { observed: observed.length - visibleObserved.length, ideas: ideas.length - visibleIdeas.length },
    searchConsoleReady: linked,
    plannerAccounts: accountOptions(adsConnections),
    connectionUrl: "/connections",
    limited: false,
  };
}

export async function keywordSearchConsole(body: Fields, mode: string, signal?: AbortSignal) {
  if (mode === "demo" || mode === "test") {
    return { count: 0, message: "Demonstrationen viser de søgeord, der allerede er indlæst." };
  }
  if (mode !== "production") throw new AppError("connection_required", "Hent søgeord fra din private produktionsforbindelse.", 409);
  const { from, to } = scopeFor(body, appAsOf(mode));
  const filters = researchInput.parse(body);
  const page = filters.page ? keywordPage(filters.page)! : undefined;
  const configurations = (await activeSources("search_console", mode)).filter(config =>
    config.property && propertySchema.safeParse(config.property).success &&
    (!filters.property || filters.property === config.property) && (!page || propertyContainsUrl(config.property, new URL(page))));
  const config = configurations.find(config => config.property === domainProperty) ?? configurations[0];
  if (!config?.property) throw new AppError("connection_required", "Aktivér Search Console med læseadgang til akvarium.example under Data og forbindelser.", 409);
  let result: Awaited<ReturnType<typeof syncSearchConsole>>;
  try {
    result = await syncSearchConsole({ ...config, searchGrain: "query", searchType: "web" }, { from, to }, sourceRuntime(readMode(), "search_console", signal), page);
  } catch (error) {
    if (error instanceof SourceError && error.status === 401) {
      throw new AppError("source_credentials", "Search Console kunne ikke bruge forbindelsens læseadgang. Kontrollér forbindelsen under Data og forbindelser.", 409);
    }
    throw error;
  }
  const accountId = page ? `page:${fingerprint([config.property, page])}` : config.property;
  if (result.facts.search.length) {
    await publishSnapshot(keywordSource, { start: from, end: to, accountId }, {
      search: result.facts.search.map(row => ({ ...row, source: keywordSource, accountId })),
    }, {
      observedAt: result.facts.search[0].observedAt,
      coverage: "partial",
      fields: { property: config.property, page: page ?? null, dataset: "keyword_research", evidenceMode: "provider" },
    });
  }
  return {
    count: result.facts.search.length,
    property: config.property,
    message: result.facts.search.length
      ? "Søgeordene er hentet. Search Console leverer et udsnit af forespørgslerne."
      : "Search Console returnerede ingen forespørgsler for valget. Prøv en anden side eller periode.",
  };
}

export type KeywordPlannerResult = {
  items: PlannerIdea[];
  limited: boolean;
  evidenceMode: "demo" | "provider";
  term: string;
  market: keyof typeof keywordMarkets;
  language: keyof typeof keywordLanguages;
  page: string | null;
};

export async function keywordPlanner(body: Fields, mode: string, signal?: AbortSignal): Promise<KeywordPlannerResult> {
  const { term, market, language, account, page: targetPage } = plannerInput.parse(body);
  const page = targetPage ? keywordPage(targetPage) ?? undefined : undefined;
  if (mode === "demo" || mode === "test") {
    const ideas = suggestKeywordCandidates(term, []);
    const items: PlannerIdea[] = [term, ...ideas.map(item => item.text)].map((text, index) => ({
      text, averageMonthlySearches: index % 3 === 2 ? null : [140, 70, 30, 90][index % 4], competition: index % 2 === 0 ? "LOW" : "MEDIUM",
    }));
    return { items, limited: false, evidenceMode: "demo", term, market, language, page: page ?? null };
  }
  const configs = await activeSources("google_ads", mode);
  const selected = configs.find(config => account && config.googleAccounts?.includes(account));
  if (!account || !selected) {
    throw new AppError("connection_required", "Vælg en konto fra en aktiv Google Ads-forbindelse med adgang til Keyword Planner.", 409);
  }
  try {
    const result = await googleAdsKeywordIdeas(selected, sourceRuntime(readMode(), "google_ads", signal), { account, term, market, language, page });
    return { ...result, evidenceMode: "provider", term, market, language, page: page ?? null };
  } catch (error) {
    if (error instanceof SourceError && [401, 403].includes(error.status)) {
      throw new AppError("source_credentials", "Kontoen gav ikke adgang til Keyword Planner. Kontrollér Google Ads-forbindelsen og API-adgangen.", 409);
    }
    throw error;
  }
}

export async function seedKeywordFacts() {
  if (readMode() !== "demo") return;
  const from = "2026-10-27";
  const to = "2026-11-23";
  const existing = await readSearch({ source: fixtureSource, from, to, grain: "query", limit: 1 });
  if (existing.length) return;
  const phrases = [
    { query: "akvarium billetter", page: "https://www.akvarium.example/billetter", impressions: 230, clicks: 18, position: "7.5" },
    { query: "akvarium billetter pris", page: "https://www.akvarium.example/billetter", impressions: 135, clicks: 3, position: "12.2" },
    { query: "aarskort familie dyreliv", page: "https://www.akvarium.example/billetter", impressions: 36, clicks: 0, position: "14.6" },
    { query: "akvarium med børn", page: "https://www.akvarium.example/planlaeg-dit-besoeg", impressions: 74, clicks: 2, position: "9.3" },
    { query: "akvarium i vinterferien", page: "https://www.akvarium.example/planlaeg-dit-besoeg", impressions: 17, clicks: 1, position: "15.1" },
    { query: "akvarium parkering", page: "https://www.akvarium.example/find-vej-og-parkering", impressions: 88, clicks: 16, position: "2.4" },
    { query: "akvarium parkering med barnevogn", page: "https://www.akvarium.example/find-vej-og-parkering", impressions: 23, clicks: 0, position: "8.7" },
  ];
  const search: NonNullable<CanonicalFacts["search"]> = [];
  for (let day = 0; day < 28; day += 1) {
    const date = new Date(Date.parse(from) + day * 86_400_000).toISOString().slice(0, 10);
    for (const [index, phrase] of phrases.entries()) {
      const row = {
        source: fixtureSource, accountId: domainProperty, property: domainProperty, date, searchType: "web", grain: "query" as const,
        sourceTimezone: "America/Los_Angeles", quality: "partial" as const, query: phrase.query,
        impressions: phrase.impressions + (day % 4), clicks: phrase.clicks, position: phrase.position,
      };
      search.push({ ...row, externalId: `${date}:query:${index}` });
      search.push({ ...row, page: phrase.page, externalId: `${date}:query-page:${index}` });
    }
  }
  await publishSnapshot(fixtureSource, { start: from, end: to, accountId: domainProperty }, { search }, {
    coverage: "partial", observedAt: "2026-11-24T08:00:00.000Z",
    fields: { fixture: "keyword-research-v1", dataset: "keyword_research" },
  });
}
