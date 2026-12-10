import { readBusiness, readWebCampaigns } from "../db/facts";
import { fingerprint } from "../db/hash";
import { campaignChannel } from "../domain/campaigns";
import { Amount } from "../domain/metrics";
import { appAsOf, scopeFor, type Scope } from "./contracts";

type SiteFact = Awaited<ReturnType<typeof readBusiness>>[number];
type CampaignFact = Awaited<ReturnType<typeof readWebCampaigns>>[number];
type MeasureName = "sessions" | "checkoutSessions" | "purchaseSessions" | "purchases" | "webRevenue";
type Measurement = { value: string | null; subtotal: string | null; coveredDays: number };
type Sample = Record<MeasureName, number | string | null> & {
  date: string;
  quality: string;
  coverage: string;
  snapshotId?: string | null;
};
type Basis = {
  source: string;
  accountId: string;
  product?: string | null;
  market?: string | null;
  region?: string | null;
  currency: string;
  sourceTimezone: string;
  taxBasis?: string;
  utm?: { source: string; medium: string; campaign: string };
};

const utmAliases: Record<string, string> = {
  googleads: "google", adwords: "google", "google cpc": "google", fb: "meta", ig: "meta", "chatgpt.com": "openai",
  microsoftads: "bing", tv2play: "tv2 play", tv2: "tv2 play", "tv 2 play": "tv2 play",
};

function channelKey(value: string) {
  const normalized = value.trim().toLowerCase().replaceAll(/[-_\s]+/g, " ");
  const platform = campaignChannel({ channel: normalized });
  return platform === "other" ? utmAliases[normalized] ?? normalized : platform;
}

function channelMatches(utmSource: string, filter?: string) {
  if (!filter) return true;
  const source = channelKey(utmSource);
  const selected = channelKey(filter);
  return selected === "other" ? campaignChannel({ channel: source }) === "other" : selected === source;
}

function groupKey(basis: Basis) {
  return JSON.stringify([basis.source, basis.accountId, basis.product ?? "", basis.market ?? "", basis.region ?? "",
    basis.currency, basis.sourceTimezone, basis.taxBasis ?? "", basis.utm?.source ?? "", basis.utm?.medium ?? "", basis.utm?.campaign ?? ""]);
}

function summarize({ basis, samples }: { basis: Basis; samples: Sample[] }, days: number) {
  // A repeated date in the same reporting grain has no documented deduplication rule.
  const dateFrequency = new Map<string, number>();
  for (const { date } of samples) dateFrequency.set(date, (dateFrequency.get(date) ?? 0) + 1);
  const unique = samples.filter((row) => dateFrequency.get(row.date) === 1 && !["missing", "withheld", "not_applicable"].includes(row.quality));
  function measure(name: MeasureName): Measurement {
    const available = unique.filter((row) => row[name] != null);
    const total = available.length ? available.reduce((sum, row) => sum.plus(row[name] ?? 0), new Amount(0)).toString() : null;
    const complete = available.length === days && available.every((row) => row.quality === "ok"
      && !["partial", "missing", "stale", "withheld"].includes(row.coverage));
    return { value: complete ? total : null, subtotal: complete ? null : total, coveredDays: available.length };
  }
  const sessions = measure("sessions");
  const checkoutSessions = measure("checkoutSessions");
  const purchaseSessions = measure("purchaseSessions");
  function share(measurement: Measurement, field: "checkoutSessions" | "purchaseSessions") {
    if (sessions.value === null || measurement.value === null || new Amount(sessions.value).lte(0)) return null;
    if (unique.some((row) => new Amount(row[field] ?? 0).gt(row.sessions ?? 0))) return null;
    return new Amount(measurement.value).div(sessions.value).toString();
  }
  return {
    ...basis, id: fingerprint(groupKey(basis)).slice(0, 24), sessions, checkoutSessions, purchaseSessions,
    purchases: measure("purchases"), webRevenue: measure("webRevenue"),
    checkoutShare: share(checkoutSessions, "checkoutSessions"), purchaseShare: share(purchaseSessions, "purchaseSessions"),
    days, recordedDays: unique.length, duplicateDays: [...dateFrequency.values()].filter((frequency) => frequency > 1).length,
    snapshots: new Set(samples.flatMap(({ snapshotId }) => snapshotId ? [snapshotId] : [])).size,
  };
}

export type PurchaseDataset = ReturnType<typeof summarize>;

export function summarizePurchaseJourneys(siteFacts: SiteFact[], campaignFacts: CampaignFact[], scope: Scope) {
  const site = new Map<string, { basis: Basis; samples: Sample[] }>();
  const campaigns = new Map<string, { basis: Basis; samples: Sample[] }>();
  const days = Math.round((Date.parse(scope.to) - Date.parse(scope.from)) / 86_400_000) + 1;
  function matches(row: Basis & { date: string }) {
    return row.date >= scope.from && row.date <= scope.to
      && (!scope.product || row.product === scope.product) && (!scope.market || row.market === scope.market)
      && (!scope.currency || row.currency === scope.currency);
  }
  function collect(groups: typeof site, basis: Basis, sample: Sample) {
    const key = groupKey(basis);
    const present = groups.get(key);
    if (present) present.samples.push(sample);
    else groups.set(key, { basis, samples: [sample] });
  }

  for (const row of siteFacts) {
    if (scope.channel || row.outcomeType !== "observed_web" || !matches(row)) continue;
    const { source, accountId, product, market, currency, sourceTimezone, taxBasis } = row;
    collect(site, { source, accountId, product, market, currency, sourceTimezone, taxBasis }, {
      ...row, checkoutSessions: null, purchaseSessions: null, purchases: row.observedTransactions, webRevenue: row.observedRevenue,
    });
  }
  for (const row of campaignFacts) {
    if (!matches(row) || !channelMatches(row.utmSource, scope.channel)) continue;
    const { source, accountId, product, market, region, currency, sourceTimezone } = row;
    collect(campaigns, { source, accountId, product, market, region, currency, sourceTimezone,
      utm: { source: row.utmSource, medium: row.utmMedium, campaign: row.utmCampaign } }, row);
  }

  const siteDatasets = [...site.values()].sort((a, b) => Number(Boolean(a.basis.product || a.basis.market))
    - Number(Boolean(b.basis.product || b.basis.market)) || groupKey(a.basis).localeCompare(groupKey(b.basis), "da"));
  const campaignDatasets = [...campaigns.values()].map((group) => summarize(group, days)).sort((a, b) => {
    const sessions = (dataset: PurchaseDataset) => new Amount(dataset.sessions.value ?? dataset.sessions.subtotal ?? 0);
    return sessions(b).cmp(sessions(a)) || (a.utm?.campaign ?? "").localeCompare(b.utm?.campaign ?? "", "da");
  });
  return {
    period: { from: scope.from, to: scope.to },
    site: siteDatasets.map((group) => summarize(group, days)),
    campaigns: campaignDatasets,
  };
}

export async function purchaseJourneys(raw: unknown, mode: string) {
  const scope = scopeFor(raw, appAsOf(mode));
  const dates = { from: scope.from, to: scope.to };
  const [site, campaigns] = await Promise.all([readBusiness(dates), readWebCampaigns(dates)]);
  return summarizePurchaseJourneys(site, campaigns, scope);
}
