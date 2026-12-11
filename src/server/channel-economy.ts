import { readAttribution, readWebCampaigns } from "../db/facts";
import { list, type RecordData } from "../db/store";
import { budgetForecast, budgetForecastSchema, budgetScopeSchema, validateBudgetHierarchy } from "../domain/budget";
import { campaignAccounts, campaignChannel, channelLabels, externalMedia } from "../domain/campaigns";
import { workspaceCampaignAccounts } from "../config/workspace";
import { Amount, attributedMetrics, calendarDays, fundingGroup, mediaMetrics, type Coverage, type MediaRow, type Metric } from "../domain/metrics";
import type { Scope } from "./contracts";
import { mediaCoverage, recordName, scopeFacts } from "./marketing";
import { overviewAdPerformance } from "./overview-performance";
import { summarizePurchaseJourneys } from "./purchase-journeys";

type FactContext = Awaited<ReturnType<typeof scopeFacts>>;
type Attribution = Awaited<ReturnType<typeof readAttribution>>[number];
type Funding = ReturnType<typeof fundingGroup>;
type CampaignAccount = ReturnType<typeof campaignAccounts>[number];

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const normalize = (value: unknown) => text(value).toLocaleLowerCase("da-DK");
const untrackedMedia = /^(?:offline|outdoor|print|radio|tv(?:\s*2)?(?:\s*play)?|streaming|avis(?:er)?)(?:$|[ _-])/i;
const isDigital = (row: { source?: unknown; channel?: unknown }) => !externalMedia(row) && ![row.source, row.channel].some(value => untrackedMedia.test(text(value)));

function platformName(row: { source: string; channel?: string | null }) {
  const platform = campaignChannel(row);
  if (platform === "google") return "Google Ads";
  if (platform === "other") return text(row.channel) || row.source;
  return channelLabels[platform];
}

function isPlatformFilter(value: unknown) {
  return !["", "search", "pmax", "social"].includes(normalize(value)) && campaignChannel({ channel: value }) !== "other";
}

function channelMatches(row: { source?: string; channel?: string | null }, value: string | undefined) {
  if (!value) return true;
  const selected = normalize(value);
  if ([row.source, row.channel].some(candidate => normalize(candidate) === selected)) return true;
  return isPlatformFilter(value) && campaignChannel(row) === campaignChannel({ channel: value });
}

function accountLabel(id: string, source: string, accounts: CampaignAccount[]) {
  if (campaignChannel({ source }) !== "google") return id;
  return accounts.find(account => account.accountId === id)?.name
    ?? ({ "demo-search": "B2C", "demo-b2b": "B2B", "demo-grants": "Grants" } as Record<string, string>)[id]
    ?? id;
}

function grantAccount(source: string, id: string, accounts: CampaignAccount[]) {
  return campaignChannel({ source }) === "google"
    && (id === "demo-grants" || [...workspaceCampaignAccounts, ...accounts].some(account => account.role === "grants" && account.accountId === id));
}

function mediaFor(
  rows: MediaRow[], coverage: FactContext["coverage"], scope: Pick<Scope, "from" | "to" | "product" | "market">,
  funding: Funding, currency: string | undefined, source: string, accountId: string,
) {
  const { from, to, product, market } = scope;
  const basis = { from, to, product, market, accountId, funding, currency };
  return mediaMetrics(rows, {
    ...basis, source, requiredSources: [source], coverage: mediaCoverage(rows, coverage, basis, [source]),
  });
}

function combineSpend(metrics: Metric[], currency: string, incomplete = false): Metric {
  const amounts = metrics.flatMap(metric => {
    const amount = metric.value ?? metric.observedSubtotal;
    return amount == null ? [] : [amount];
  });
  const subtotal = amounts.length ? amounts.reduce((sum, amount) => sum.plus(amount), new Amount(0)).toString() : null;
  const status = subtotal === null ? "missing" : incomplete || metrics.some(metric => !["ok", "stale"].includes(metric.status))
    ? "partial" : metrics.some(metric => metric.status === "stale") ? "stale" : "ok";
  const value = status === "ok" || status === "stale" ? subtotal : null;
  return {
    value, observedSubtotal: subtotal, numerator: subtotal, denominator: null, unit: currency, status,
    coverage: status === "ok" ? "complete" : status,
    reason: status === "ok" ? null : status === "stale" ? "stale_source" : "incomplete_source",
    sources: [...new Set(metrics.flatMap(metric => metric.sources))],
  };
}

function platformAttribution(
  rows: Attribution[], media: MediaRow[], spend: Metric, scope: Scope, channelScoped: boolean, funding: Funding,
) {
  const scoped = Boolean(scope.market || scope.product || channelScoped);
  const matchingCampaigns = new Set(media.filter(row => row.campaignId
    && (!scope.product || scope.product === row.product)
    && (!scope.market || scope.market === row.market))
    .map(row => JSON.stringify([row.date, row.campaignId])));
  const groups = Map.groupBy(rows, row => JSON.stringify([row.metric, row.conversionAction, row.attributionWindow, row.dateBasis]));
  return [...groups.entries()].flatMap(([id, allRows]) => {
    const eligible = scoped ? allRows.filter(row => row.campaignId && matchingCampaigns.has(JSON.stringify([row.date, row.campaignId]))) : allRows;
    const byDay = Map.groupBy(eligible, row => row.date);
    let ambiguous = false;
    const selected = [...byDay.values()].flatMap(day => {
      const totals = day.filter(row => !row.campaignId);
      const byCampaign = totals.length ? [totals] : [...Map.groupBy(day, row => row.campaignId).values()];
      return byCampaign.flatMap(candidates => {
        const base = candidates.filter(row => row.grain !== "campaign_segment");
        const preferred = base.length ? base : candidates;
        ambiguous ||= preferred.length !== 1;
        return preferred.length === 1 ? preferred : [];
      });
    });
    if (!selected.length) return [];
    const first = selected[0];
    const definition = { source: first.source, action: first.conversionAction ?? first.metric, window: first.attributionWindow, dateBasis: first.dateBasis };
    const excluded = (row: Attribution) => ["missing", "withheld", "not_applicable"].includes(row.quality) || row.coverage === "missing";
    const coverage: Coverage = ambiguous || byDay.size < calendarDays(scope.from, scope.to) + 1
      || selected.some(row => excluded(row) || row.quality === "partial" || row.coverage === "partial")
      ? "partial" : selected.some(row => row.quality === "stale" || row.coverage === "stale") ? "stale" : "complete";
    const measure = attributedMetrics(spend, selected.map(row => ({
      ...definition, value: excluded(row) ? null : row.value, conversions: excluded(row) ? null : row.count,
      currency: row.currency ?? "unknown", coverage,
    })), definition);
    const alignedDateBasis = ["interaction", "impression", "source_segments_date", "source_DateStart"].includes(definition.dateBasis);
    const roasReason = funding === "grant_credit" ? "grant_credit"
      : ["", "unknown", "ukendt"].includes(normalize(definition.window)) ? "unknown_attribution_window"
        : !alignedDateBasis ? "unaligned_reporting_date" : null;
    const roas: Metric = roasReason ? { ...measure.roas, value: null, status: "withheld", reason: roasReason } : measure.roas;
    return [{ id, ...definition, metric: first.metric, value: measure.value, conversions: measure.conversions, roas }];
  });
}

function channelLines(current: FactContext, media: MediaRow[], attribution: Attribution[], accounts: CampaignAccount[]) {
  const { scope, coverage } = current;
  const attributionAccounts = new Set(attribution.filter(row => isDigital(row) && channelMatches(row, scope.channel))
    .map(row => JSON.stringify([row.source, row.accountId])));
  const rowGroup = (row: Pick<MediaRow, "source" | "accountId">) => JSON.stringify([row.source, row.accountId]);
  const spendGroups = Map.groupBy(media, rowGroup);
  const attributionGroups = Map.groupBy(attribution, rowGroup);
  const identities = new Set([...spendGroups.keys(), ...attributionAccounts]);

  return [...identities].flatMap(identity => {
    const paid = spendGroups.get(identity) ?? [];
    const outcomes = attributionGroups.get(identity) ?? [];
    const first = paid[0] ?? outcomes[0];
    const { source, accountId } = first;
    const credits = grantAccount(source, accountId, accounts);
    const fundingTypes = new Set(paid.map(fundingGroup));
    if (!fundingTypes.size) fundingTypes.add(credits ? "grant_credit" : "cash");
    return [...fundingTypes].flatMap(funding => {
      const group = paid.filter(row => fundingGroup(row) === funding);
      const attributed = fundingTypes.size === 1 ? outcomes : outcomes.filter(row => {
        const candidates = paid.filter(day => day.date === row.date && (!row.campaignId || row.campaignId === day.campaignId));
        return candidates.length > 0 && candidates.every(day => fundingGroup(day) === funding);
      });
      const recordedCurrencies = new Set([...group, ...attributed].flatMap(row => row.currency ? [row.currency] : []));
      const currencies = scope.currency ? [...recordedCurrencies].filter(currency => currency === scope.currency) : [...recordedCurrencies];
      if (!recordedCurrencies.size && !scope.currency) currencies.push("");
      return currencies.map(currency => {
        const { spend, clicks, impressions, ctr, cpc } = mediaFor(group, coverage, scope, funding, currency || undefined, source, accountId);
        const selected = attributed.filter(row => row.currency === currency);
        return {
          id: JSON.stringify([identity, funding, currency]),
          channel: platformName({ source, channel: "channel" in first ? first.channel : undefined }),
          accountId, accountLabel: accountLabel(accountId, source, accounts), source, currency, funding, spend, clicks, impressions, ctr, cpc,
          attribution: platformAttribution(selected, group.filter(row => row.currency === currency), spend, scope,
            Boolean(scope.channel && !isPlatformFilter(scope.channel)), funding),
        };
      });
    });
  }).sort((a, b) => a.channel.localeCompare(b.channel, "da") || a.accountLabel.localeCompare(b.accountLabel, "da") || a.currency.localeCompare(b.currency));
}

function budgetOverview(budgets: RecordData[], current: FactContext, media: MediaRow[], accounts: CampaignAccount[]) {
  const { scope, coverage } = current;
  const eligible = budgets.flatMap(row => {
    const { data } = row;
    const basis = budgetScopeSchema.safeParse(Object.fromEntries(Object.entries(data).filter(([, value]) => value != null)));
    const forecast = budgetForecastSchema.safeParse({ ...data, spend: null, completeThrough: scope.to });
    if (!basis.success || !forecast.success) return [];
    const channel = basis.data.channel;
    const type = basis.data.costType ?? text(data.type);
    if ((type && !["media", "cash"].includes(type)) || basis.data.funding === "grant_credit" || !isDigital({ channel })) return [];
    if (basis.data.accountId && grantAccount("google_ads", basis.data.accountId, accounts)) return [];
    const { from, to, budget } = forecast.data;
    if (from > scope.to || to < scope.from || (scope.currency && basis.data.currency !== scope.currency)) return [];
    if ((scope.product && basis.data.product !== scope.product) || (scope.market && basis.data.market !== scope.market)) return [];
    if (scope.channel && (!channel || !channelMatches({ channel }, scope.channel))) return [];
    return [{ id: row.id, name: recordName(row), from, to, amount: budget, parentId: text(data.parentId), scope: basis.data, forecast: forecast.data }];
  });
  const planIds = new Set(eligible.map(plan => plan.id));
  const connected = eligible.map(plan => ({ ...plan, parentId: planIds.has(plan.parentId) ? plan.parentId : null }));
  let rootIds: string[];
  try {
    rootIds = validateBudgetHierarchy(connected).rootIds;
  } catch {
    return { totals: [], needsReview: true };
  }
  const totalsByCurrency = Map.groupBy(connected.filter(plan => rootIds.includes(plan.id)), plan => plan.scope.currency);
  let overlappingSpend = false;
  const totals = [...totalsByCurrency].flatMap(([currency, plans]) => {
    if (!currency) return [];
    const measuredBasis = new Set<MediaRow>();
    const measured = plans.map(plan => {
      const from = plan.from > scope.from ? plan.from : scope.from;
      const to = plan.to < scope.to ? plan.to : scope.to;
      const planDays = budgetForecast(plan.forecast).days.filter(day => from <= day.date && day.date <= to);
      const planned = planDays.some(day => day.planned === null) ? null
        : planDays.reduce((sum, day) => sum.plus(day.planned!), new Amount(0)).toString();
      const comparable = { from, to, product: plan.scope.product, market: plan.scope.market };
      const group = media.filter(row => fundingGroup(row) === "cash" && from <= row.date && row.date <= to
        && channelMatches(row, plan.scope.channel) && (!plan.scope.accountId || row.accountId === plan.scope.accountId));
      for (const row of group) {
        if (row.currency !== currency || (comparable.product && row.product !== comparable.product) || (comparable.market && row.market !== comparable.market)) continue;
        overlappingSpend ||= measuredBasis.has(row);
        measuredBasis.add(row);
      }
      const includesOffline = !plan.scope.channel && !plan.scope.accountId && current.media.some(row =>
        !isDigital(row) && from <= row.date && row.date <= to && fundingGroup(row) === "cash"
        && (!plan.scope.product || !row.product || plan.scope.product === row.product)
        && (!plan.scope.market || !row.market || plan.scope.market === row.market));
      const byAccount = Map.groupBy(group, row => JSON.stringify([row.source, row.accountId]));
      const spend = includesOffline ? combineSpend([], currency) : combineSpend([...byAccount.values()].map(rows =>
        mediaFor(rows, coverage, comparable, "cash", currency, rows[0].source, rows[0].accountId).spend), currency);
      return { id: plan.id, name: plan.name, planned, spend };
    });
    const planned = measured.some(plan => plan.planned === null) ? null
      : measured.reduce((sum, plan) => sum.plus(plan.planned!), new Amount(0)).toString();
    const spend = combineSpend(measured.map(plan => plan.spend), currency);
    const variance = planned !== null && spend.value !== null && spend.status === "ok" ? new Amount(spend.value).minus(planned).toString() : null;
    return [{ currency, planned, spend, variance, plans: measured }];
  });
  return { totals: overlappingSpend ? [] : totals, needsReview: overlappingSpend };
}

export async function channelEconomy(raw: unknown, mode: string) {
  const current = await scopeFacts(raw, mode);
  const { scope, metrics } = current;
  const dates = { from: scope.from, to: scope.to };
  const [attribution, budgetRecords, settings, webRows] = await Promise.all([
    readAttribution(dates), list("budget", { limit: 1000 }), list("setting", { filters: { kind: "campaign_account" } }), readWebCampaigns(dates),
  ]);
  const accounts = campaignAccounts(settings, workspaceCampaignAccounts);
  const digital = current.media.filter(isDigital).map(row => grantAccount(row.source, row.accountId, accounts) ? { ...row, funding: "grant_credit" as const } : row);
  const media = digital.filter(row => channelMatches(row, scope.channel));
  const channels = channelLines(current, media, attribution.filter(row => row.source !== "google_ads_b2c_actions"), accounts);
  const performance = overviewAdPerformance(media, attribution, scope, mode);
  const purchaseRoas = performance.isPurchase && performance.basis?.source === "google_ads_b2c_actions"
    && (performance.roas.value !== null || performance.roas.observedSubtotal != null)
    ? { roas: performance.roas, days: performance.matchedDays, periodDays: performance.expectedDays,
      currency: scope.currency ?? "DKK", window: performance.basis.window } : null;
  const spendLines = channels.filter(row => row.funding === "cash" && row.currency);
  const missing = current.required.filter(source => isDigital({ source }) && channelMatches({ source }, scope.channel))
    .some(source => !media.some(row => row.source === source && fundingGroup(row) === "cash"));
  const cashTotals = [...Map.groupBy(spendLines, row => row.currency).entries()].map(([currency, lines]) =>
    combineSpend(lines.map(line => line.spend), currency, missing || media.some(row => !row.currency && row.spend != null && fundingGroup(row) === "cash")));
  const budget = budgetOverview(budgetRecords, current, media, accounts);
  const checkSpend = channels.find(row => row.spend.observedSubtotal !== null && ["partial", "stale"].includes(row.spend.status));
  const checkPlan = budget.totals.flatMap(total => total.plans).find(plan => plan.planned !== null && plan.spend.status === "ok"
    && plan.spend.value !== null && new Amount(plan.spend.value).gt(plan.planned));
  return {
    scope, cashTotals, channels, budget, purchaseRoas,
    business: { revenue: metrics.revenue, orders: metrics.orders },
    web: { revenue: metrics.observedRevenue, transactions: metrics.observedTransactions },
    utm: summarizePurchaseJourneys([], webRows, scope).campaigns,
    highlight: checkPlan ? { type: "plan" as const, id: checkPlan.id, label: checkPlan.name } : checkSpend
      ? { type: "coverage" as const, label: checkSpend.channel, account: checkSpend.accountLabel } : null,
  };
}

export type ChannelEconomyResult = Awaited<ReturnType<typeof channelEconomy>>;
