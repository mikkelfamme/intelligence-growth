import { z } from "zod";

export const keywordText = z.string().trim().min(1, "Skriv et søgeord.").max(160);
export const keywordMarkets = { DK: "Danmark", SE: "Sverige", DE: "Tyskland" } as const;
export const keywordLanguages = { da: "Dansk", en: "Engelsk", sv: "Svensk", de: "Tysk" } as const;
export type KeywordMarket = keyof typeof keywordMarkets;
export type KeywordLanguage = keyof typeof keywordLanguages;

export function keywordPage(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["akvarium.example", "www.akvarium.example"].includes(url.hostname)
      || url.username || url.password || url.port) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export const keywordPageSchema = z.string().trim().max(2000)
  .refine(value => keywordPage(value) !== null, "Brug en https-adresse på akvarium.example.");

export const keywordRecordSchema = z.object({
  name: keywordText,
  page: keywordPageSchema.nullish(),
  use: z.enum(["website", "ads", "both"]).default("both"),
  status: z.enum(["new", "review", "ready", "parked"]).default("new"),
  note: z.string().max(2000).default(""),
  source: z.enum(["manual", "local_idea", "search_console", "keyword_planner"]).default("manual"),
  evidence: z.object({
    reference: z.string().max(2000).optional(),
    keyword: z.string().max(2000).optional(),
    page: keywordPageSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    property: z.string().max(500).optional(),
    market: z.string().max(30).optional(),
    language: z.enum(["da", "en", "sv", "de"]).optional(),
    averageMonthlySearches: z.number().int().nonnegative().nullable().optional(),
    impressions: z.number().int().nonnegative().nullable().optional(),
    clicks: z.number().int().nonnegative().nullable().optional(),
    position: z.number().finite().nullable().optional(),
    snapshotIds: z.array(z.string().max(100)).max(30).optional(),
    fixture: z.boolean().optional(),
  }).optional(),
});

export function keywordKey(value: string) {
  return value.normalize("NFC").toLocaleLowerCase("da-DK").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

export const keywordExclusionModes = ["words", "contains"] as const;
export type KeywordExclusionMode = typeof keywordExclusionModes[number];
export const keywordExclusionQueryLimit = 2000;

export function parseKeywordExclusions(value: string) {
  const unique = new Map<string, string>();
  for (const item of value.split(/[,;\r\n]+/u)) {
    const term = item.trim().replace(/\s+/gu, " ").normalize("NFC");
    const key = keywordKey(term);
    if (key && !unique.has(key)) unique.set(key, term);
  }
  return [...unique.values()];
}

export function keywordExclusionMatcher(terms: readonly string[], mode: KeywordExclusionMode = "words") {
  const keys = terms.map(keywordKey).filter(Boolean);
  if (!keys.length) return () => false;
  const matches = mode === "words" ? keys.map(key => ` ${key} `) : keys;
  return (text: string) => {
    const key = keywordKey(text);
    const input = mode === "words" ? ` ${key} ` : key;
    return matches.some(match => input.includes(match));
  };
}

export function matchesKeyword(query: string, phrase: string) {
  const terms = keywordKey(phrase).split(" ").filter(Boolean);
  const words = keywordKey(query).split(" ");
  return terms.every(term => words.some(word => word === term || (term.length >= 4 && word.startsWith(term))));
}

export type KeywordFact = {
  query?: string;
  page?: string;
  date: string;
  through?: string;
  impressions: number | null;
  clicks: number | null;
  position: string | null;
  snapshotId?: string;
};

export type KeywordObservation = {
  query: string;
  page: string | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  position: number | null;
  isOpportunity: boolean;
  reason: string;
  coverage: "limited";
  dataRange: { from: string; to: string };
  snapshots: string[];
};

export const keywordSortSchema = z.object({
  field: z.enum(["impressions", "clicks", "ctr", "position"]),
  direction: z.enum(["asc", "desc"]),
});
export type KeywordSort = z.infer<typeof keywordSortSchema>;

function compareObservationNames(a: KeywordObservation, b: KeywordObservation) {
  return a.query.localeCompare(b.query, "da-DK") || (a.page ?? "").localeCompare(b.page ?? "");
}

function compareObservations(a: KeywordObservation, b: KeywordObservation, sort?: KeywordSort) {
  if (!sort) return Number(b.isOpportunity) - Number(a.isOpportunity)
    || (b.impressions ?? -1) - (a.impressions ?? -1) || compareObservationNames(a, b);
  const left = a[sort.field];
  const right = b[sort.field];
  if (left === right) return compareObservationNames(a, b);
  if (left === null) return 1;
  if (right === null) return -1;
  return sort.direction === "asc" ? left - right : right - left;
}

type KeywordGroup = {
  query: string;
  page: string | null;
  impressions: number | null;
  clicks: number | null;
  weightedPosition: number;
  positionWeight: number;
  from: string;
  to: string;
  snapshots: Set<string>;
};

function sumKnown(previous: number | null, next: number | null) {
  return previous === null || next === null ? null : previous + next;
}

export function collectKeywordFacts(phrase = "") {
  const groups = new Map<string, KeywordGroup>();
  function add(fact: KeywordFact) {
    const query = fact.query?.trim();
    if (!query || !matchesKeyword(query, phrase)) return;
    const page = fact.page ? keywordPage(fact.page) : null;
    if (fact.page && !page) return;
    const key = JSON.stringify([query.normalize("NFC").toLocaleLowerCase("da-DK"), page]);
    const to = fact.through ?? fact.date;
    let group = groups.get(key);
    if (!group) {
      group = { query, page, impressions: 0, clicks: 0, weightedPosition: 0, positionWeight: 0,
        from: fact.date, to, snapshots: new Set() };
      groups.set(key, group);
    }
    group.impressions = sumKnown(group.impressions, fact.impressions);
    group.clicks = sumKnown(group.clicks, fact.clicks);
    const position = fact.position === null ? NaN : Number(fact.position);
    if (fact.impressions !== null && fact.impressions > 0 && Number.isFinite(position) && position >= 1) {
      group.weightedPosition += position * fact.impressions;
      group.positionWeight += fact.impressions;
    }
    if (fact.date < group.from) group.from = fact.date;
    if (to > group.to) group.to = to;
    if (fact.snapshotId && group.snapshots.size < 30) group.snapshots.add(fact.snapshotId);
  }

  function observations(sort?: KeywordSort) {
    return [...groups.values()].map<KeywordObservation>(({ query, page, impressions, clicks, weightedPosition, positionWeight, from, to, snapshots }) => {
      const position = positionWeight > 0 && positionWeight === impressions ? weightedPosition / positionWeight : null;
      const ctr = impressions !== null && impressions > 0 && clicks !== null ? clicks / impressions : null;
      const noClicks = impressions !== null && impressions > 0 && clicks === 0;
      const isOpportunity = noClicks || (impressions !== null && impressions >= 50 && position !== null && position >= 4 && position <= 20);
      const reason = noClicks
        ? "Søgeordet har visninger uden klik. Gennemgå, om sidens titel og indhold svarer på søgningen."
        : isOpportunity ? "Søgningen har visninger og en placering fra 4 til 20. Se, om den fortjener mere plads på siden."
          : "Se, om siden svarer på det, folk søger efter.";
      return { query, page, impressions, clicks, ctr, position, isOpportunity, reason, coverage: "limited", dataRange: { from, to }, snapshots: [...snapshots] };
    }).sort((a, b) => compareObservations(a, b, sort));
  }

  return { add, observations };
}

export function aggregateKeywordFacts(facts: KeywordFact[], phrase = ""): KeywordObservation[] {
  const collector = collectKeywordFacts(phrase);
  for (const fact of facts) collector.add(fact);
  return collector.observations();
}

export type KeywordIdea = { text: string; reason: string; averageMonthlySearches: number | null };
export type PlannerIdea = {
  text: string;
  averageMonthlySearches: number | null;
  competition: "LOW" | "MEDIUM" | "HIGH" | null;
};

const startingIdeas = [
  { text: "akvarium billetter til en familie", reason: "Undersøg, hvad familier skal vide, når de køber billet." },
  { text: "akvarium årskort pris", reason: "Sammenlign ordvalget årskort og Årskort i søgninger om pris." },
  { text: "akvarium i vinterferien med børn", reason: "Undersøg, om en ferieside kan svare på spørgsmål om besøg med børn." },
  { text: "akvarium åbningstider i weekenden", reason: "Find ud af, om gæster har brug for et tydeligere svar om weekendens åbningstider." },
  { text: "firmaarrangement i akvarium", reason: "Afprøv søgeord om arrangementer for virksomheder." },
  { text: "akvarium parkering pris", reason: "Undersøg, om parkeringssiden svarer på spørgsmål om pris og transport." },
];

export function suggestKeywordCandidates(seed: string, observed: readonly string[]): KeywordIdea[] {
  const existing = new Set([...observed, seed].map(keywordKey));
  const query = seed.trim();
  const variants: Omit<KeywordIdea, "averageMonthlySearches">[] = query ? [
    { text: `${query} i København`, reason: "Undersøg en søgning med tydelig geografisk interesse." },
    { text: `${query} med børn`, reason: "Undersøg, om familier har andre spørgsmål om emnet." },
    { text: `${query} pris`, reason: "Undersøg, om folk vil kende prisen før et køb." },
  ].filter(item => !matchesKeyword(query, item.text.slice(query.length))) : [];
  const candidates = query ? [...startingIdeas.filter(item => matchesKeyword(item.text, query)), ...variants] : startingIdeas;
  return candidates.flatMap(item => {
    const key = keywordKey(item.text);
    if (existing.has(key) || item.text.length > 160) return [];
    existing.add(key);
    return [{ ...item, averageMonthlySearches: null }];
  });
}
