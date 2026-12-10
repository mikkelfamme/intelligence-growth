import { Temporal } from "@js-temporal/polyfill"
import Decimal from "decimal.js"
import { z } from "zod"

export const BUSINESS_TIME_ZONE = "Europe/Copenhagen"
export const Amount = Decimal.clone({ precision: 48, rounding: Decimal.ROUND_HALF_EVEN, toExpNeg: -1000, toExpPos: 1000 })
const decimalText = /^-?\d+(?:\.\d+)?$/
export const amountSchema = z.union([
  z.string().max(100).regex(decimalText),
  z.number().finite(),
])
export type AmountInput = z.infer<typeof amountSchema>

export const dateSchema = z.iso.date()
const currencySchema = z.string().regex(/^[A-Z]{3}$/)
const countSchema = z.number().int().nonnegative().nullable().optional()
const dimensions = ["product", "market", "channel"] as const
export const coverageSchema = z.enum(["complete", "partial", "missing", "stale"])
export type Coverage = z.infer<typeof coverageSchema>
export type MetricStatus = "ok" | "partial" | "missing" | "stale" | "not_applicable" | "withheld"

export interface Metric {
  value: string | null
  unit: string
  status: MetricStatus
  numerator: string | null
  denominator: string | null
  reason: string | null
  coverage: Coverage
  sources: string[]
  observedSubtotal?: string | null
}

export class DomainError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = "DomainError"
  }
}

export function businessDate(asOf: string | Date = new Date()): string {
  const instant = typeof asOf === "string" ? asOf : asOf.toISOString()
  return Temporal.Instant.from(instant).toZonedDateTimeISO(BUSINESS_TIME_ZONE).toPlainDate().toString()
}

export function dateAdd(date: string, days: number): string {
  return Temporal.PlainDate.from(dateSchema.parse(date)).add({ days }).toString()
}

export function calendarDays(from: string, to: string): number {
  return Temporal.PlainDate.from(dateSchema.parse(from)).until(
    Temporal.PlainDate.from(dateSchema.parse(to)),
  ).days
}

export function completedPeriod(asOf: string | Date = new Date(), length = 28) {
  if (!Number.isInteger(length) || length < 1 || length > 3660) {
    throw new DomainError("validation_error", "Perioden skal omfatte 1–3.660 kalenderdage.")
  }
  const to = dateAdd(businessDate(asOf), -1)
  return { from: dateAdd(to, 1 - length), to }
}

export function comparisonPeriod(
  current: { from: string; to: string },
  method: "previous" | "last_year" | "manual",
  manual?: { from: string; to: string },
) {
  const length = calendarDays(current.from, current.to) + 1
  if (length < 1) throw new DomainError("validation_error", "Startdato skal komme før slutdato.")
  switch (method) {
    case "previous":
      return { from: dateAdd(current.from, -length), to: dateAdd(current.from, -1) }
    case "last_year":
      return {
        from: Temporal.PlainDate.from(current.from).subtract({ years: 1 }).toString(),
        to: Temporal.PlainDate.from(current.to).subtract({ years: 1 }).toString(),
      }
    case "manual":
      if (!manual || calendarDays(manual.from, manual.to) < 0) {
        throw new DomainError("validation_error", "Angiv en start- og slutdato for sammenligningen.")
      }
      return manual
  }
}

export function compareValues(baseline: AmountInput | null, current: AmountInput | null) {
  if (baseline === null || current === null) {
    return { absoluteChange: null, relativeChange: null, reason: "missing_value" }
  }
  const base = new Amount(baseline)
  const difference = new Amount(current).minus(base)
  return {
    absoluteChange: difference.toString(),
    relativeChange: base.isZero() ? null : difference.div(base.abs()).toString(),
    reason: base.isZero() ? "zero_baseline" : null,
  }
}

export const mediaRowSchema = z.object({
  source: z.string().min(1),
  accountId: z.string().min(1),
  date: dateSchema,
  campaignId: z.string().nullable().optional(),
  product: z.string().nullable().optional(),
  market: z.string().nullable().optional(),
  channel: z.string().nullable().optional(),
  spend: amountSchema.nullable(),
  currency: currencySchema.nullable().optional(),
  funding: z.enum(["cash", "grant_credit", "grant"]).optional(),
  grain: z.enum(["account", "campaign", "campaign_segment", "daily", "product"]).optional(),
  device: z.string().nullable().optional(),
  network: z.string().nullable().optional(),
  impressions: countSchema,
  clicks: countSchema,
  clickDefinition: z.string().nullable().optional(),
  impressionDefinition: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
})
export type MediaRow = z.infer<typeof mediaRowSchema>

export const metricScopeSchema = z.object({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  source: z.string().optional(),
  accountId: z.string().optional(),
  campaignId: z.string().optional(),
  product: z.string().optional(),
  market: z.string().optional(),
  channel: z.string().optional(),
  currency: currencySchema.optional(),
  funding: z.enum(["cash", "grant_credit"]).optional(),
  requiredSources: z.array(z.string()).optional(),
  coverage: z.record(z.string(), coverageSchema).optional(),
})
export type MetricScope = z.infer<typeof metricScopeSchema>

function known(value: string | null | undefined) {
  return typeof value === "string" && value.length > 0 && value !== "unknown"
}

function amountSum(rows: MediaRow[], field: "spend" | "impressions" | "clicks"): string | null {
  const values = rows.flatMap((row) => row[field] == null ? [] : [row[field]])
  return values.length ? values.reduce<Decimal>((sum, value) => sum.plus(value), new Amount(0)).toString() : null
}

function mergeCoverage(base: Coverage, observed: boolean, incomplete: boolean): Coverage {
  if (!observed) return "missing"
  if (base === "partial" || base === "missing" || incomplete) return "partial"
  return base
}

function total(
  observed: string | null,
  unit: string,
  coverage: Coverage,
  sources: string[],
  withheldReason?: string,
): Metric {
  const status = withheldReason ? "withheld" : coverage === "complete" ? "ok" : coverage
  const reason = withheldReason ?? (status === "ok" ? null : status === "stale" ? "stale_source" : "incomplete_source")
  const value = status === "ok" || status === "stale" ? observed : null
  return { value, observedSubtotal: withheldReason ? null : observed, unit, status, reason, coverage, numerator: observed, denominator: null, sources }
}

function ratio(
  numerator: Metric,
  denominator: Metric,
  unit: string,
  multiplier = 1,
  incompatible = false,
): Metric {
  const sources = [...new Set([...numerator.sources, ...denominator.sources])]
  const metric: Metric = {
    value: null,
    unit,
    status: "ok",
    numerator: numerator.value,
    denominator: denominator.value,
    coverage: "complete",
    reason: null,
    sources,
  }
  if (incompatible) return { ...metric, status: "withheld", reason: "incompatible_measurement" }
  const unavailable = [numerator, denominator].find((input) => input.value === null)
  if (unavailable) {
    return { ...metric, status: unavailable.status, reason: unavailable.reason, coverage: unavailable.coverage }
  }
  const bottom = new Amount(denominator.value!)
  if (bottom.isZero()) return { ...metric, status: "not_applicable", reason: "zero_denominator" }
  const stale = [numerator, denominator].some((input) => input.status === "stale")
  return {
    ...metric,
    value: new Amount(numerator.value!).times(multiplier).div(bottom).toString(),
    coverage: stale ? "stale" : "complete",
    status: stale ? "stale" : "ok",
    reason: stale ? "stale_source" : null,
  }
}


export function fundingGroup(row: MediaRow): "cash" | "grant_credit" {
  return row.funding === "grant" || row.funding === "grant_credit" ? "grant_credit" : "cash"
}

function accountGrain(row: MediaRow) {
  return JSON.stringify([row.source, row.accountId, row.date, row.currency ?? null, fundingGroup(row)])
}

export function selectCampaignDetailRows(rows: MediaRow[], scope: MetricScope = {}) {
  const groups = new Map<string, MediaRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([accountGrain(row), row.campaignId])
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  const chosen: MediaRow[] = []
  let partial = false
  for (const group of groups.values()) {
    const plain = group.filter((row) => row.grain !== "campaign_segment")
    const segmented = group.filter((row) => row.grain === "campaign_segment")
    if (plain.length && (!segmented.length || dimensions.every((key) => !scope[key] || plain.every((row) => known(row[key]))))) {
      chosen.push(...plain)
      continue
    }
    const shapes = new Map<string, MediaRow[]>()
    for (const row of segmented) {
      const key = JSON.stringify([known(row.device), known(row.network)])
      const group = shapes.get(key) ?? []
      group.push(row)
      shapes.set(key, group)
    }
    const preferred = [...shapes.values()].sort((a, b) => {
      const knownCount = (items: MediaRow[]) => items.filter((row) => dimensions.every((dimension) => !scope[dimension] || known(row[dimension]))).length
      return knownCount(b) - knownCount(a)
    })[0] ?? []
    partial ||= shapes.size > 1 || knownSpendMismatch(plain, preferred)
    chosen.push(...preferred)
  }
  return { rows: chosen, partial }
}

function knownSpendMismatch(parent: MediaRow[], children: MediaRow[]) {
  const amount = amountSum(parent, "spend")
  const details = amountSum(children, "spend")
  return amount !== null && (details === null || !new Amount(amount).eq(details))
}

function chooseGrain(rows: MediaRow[], scope: MetricScope) {

  const selected = new Map<string, { accounts: MediaRow[]; details: MediaRow[] }>()
  for (const row of rows) {
    const key = accountGrain(row)
    const group = selected.get(key) ?? { accounts: [], details: [] }
    if (row.campaignId == null) group.accounts.push(row)
    else group.details.push(row)
    selected.set(key, group)
  }
  let partial = false
  const chosen = Array.from(selected.values()).flatMap(({ accounts, details }) => {
    const filters = dimensions.filter((dimension) => scope[dimension] !== undefined)
    if (accounts.length && !scope.campaignId && filters.every((dimension) => accounts.every((row) => known(row[dimension])))) {
      return accounts
    }
    const selectedDetails = selectCampaignDetailRows(details, scope)
    partial ||= selectedDetails.partial
    if (scope.campaignId || !accounts.length) return selectedDetails.rows
    if (!selectedDetails.rows.length) return accounts
    partial ||= knownSpendMismatch(accounts, selectedDetails.rows)
    return selectedDetails.rows
  })
  return { rows: chosen, partial }
}

function couldMatch(row: MediaRow, scope: MetricScope) {
  return dimensions.every((dimension) => !scope[dimension] || !known(row[dimension]) || row[dimension] === scope[dimension])
}

function dimensionCoverage(rows: MediaRow[], scope: MetricScope) {
  const active = dimensions.filter((dimension) => scope[dimension] !== undefined)
  const possible = rows.filter((row) => couldMatch(row, scope))
  const unsupported = possible.length ? active.filter((dimension) => possible.every((row) => !known(row[dimension]))) : []
  const partial = active.some((dimension) => possible.some((row) => !known(row[dimension])))
  const matched = possible.filter((row) => active.every((dimension) => row[dimension] === scope[dimension]))
  return { unsupported, partial, matched }
}

function sourceCoverage(
  rows: MediaRow[],
  required: string[],
  declared: MetricScope["coverage"],
  partial: boolean,
): Coverage {
  if (!rows.length) return "missing"
  const observed = new Set(rows.map((row) => row.source))
  if (partial || required.some((source) => {
    const status = declared?.[source]
    return !observed.has(source) || status === "missing" || status === "partial"
  }) || rows.some((row) => ["missing", "partial", "withheld"].includes(row.quality ?? ""))) return "partial"
  if (required.some((source) => declared?.[source] === "stale") || rows.some((row) => row.quality === "stale")) {
    return "stale"
  }
  return "complete"
}

function incompatibleDefinitions(rows: MediaRow[], field: "clickDefinition" | "impressionDefinition") {
  const measured = rows.filter((row) => field === "clickDefinition" ? row.clicks != null : row.impressions != null)
  const definitions = new Set(measured.flatMap((row) => row[field] ? [row[field]] : []))
  const sources = new Set(measured.map((row) => row.source))
  return definitions.size > 1 || sources.size > 1 && measured.some((row) => !row[field])
}

export function mediaMetrics(input: MediaRow[], filters: MetricScope = {}) {
  const scope = metricScopeSchema.parse(filters)
  if (scope.from && scope.to && scope.from > scope.to) {
    throw new DomainError("validation_error", "Startdato skal komme før slutdato.")
  }
  const candidates = input.filter((row) => {
    return (!scope.from || row.date >= scope.from)
      && (!scope.to || row.date <= scope.to)
      && (!scope.source || row.source === scope.source)
      && (!scope.accountId || row.accountId === scope.accountId)
      && (!scope.campaignId || row.campaignId === scope.campaignId)
      && (!scope.funding || fundingGroup(row) === scope.funding)
  })
  const currencyCandidates = scope.currency ? candidates.filter((row) => row.currency === scope.currency) : candidates
  const unknownCurrency = candidates.some((row) => !row.currency && row.spend !== null && couldMatch(row, scope))
  const grains = chooseGrain(currencyCandidates, scope)
  const { unsupported, partial, matched } = dimensionCoverage(grains.rows, scope)
  const required = scope.requiredSources ?? [...new Set(candidates.map((row) => row.source))]
  const coverage = sourceCoverage(grains.rows, required, scope.coverage, grains.partial || partial || unknownCurrency)
  const sources = [...new Set(matched.map((row) => row.source))]
  const currencies = [...new Set(matched.flatMap((row) => row.currency ? [row.currency] : []))]
  const fundingKinds = new Set(matched.map(fundingGroup))
  const currency = scope.currency ?? (currencies.length === 1 ? currencies[0] : "currency")
  const incompatibleSpend = currencies.length > 1 || fundingKinds.size > 1
  const spendReason = incompatibleSpend
    ? "incompatible_currency_and_funding"
    : unsupported.length ? "unsupported_dimension"
      : unknownCurrency && (!scope.currency || !currencyCandidates.length) ? "unknown_currency" : undefined
  const dimensionReason = unsupported.length ? "unsupported_dimension" : undefined
  const sum = (field: "spend" | "impressions" | "clicks", unit: string, reason?: string) => {
    const explicitlyExcluded = matched.length === 0 && coverage === "complete" && grains.rows.length > 0
    const value = explicitlyExcluded ? "0" : amountSum(matched, field)
    return total(value, unit, mergeCoverage(coverage, value !== null, matched.some((row) => row[field] == null)), sources, reason)
  }
  const spend = sum("spend", currency, spendReason)
  const impressions = sum("impressions", "impressions", dimensionReason)
  const clicks = sum("clicks", "clicks", dimensionReason)
  const impressionMismatch = incompatibleDefinitions(matched, "impressionDefinition")
  const clickMismatch = incompatibleDefinitions(matched, "clickDefinition")
  return {
    coverage,
    unsupported,
    rowCount: matched.length,
    spend,
    impressions,
    clicks,
    cpm: ratio(spend, impressions, `${currency}/1000 impressions`, 1000, impressionMismatch),
    cpc: ratio(spend, clicks, `${currency}/click`, 1, clickMismatch),
    ctr: ratio(clicks, impressions, "ratio", 1, impressionMismatch || clickMismatch),
  }
}

export interface AttributionRow {
  source: string
  action: string
  window: string
  dateBasis: string
  conversions: AmountInput | null
  value: AmountInput | null
  currency: string
  coverage?: Coverage
}

export function attributedMetrics(
  spend: Metric,
  rows: AttributionRow[],
  definition: { source: string; action: string; window: string; dateBasis: string },
) {
  const selected = rows.filter((row) => row.source === definition.source && row.action === definition.action
    && row.window === definition.window && row.dateBasis === definition.dateBasis)
  const sources = [definition.source]
  const aggregate = (field: "conversions" | "value", unit: string) => {
    const knownValues = selected.flatMap((row) => row[field] === null ? [] : [row[field]])
    const value = knownValues.length ? knownValues.reduce<Decimal>((sum, item) => sum.plus(item), new Amount(0)).toString() : null
    const incomplete = selected.some((row) => row.coverage === "partial" || row.coverage === "missing")
    const stale = selected.some((row) => row.coverage === "stale")
    const coverage = knownValues.length === 0 ? "missing" : incomplete || knownValues.length < selected.length
      ? "partial" : stale ? "stale" : "complete"
    return total(value, unit, coverage, sources)
  }
  const conversions = aggregate("conversions", "conversions")
  const value = aggregate("value", spend.unit)
  const validSpend = spend.sources.length === 1 && spend.sources[0] === definition.source
  return {
    ...definition,
    type: "platform_attributed",
    conversions,
    value,
    cpa: ratio(spend, conversions, `${spend.unit}/conversion`, 1, !validSpend),
    roas: ratio(value, spend, "ratio", 1, !validSpend || selected.some((row) => row.currency !== spend.unit)),
  }
}

export function netRevenue(
  original: AmountInput,
  refunds: AmountInput | readonly (AmountInput | { amount: AmountInput })[],
): string {
  const entries = Array.isArray(refunds) ? refunds : [refunds]
  let result = new Amount(original)
  if (result.isNegative()) throw new DomainError("validation_error", "Ordrebeløbet skal være mindst nul.")
  for (const entry of entries) {
    const refund = new Amount(typeof entry === "object" ? entry.amount : entry)
    if (refund.isNegative()) throw new DomainError("validation_error", "Refunderingsbeløbet skal være mindst nul.")
    result = result.minus(refund)
  }
  if (result.isNegative()) throw new DomainError("validation_error", "Refunderinger overstiger den oprindelige ordre.")
  return result.toString()
}
