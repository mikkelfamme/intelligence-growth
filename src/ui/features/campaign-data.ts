import { array, object, string, type Entry } from "../api";
import type { Choice } from "../records";
import { campaignChannel, demoAccounts, type KnownAccount } from "../../domain/campaigns";
import type { CampaignIdea } from "../../domain/campaign-ideas";

export const campaignChannels = [
  { value: "google", label: "Google" }, { value: "meta", label: "Meta" },
  { value: "openai", label: "OpenAI" }, { value: "bing", label: "Bing" }, { value: "other", label: "Andet" },
];

export const campaignStatuses = [
  { value: "active", label: "Aktiv" }, { value: "planned", label: "Planlagt" },
  { value: "paused", label: "Sat på pause" }, { value: "ended", label: "Afsluttet" },
];

export const campaignViewKind = "campaign_view";
export const campaignViewId = "kampagnevisning";
export const campaignColumns = [
  { id: "results", label: "Måling i perioden", description: "Køb, konverteringer eller trafik efter kampagnens datakilde." },
  { id: "roas", label: "Tilskrevet ROAS", description: "Annoncekildens konverteringsværdi delt med forbruget for de samme måledage og i samme valuta." },
  { id: "purchases", label: "Køb (GA4)", description: "Køb observeret i GA4 for det tilknyttede UTM-link." },
  { id: "webRevenue", label: "Omsætning (GA4)", description: "Omsætning observeret i GA4 for det tilknyttede UTM-link." },
  { id: "clicks", label: "Annonceklik" },
  { id: "impressions", label: "Eksponeringer" },
  { id: "spend", label: "Forbrug" },
  { id: "status", label: "Status" },
  { id: "purpose", label: "Formål" },
  { id: "location", label: "Land og område" },
  { id: "follow", label: "Følg" },
] as const;
export type CampaignColumnId = typeof campaignColumns[number]["id"];
export const defaultCampaignColumns = ["results", "roas", "status", "purpose", "follow"] as const satisfies readonly CampaignColumnId[];

export const funnelSteps = [
  { value: "awareness", label: "Kendskab", guest: "Jeg har ikke tænkt på at besøge akvariet endnu.", task: "Skab interesse hos relevante gæster." },
  { value: "consideration", label: "Overvejelse", guest: "Jeg leder efter noget at opleve.", task: "Gør et besøg til en relevant mulighed." },
  { value: "conversion", label: "Konvertering", guest: "Jeg overvejer at købe billet eller kort.", task: "Gør det nemt at vælge og købe." },
  { value: "retention", label: "Fastholdelse", guest: "Jeg har købt eller besøgt os før.", task: "Giv gæsten en anledning til at komme igen." },
] as const;

const sourceChoices = [
  { value: "google_ads", label: "Google Ads" }, { value: "meta", label: "Meta Ads" },
  { value: "ga4", label: "GA4 · UTM-data" }, { value: "manual", label: "Manuel registrering eller filimport" },
];

export const countries = [
  { value: "DK", label: "Danmark" }, { value: "SE", label: "Sverige" },
  { value: "DE", label: "Tyskland" }, { value: "NO", label: "Norge" },
];
export const products = [
  { value: "day_ticket", label: "Dagsbilletter" }, { value: "membership", label: "Årskort" },
  { value: "events", label: "Kulturarrangementer" }, { value: "b2b", label: "B2B" },
  { value: "gift_card", label: "Gavekort" },
];
export const periodRegions = ["Sjælland", "Hovedstaden", "Fyn", "Jylland"];

export type CampaignItem = Entry & {
  channel: string; channelLabel: string; accountLabel: string | null; sourceLabel: string;
  status: string; tracking: "ads" | "utm"; following: boolean; primary: string | null;
  funding?: "cash" | "grant_credit" | null;
  statusBasis?: "recent_activity" | "dates" | "manual" | "unknown";
  measurementConflict?: boolean;
  metrics: CampaignMetrics;
};
export type CampaignMetrics = {
  spend?: string | null; clicks?: string | number | null; impressions?: string | number | null;
  conversions?: string | null; conversionValue?: string | null; attributedRoas?: string | null; sessions?: string | number | null;
  purchases?: string | number | null; webRevenue?: string | null; webCurrency?: string; currency?: string; coverage?: string;
  attributionDefinition?: { source: string; action: string; window: string; dateBasis: string } | null;
};
export type CampaignFacets = Partial<Record<"channels" | "accounts" | "products" | "markets" | "regions", Choice[]>>;
export type SavedCampaignIdea = Entry & { data: { name: string; idea: CampaignIdea } };
export type CampaignPortfolio = { items: CampaignItem[]; opportunities?: CampaignIdea[]; savedIdeas?: SavedCampaignIdea[]; filters?: CampaignFacets };

export function campaignSource(channel: string, tracking: string) {
  if (tracking === "utm") return "ga4";
  return channel === "google" ? "google_ads" : channel === "meta" ? "meta" : "manual";
}

export function sourceOptions(channel: string, tracking: string, current: string) {
  const choices = tracking === "utm" ? sourceChoices.filter(({ value }) => value === "ga4") :
    sourceChoices.filter(({ value }) => value === campaignSource(channel, tracking) || value === "manual");
  return withCurrent(choices, current);
}

export function channelValue(value: unknown, source?: unknown) {
  return campaignChannel({ channel: value, source });
}

// Google Ads-kontiene kommer fra serveren (/system → googleAdsAccounts, styret af WORKSPACE_GOOGLE_ADS_ACCOUNTS).
// Arbejdsrummet sætter listen, når status er hentet; indtil da bruges de opdigtede demokonti.
let configuredAccounts: readonly KnownAccount[] = demoAccounts;
export function configureCampaignAccounts(value: unknown) {
  const parsed = array<Record<string, unknown>>(value).flatMap((item) => {
    const role = string(item.role);
    return typeof item.accountKey === "string" && typeof item.accountId === "string" && typeof item.name === "string"
      && (role === "primary" || role === "standard" || role === "grants")
      ? [{ accountKey: item.accountKey, accountId: item.accountId, name: item.name, role } as KnownAccount] : [];
  });
  if (parsed.length) configuredAccounts = parsed;
}

export function campaignAccounts(settings: Entry[]) {
  return configuredAccounts.map(({ accountKey: key, accountId, name, role }) => {
    const entry = settings.find(({ data, archivedAt }) => !archivedAt && data.kind === "campaign_account" && data.accountKey === key);
    return { key, entry, role, label: string(entry?.data.name, name), value: string(entry?.data.accountId, accountId) };
  });
}

export function templates(settings: Entry[]) {
  return settings.filter(({ data, archivedAt }) => !archivedAt && data.kind === "campaign_template")
    .sort((a, b) => string(a.data.name).localeCompare(string(b.data.name), "da"));
}

export function categoryOptions(settings: Entry[], dimension: string) {
  return settings.filter(({ data, archivedAt }) => !archivedAt && data.kind === "category" && data.dimension === dimension)
    .flatMap(({ data }) => typeof data.value === "string" && typeof data.name === "string" ? [{ value: data.value, label: data.name }] : []);
}

export function withCurrent(choices: readonly Choice[], current: string) {
  return mergeChoices(choices, current ? [{ value: current, label: current }] : []);
}

export function mergeChoices(...groups: (readonly Choice[] | undefined)[]): Choice[] {
  const byValue = new Map<string, Choice>();
  for (const group of groups) {
    for (const choice of group ?? []) {
      if (choice.value && !byValue.has(choice.value)) byValue.set(choice.value, choice);
    }
  }
  return [...byValue.values()];
}

export function optionLabel(value: unknown, choices: readonly Choice[], fallback = "—") {
  const key = string(value);
  return choices.find((choice) => choice.value === key)?.label ?? (key || fallback);
}

export function campaignRoleLabel(value: unknown) {
  return optionLabel(value, funnelSteps, "Ikke valgt");
}

export function templateDefaults(entry: Entry, settings: Entry[]) {
  const defaults = object(entry.data.defaults);
  const account = campaignAccounts(settings).find(({ key }) => key === defaults.accountKey);
  return account ? { ...defaults, accountId: account.value } : defaults;
}

export function campaignExtraParams(params: URLSearchParams) {
  return Object.fromEntries([...params.entries()].filter(([key]) => !["id", "new", "opportunity"].includes(key)));
}

export function campaignFilters(params: URLSearchParams, defaultStatus: string) {
  const status = params.get("status") || defaultStatus;
  return {
    status: status === "all" ? undefined : status, q: params.get("q") || undefined,
    accountId: params.get("accountId") || undefined, region: params.get("region") || undefined,
    tracking: params.get("tracking") || undefined, stage: params.get("stage") || undefined,
    following: params.get("following") === "true" ? "true" : undefined,
  };
}

export function campaignItems(data?: CampaignPortfolio) {
  return array<CampaignItem>(data?.items);
}
