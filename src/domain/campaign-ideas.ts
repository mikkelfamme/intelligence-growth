import { dateAdd } from "./metrics";
import { keywordPage, keywordText, type KeywordObservation } from "./keywords";

export type CampaignIdea = {
  id: string;
  title: string;
  message: string;
  nextStep: string;
  measure: string;
  evidence: {
    source: string;
    explanation: string;
    from?: string;
    to?: string;
    partial?: boolean;
    demo?: boolean;
  };
  campaignId?: string;
  publicationPlanId?: string;
  seoCheckId?: string;
  page?: string;
  keyword?: string;
  template: Record<string, unknown>;
};

type RecentCampaign = {
  id: string;
  name: string;
  channel: string;
  accountId: string | null;
  sourceLabel: string;
  status: string;
  tracking: "utm" | "ads";
  primary: string | null;
  measurementConflict?: boolean;
  data: Record<string, unknown>;
  metrics: {
    sessions: string | null;
    purchases: string | null;
    conversions: string | null;
    coverage: string;
    attributionComparable: boolean;
    attributionDefinition: { isPurchase: boolean } | null;
  };
};

type SearchObservation = Pick<KeywordObservation, "query" | "page" | "impressions" | "clicks" | "isOpportunity" | "dataRange">;

type IdeaScope = { from: string; to: string; today: string; product?: string; market?: string; channel?: string };
type PageRecord = { id: string; data: Record<string, unknown> };

const productIdeas: Record<string, { title: string; message: string; keyword: string }> = {
  day_ticket: {
    title: "Gør familiens besøg nemt at planlægge",
    message: "Vis billetvalg, åbningstider og praktiske oplysninger til en familie, der planlægger en tur i akvariet.",
    keyword: "akvarium billetter",
  },
  membership: {
    title: "Forklar værdien af et Årskort",
    message: "Forklar, hvad kortet giver adgang til, og vis hvor gæsten kan se priser og vilkår.",
    keyword: "aarskort",
  },
  gift_card: {
    title: "Gør et gavekort til en nem gaveidé",
    message: "Vis hvordan køberen vælger et gavekort, og hvordan modtageren kan bruge det til et besøg.",
    keyword: "gavekort akvarium",
  },
  events: {
    title: "Giv gæsterne en konkret anledning til at besøge akvariet",
    message: "Fremhæv den konkrete oplevelse, datoen og det praktiske, gæsten skal vide før et køb.",
    keyword: "arrangementer i akvarium",
  },
  b2b: {
    title: "Vis hvordan et firmaarrangement i akvariet kan se ud",
    message: "Vis muligheder for virksomheder, og gør det tydeligt, hvor man kan stille spørgsmål eller sende en forespørgsel.",
    keyword: "firmaarrangement akvarium",
  },
};

const daNumber = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export function siteLandingPage(value: unknown) {
  return typeof value === "string" && value.length <= 2000 ? keywordPage(value) ?? undefined : undefined;
}

function pageProduct(page: string | undefined, pages: PageRecord[]) {
  return page ? pages.find(({ data }) => siteLandingPage(data.url) === page)?.data : undefined;
}

function searchIdea(observations: SearchObservation[], scope: IdeaScope, pages: PageRecord[], demo: boolean) {
  if (scope.channel && !["google", "search"].includes(scope.channel.toLowerCase())) return null;
  const result = observations.find((row) => {
    const linked = pageProduct(siteLandingPage(row.page), pages);
    return row.isOpportunity && keywordText.safeParse(row.query).success && row.impressions !== null && row.clicks !== null
      && (!scope.product || linked?.product === scope.product) && (!scope.market || linked?.market === scope.market);
  });
  if (!result || result.impressions === null || result.clicks === null) return null;
  const page = siteLandingPage(result.page);
  const linked = pageProduct(page, pages);
  return {
    id: `search:${result.query.toLocaleLowerCase("da-DK")}`,
    title: `Undersøg en søgekampagne for “${result.query}”`,
    message: "Svar direkte på det spørgsmål, der ligger i søgningen. Lad annoncen og landingssiden bruge samme ord om tilbuddet.",
    nextStep: page ? "Åbn søgeordet og se, om den målte side besvarer spørgsmålet. Saml de relevante søgeord til en annoncegruppe."
      : "Åbn søgeordet og vælg den side, der besvarer spørgsmålet bedst. Saml de relevante søgeord til en annoncegruppe.",
    measure: "Følg annonceklik og målet på den valgte side, fx billetkøb. Tallene fra Search Console gælder egne organiske søgeresultater.",
    evidence: {
      source: "Search Console",
      explanation: `“${result.query}” har ${daNumber.format(result.impressions)} visninger og ${daNumber.format(result.clicks)} klik i de indlæste søgeresultater.`,
      ...result.dataRange, partial: true, demo,
    },
    keyword: result.query, page,
    template: { name: `Søgning · ${result.query.slice(0, 165)}`, channel: "google", source: "google_ads", tracking: "ads", status: "planned",
      primary: "consideration", product: linked?.product, market: linked?.market },
  } satisfies CampaignIdea;
}

function campaignIdea(item: RecentCampaign, scope: IdeaScope, pages: PageRecord[], demo: boolean) {
  if (item.status !== "active" || item.measurementConflict) return null;
  const product = text(item.data.product);
  const angle = product ? productIdeas[product] : undefined;
  if (!angle) return null;
  const utm = item.tracking === "utm";
  const observedPurchases = Number(utm ? item.metrics.purchases : item.metrics.conversions);
  const utmCampaign = text(item.data.utmCampaign);
  const utmSource = text(item.data.utmSource);
  const utmMedium = text(item.data.utmMedium);
  const utmFields = utmCampaign && utmSource && utmMedium ? { utmSource, utmMedium, utmCampaign: `${utmCampaign.slice(0, 180)}_nyt_budskab` } : null;
  if (!Number.isFinite(observedPurchases) || observedPurchases <= 0
    || (utm ? !(Number(item.metrics.sessions) > 0) || !utmFields : !item.metrics.attributionDefinition?.isPurchase)) return null;
  const page = pages.find(({ data }) => data.product === product && (!data.market || !item.data.market || data.market === item.data.market));
  return {
    id: `measure:${item.id}`,
    title: angle.title,
    message: angle.message,
    nextStep: utm ? "Behold kilden og mediet i linket. Giv det nye budskab sit eget kampagnenavn, så du kan finde tallene i GA4."
      : "Læg budskabet i en særskilt annonce eller annoncegruppe, så du kan se, hvilke klik og køb den får.",
    measure: utm ? "Følg registrerede besøg og køb for det nye link i Købsrejser." : "Følg annonceklik og tilskrevne køb for den nye vinkel.",
    evidence: {
      source: utm ? "GA4" : item.sourceLabel,
      explanation: utm ? `GA4 har registreret ${daNumber.format(observedPurchases)} køb via linket for ${item.name}.`
        : `${item.sourceLabel} tilskriver ${daNumber.format(observedPurchases)} køb til ${item.name}.`,
      from: scope.from, to: scope.to, partial: item.metrics.coverage !== "complete" || (!utm && !item.metrics.attributionComparable), demo,
    },
    campaignId: item.id, page: siteLandingPage(page?.data.url), keyword: angle.keyword,
    template: {
      name: angle.title, channel: item.channel, otherChannel: item.data.otherChannel, tracking: item.tracking,
      source: item.data.source, accountId: item.accountId, market: item.data.market, region: item.data.region, product,
      primary: item.primary ?? "consideration", status: "planned",
      ...(utm ? utmFields : null),
    },
  } satisfies CampaignIdea;
}

function reminderIdea(checks: PageRecord[], pages: PageRecord[], scope: IdeaScope, demo: boolean) {
  const channel = scope.channel?.toLowerCase();
  if (channel && !["google", "search", "meta", "social"].includes(channel)) return null;
  const end = dateAdd(scope.today, 35);
  const upcoming = checks.flatMap(({ id, data }) => {
    const date = text(data.scheduledDate);
    const name = text(data.name);
    const page = siteLandingPage(data.url);
    if (data.status !== "planned" || !date || date < scope.today || date > end || !name || !page) return [];
    const context = pageProduct(page, pages);
    if ((scope.product && scope.product !== context?.product) || (scope.market && scope.market !== context?.market)) return [];
    return [{ id, date, name, page, context }];
  }).sort((left, right) => left.date.localeCompare(right.date))[0];
  if (!upcoming) return null;
  const { id, date, name, page, context } = upcoming;
  const social = channel === "meta" || channel === "social";
  return {
    id: `seo-check:${id}:${social ? "meta" : "google"}`,
    title: "Vurdér om siden kan bruges i en kampagne",
    message: "Brug det konkrete tilbud som overskrift. Fortæl hvad gæsten kan opleve eller købe på siden.",
    nextStep: "Tjek at siden har opdaterede datoer og en tydelig vej til køb. Gem et budskab som kladde, hvis siden passer til kampagnen.",
    measure: "Vælg en måling fra start, fx besøg på siden eller køb af den relevante billet.",
    seoCheckId: id, page, keyword: productIdeas[String(context?.product)]?.keyword,
    evidence: { source: "SEO-kalender", explanation: `Der er planlagt et sidetjek. Opgaven hedder “${name}”.`, from: date, demo },
    template: { name: `Kampagne · ${name.slice(0, 165)}`, channel: social ? "meta" : "google", source: social ? "meta" : "google_ads",
      tracking: "ads", status: "planned", primary: "consideration", product: context?.product, market: context?.market },
  } satisfies CampaignIdea;
}

export function generateCampaignIdeas(input: {
  campaigns: RecentCampaign[];
  search: SearchObservation[];
  checks: PageRecord[];
  pages: PageRecord[];
  scope: IdeaScope;
  tracking?: "ads" | "utm";
  demo: boolean;
}) {
  const { campaigns, search, checks, scope, tracking, demo } = input;
  const pages = [...checks.filter(({ data }) => data.product || data.market), ...input.pages];
  const ideas: CampaignIdea[] = [];
  if (tracking !== "utm") {
    const organic = searchIdea(search, scope, pages, demo);
    if (organic) ideas.push(organic);
    const upcoming = reminderIdea(checks, pages, scope, demo);
    if (upcoming) ideas.push(upcoming);
  }
  const measured = new Set<string>();
  for (const campaign of campaigns) {
    const product = String(campaign.data.product);
    if ((tracking && campaign.tracking !== tracking) || measured.has(product)) continue;
    const idea = campaignIdea(campaign, scope, pages, demo);
    if (idea) {
      ideas.push(idea);
      measured.add(product);
    }
    if (measured.size === 2) break;
  }
  if (ideas.length || tracking === "utm") return ideas;
  const product = scope.product ?? "day_ticket";
  const angle = productIdeas[product];
  if (!angle) return ideas;
  const selected = scope.channel?.toLowerCase();
  if (selected && !["google", "search", "meta", "social"].includes(selected)) return ideas;
  const social = selected === "meta" || selected === "social";
  return [{
    id: `starting-point:${product}:${social ? "meta" : "google"}:${scope.market ?? "all"}`,
    title: angle.title,
    message: angle.message,
    nextStep: "Vælg den side, der bedst passer til budskabet. Brug Søgeord til at undersøge, hvad din målgruppe søger efter.",
    measure: "Vælg på forhånd, hvad der gør idéen nyttig, fx billetkøb eller relevante besøg på siden.",
    evidence: { source: "Startidé", explanation: "Et konkret budskab, du kan undersøge og tilpasse." },
    keyword: angle.keyword,
    template: { name: angle.title, channel: social ? "meta" : "google", source: social ? "meta" : "google_ads",
      tracking: "ads", status: "planned", primary: "consideration", product, market: scope.market },
  } satisfies CampaignIdea];
}

export function campaignIdeaBrief(idea: CampaignIdea) {
  return [idea.message, idea.nextStep, idea.measure, idea.page, idea.keyword ? `Undersøg søgeordet “${idea.keyword}”.` : undefined].filter(Boolean).join("\n\n");
}
