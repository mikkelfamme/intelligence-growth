import { workspaceConfig } from "../config/workspace";
import { campaignChannel } from "../domain/campaigns";
import { Amount, calendarDays, fundingGroup, type MediaRow, type Metric } from "../domain/metrics";
import type { readAttribution } from "../db/facts";
import type { Scope } from "./contracts";
import {
  GOOGLE_ADS_B2C_ACCOUNT as googleAccount,
  GOOGLE_ADS_B2C_ACTION_SOURCE as exactGoogleSource,
  GOOGLE_ADS_B2C_CONVERSION_ACTIONS,
} from "../integrations/source-contract";
const metaAccount = workspaceConfig.metaAccount;
const usable = (quality: string | null | undefined) => !["withheld", "missing", "not_applicable"].includes(quality ?? "");

type Spend = MediaRow & { externalId?: string; sourceTimezone?: string };
type Attribution = Awaited<ReturnType<typeof readAttribution>>[number];
type Pair = { cost: Spend; outcome: Attribution };

export function overviewAdAccount(scope: Scope, mode: string) {
  const channel = scope.channel ? campaignChannel({ channel: scope.channel }) : "google";
  if (channel === "google") return { id: mode === "demo" ? "demo-search" : googleAccount, source: "google_ads", label: "Google Ads B2C" };
  if (channel === "meta") return { id: mode === "demo" ? "demo-social" : metaAccount, source: "meta", label: "Meta Ads" };
  return null;
}

function result(unit: string, value: string | null, sources: string[], complete: boolean, reason = "missing_source", numerator = value, denominator: string | null = null): Metric {
  const status = value === null ? "missing" : complete ? "ok" : "partial";
  return {
    unit, sources, status, value: complete ? value : null, observedSubtotal: status === "partial" ? value : null,
    coverage: status === "ok" ? "complete" : status, numerator, denominator,
    reason: status === "ok" ? null : status === "partial" ? "incomplete_source" : reason,
  };
}

function valueFor(rows: Pair[], unit: string, expectedDays: number, paired: boolean) {
  const eligible = rows.filter(({ outcome }) => outcome.value !== null);
  const spend = eligible.reduce((sum, item) => sum.plus(item.cost.spend ?? 0), new Amount(0));
  const sources = [...new Set(eligible.map(({ outcome }) => outcome.source))];
  const value = eligible.length ? eligible.reduce((sum, { outcome }) => sum.plus(outcome.value ?? 0), new Amount(0)).toString() : null;
  const complete = paired && eligible.length === rows.length && new Set(eligible.map(({ cost }) => cost.date)).size === expectedDays
    && eligible.every(({ cost, outcome }) => cost.quality === "ok" && outcome.quality === "ok" && outcome.attributionWindow !== "ukendt");
  return {
    value: result(unit, value, sources, complete),
    roas: result("multiple", value !== null && spend.gt(0) ? new Amount(value).div(spend).toString() : null,
      sources, complete && spend.gt(0), eligible.length ? "non_positive_spend" : "missing_source", value, eligible.length ? spend.toString() : null),
  };
}

function matches(cost: Spend, outcome: Attribution) {
  if (cost.grain !== outcome.grain || cost.sourceTimezone !== outcome.sourceTimezone) return false;
  if (outcome.grain === "account") return true;
  if (outcome.grain === "campaign") return Boolean(cost.campaignId && cost.campaignId === outcome.campaignId);
  return Boolean(cost.externalId && outcome.externalId === cost.externalId + ":attribution");
}

function pairsFor(costs: Spend[], outcomes: Attribution[], exactAccountAction: boolean) {
  const byDay = Map.groupBy(outcomes, (outcome) => outcome.date);
  let paired = true;
  const pairs: Pair[] = [];
  for (const [date, daily] of Map.groupBy(costs, (cost) => cost.date)) {
    const totals = daily.filter((cost) => cost.grain === "account");
    const campaigns = daily.filter((cost) => cost.grain === "campaign");
    const segmented = daily.filter((cost) => cost.grain === "campaign_segment");
    const spend = totals.length ? totals : exactAccountAction ? [] : campaigns.length ? campaigns : segmented;
    if (!spend.length || totals.length > 1) {
      paired = false;
      continue;
    }
    const dailyOutcomes = byDay.get(date) ?? [];
    for (const cost of spend) {
      const byGrain = dailyOutcomes.filter((outcome) => matches(cost, outcome));
      if (cost.spend === null || byGrain.length !== 1) paired = false;
      else pairs.push({ cost, outcome: byGrain[0] });
    }
  }
  return { pairs, paired };
}

export function overviewAdPerformance(media: Spend[], attribution: Attribution[], scope: Scope, mode: string) {
  const account = overviewAdAccount(scope, mode);
  const unit = scope.currency ?? "DKK";
  const expectedDays = calendarDays(scope.from, scope.to) + 1;
  const scopedDays = (date: string) => date >= scope.from && date <= scope.to;
  const costs = media.filter((row) => row.source === account?.source && row.accountId === account.id && row.currency === unit
    && fundingGroup(row) === "cash" && usable(row.quality) && scopedDays(row.date)
    && (!scope.product || row.product === scope.product) && (!scope.market || row.market === scope.market));
  const related = attribution.filter((row) => row.accountId === account?.id && row.currency === unit && usable(row.quality) && scopedDays(row.date));
  const definitions = mode === "demo" ? [{ source: account?.source, action: "purchase", dateBasis: "conversion_date" }]
    : account?.source === "meta" ? [
      { source: "meta", action: "offsite_conversion.fb_pixel_purchase", dateBasis: "source_DateStart" },
      { source: "meta", action: "offsite_conversion.fb_pixel_purchase", dateBasis: "impression" },
    ] : [
      { source: exactGoogleSource, action: GOOGLE_ADS_B2C_CONVERSION_ACTIONS.purchase, dateBasis: "source_segments_date" },
      { source: "google_ads", action: "google_ads.conversions", dateBasis: "source_segments_date" },
    ];
  const candidates = definitions.map(({ source, action, dateBasis }) => {
    const rows = related.filter((row) => row.dateBasis === dateBasis && row.conversionAction === action && row.source === source);
    const matching = pairsFor(costs, rows, source === exactGoogleSource);
    const windows = new Set(matching.pairs.map(({ outcome }) => outcome.attributionWindow));
    return { ...matching, action, source, basis: windows.size === 1 ? { source, action, dateBasis, window: [...windows][0], accountId: account?.id } : null };
  });
  const selected = candidates.find(({ basis, pairs }) => basis && pairs.some(({ outcome }) => outcome.value !== null));
  const metrics = valueFor(selected?.pairs ?? [], unit, expectedDays, selected?.paired ?? false);
  const dayPairs = Map.groupBy(selected?.pairs ?? [], ({ cost }) => cost.date);
  const trend = new Map([...dayPairs].map(([date, pairs]) => {
    const { roas } = valueFor(pairs, unit, 1, false);
    return [date, roas.value ?? roas.observedSubtotal ?? null];
  }));
  const visits = related.filter((row) => row.source === exactGoogleSource && row.conversionAction === GOOGLE_ADS_B2C_CONVERSION_ACTIONS.storeVisits
    && row.grain === "account" && row.dateBasis === "source_segments_date" && row.count !== null);
  const usableVisits = !scope.product && !scope.market && new Set(visits.map((row) => row.date)).size === visits.length ? visits : [];
  const count = usableVisits.length ? usableVisits.reduce((sum, row) => sum.plus(row.count ?? 0), new Amount(0)).toString() : null;
  const completeVisits = usableVisits.length === expectedDays && usableVisits.every((row) => row.quality === "ok");
  const isPurchase = Boolean(selected && selected.action !== "google_ads.conversions");
  const basisLabel = account && selected ? account.label + (isPurchase ? " · køb" : " · konverteringer") : account?.label;
  const matchedDays = new Set(selected?.pairs.filter(({ outcome }) => outcome.value !== null).map(({ cost }) => cost.date)).size;
  return {
    roas: metrics.roas, attributedValue: metrics.value, trend, basis: selected?.basis ?? null, basisLabel, isPurchase, matchedDays, expectedDays,
    storeVisits: result("visits", count, usableVisits.length ? [exactGoogleSource] : [], completeVisits, scope.product || scope.market ? "unsupported_dimension" : "missing_source"),
  };
}
