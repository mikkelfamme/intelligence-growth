import { z } from "zod"
import { Amount, amountSchema, dateSchema, DomainError, fundingGroup, selectCampaignDetailRows, type MediaRow } from "./metrics"

export const funnelRoleSchema = z.enum(["awareness", "consideration", "conversion", "retention"])
export type FunnelRole = z.infer<typeof funnelRoleSchema>
export const funnelRoles: Record<FunnelRole, { name: string; description: string; measures: string[] }> = {
  awareness: {
    name: "Kendskab", description: "Skab interesse hos mennesker, der endnu ikke overvejer et besøg.",
    measures: ["Eksponering", "Defineret reach", "Frekvens", "Video", "Geografi"],
  },
  consideration: {
    name: "Overvejelse", description: "Gør akvariet til en relevant mulighed for dem, der leder efter en oplevelse.",
    measures: ["Relevante besøg", "Engagement", "Produktvisninger", "Tilmeldinger"],
  },
  conversion: {
    name: "Konvertering", description: "Gør det enkelt for den interesserede gæst at købe billet eller Årskort.",
    measures: ["Kvalificerede køb", "Checkout", "Værdi", "Købsomkostninger"],
  },
  retention: {
    name: "Fastholdelse", description: "Skab en grund til at komme igen eller forny sit Årskort.",
    measures: ["Genkøb", "Verificerede genbesøg", "Fornyelse", "Mersalg"],
  },
}
const weightSchema = z.object({ role: funnelRoleSchema, percent: amountSchema })
type Weight = z.infer<typeof weightSchema>
type Weights = Weight[] | Partial<Record<FunnelRole, Weight["percent"]>>

export const classificationSchema = z.object({
  campaignId: z.string().min(1),
  source: z.string().nullish().transform(value => value ?? undefined),
  accountId: z.string().nullish().transform(value => value ?? undefined),
  primary: funnelRoleSchema.nullable().optional(),
  secondary: z.array(funnelRoleSchema).default([]),
  weights: z.array(weightSchema).max(4).nullable().optional(),
  product: z.string().nullable().optional(),
  market: z.string().nullable().optional(),
  origin: z.enum(["manual", "rule", "unclassified"]).default("manual"),
  validFrom: dateSchema.nullable().optional(),
  validTo: dateSchema.nullable().optional(),
  confirmed: z.boolean().default(false),
  ruleVersion: z.number().int().min(1).nullable().optional(),
}).refine((classification) => !classification.validFrom || !classification.validTo
  || classification.validFrom <= classification.validTo, { message: "Gyldighedsperioden er ugyldig." })
export type CampaignClassification = z.input<typeof classificationSchema>

export function readClassification(input: Record<string, unknown>, campaignId: string) {
  const weights = input.weights && typeof input.weights === "object" && !Array.isArray(input.weights)
    ? Object.entries(input.weights).map(([role, percent]) => ({ role, percent }))
    : input.weights
  const primary = input.primary === "unknown" || input.primary === "" ? null : input.primary
  const classification = classificationSchema.parse({
    ...input, campaignId, weights, primary,
    validFrom: input.validFrom ?? input.from,
    validTo: input.validTo ?? input.to,
    confirmed: input.confirmed ?? Boolean(primary && input.origin !== "rule"),
  })
  if (classification.weights?.length) allocateFunnel("1", classification.weights, classification.primary)
  return classification
}

export function allocateFunnel(
  spend: Weight["percent"],
  weights?: Weights | null,
  primary?: FunnelRole | null,
) {
  const value = new Amount(amountSchema.parse(spend))
  if (value.isNegative()) throw new DomainError("invalid_allocation", "Forbrug skal være mindst nul.")
  const entries = Array.isArray(weights)
    ? weights
    : Object.entries(weights ?? {}).map(([role, percent]) => ({ role, percent }))
  if (entries.length === 0) {
    return { allocated: [{ role: primary || "unknown", spend: value.toString(), percent: "100" }], total: value.toString() }
  }
  const valid = z.array(weightSchema).max(4).safeParse(entries)
  if (!valid.success) throw new DomainError("invalid_allocation", "Funnelroller eller fordelingsvægte er ugyldige.")
  const deduplicated = new Set(valid.data.map((entry) => entry.role))
  const values = valid.data.map((entry) => ({ ...entry, weight: new Amount(entry.percent) }))
  const total = values.reduce((sum, entry) => sum.plus(entry.weight), new Amount(0))
  if (deduplicated.size !== values.length || values.some((entry) => entry.weight.isNegative()) || !total.eq(100)) {
    throw new DomainError("invalid_allocation", "Fordelingsvægte skal være ikke-negative, entydige pr. trin og summere til 100 %.")
  }
  return {
    allocated: values.map((entry) => ({ role: entry.role, spend: value.times(entry.weight).div(100).toString(), percent: entry.weight.toString() })),
    total: value.toString(),
  }
}

export interface ClassificationRule {
  id: string
  match: "contains" | "starts_with" | "exact"
  pattern: string
  priority: number
  version: number
  evidence: string
  primary: FunnelRole
  product?: string
  market?: string
  active?: boolean
  validFrom?: string
  validTo?: string
}

export function proposeClassification(name: string, rules: ClassificationRule[], date: string) {
  const candidate = name.normalize("NFKC").toLocaleLowerCase("da-DK")
  const matches = rules.filter((rule) => {
    if (rule.active === false || !rule.pattern.trim() || rule.validFrom && date < rule.validFrom
      || rule.validTo && date > rule.validTo) return false
    const pattern = rule.pattern.trim().normalize("NFKC").toLocaleLowerCase("da-DK")
    if (rule.match === "exact") return candidate === pattern
    if (rule.match === "starts_with") return candidate.startsWith(pattern)
    return candidate.includes(pattern)
  }).sort((a, b) => b.priority - a.priority || b.version - a.version || a.id.localeCompare(b.id))
  const selected = matches[0]
  if (!selected) return null
  return {
    primary: selected.primary, product: selected.product, market: selected.market,
    origin: "rule" as const, confirmed: false, ruleId: selected.id, ruleVersion: selected.version,
    evidence: selected.evidence,
  }
}

function groupKey(row: MediaRow) {
  return JSON.stringify([row.source, row.accountId, row.date, row.currency ?? "unknown", fundingGroup(row)])
}

function spendingByGrain(rows: MediaRow[]) {
  const groups = new Map<string, MediaRow[]>()
  for (const row of rows) {
    const key = groupKey(row)
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function summarizeFunnel(
  rows: MediaRow[],
  inputClassifications: CampaignClassification[],
  targets: Partial<Record<FunnelRole, { minimum: number; maximum: number }>> = {},
) {
  const classifications = inputClassifications.map((item) => classificationSchema.parse(item))
  const groups = new Map<string, { currency: string; funding: string; byRole: Map<string, InstanceType<typeof Amount>>; partial: boolean }>()
  const issues: { source: string; date: string; accountId: string; reason: string }[] = []
  for (const group of spendingByGrain(rows)) {
    const first = group[0]
    const currency = first.currency ?? "unknown"
    const funding = fundingGroup(first)
    const key = JSON.stringify([currency, funding])
    const totals = groups.get(key) ?? { currency, funding, byRole: new Map(), partial: false }
    const accounts = group.filter((row) => row.campaignId == null)
    const selected = selectCampaignDetailRows(group.filter((row) => row.campaignId != null))
    const details = selected.rows
    totals.partial ||= selected.partial || currency === "unknown"
    const knownTotal = accounts.some((row) => row.spend !== null)
      ? accounts.reduce((sum, row) => row.spend === null ? sum : sum.plus(row.spend), new Amount(0)) : null
    const allocatedDetails = details.reduce((sum, row) => row.spend === null ? sum : sum.plus(row.spend), new Amount(0))
    const addSpend = (role: string, spend: string) => {
      totals.byRole.set(role, (totals.byRole.get(role) ?? new Amount(0)).plus(spend))
    }
    if (knownTotal !== null && allocatedDetails.gt(knownTotal)) {
      issues.push({ source: first.source, accountId: first.accountId, date: first.date, reason: "campaign_detail_exceeds_account_total" })
      addSpend("unknown", knownTotal.toString())
      totals.partial = true
    } else {
      for (const row of details) {
        if (row.spend === null) continue
        const classification = classifications.filter((candidate) => candidate.confirmed
          && candidate.campaignId === row.campaignId
          && (!candidate.source || candidate.source === row.source)
          && (!candidate.accountId || candidate.accountId === row.accountId)
          && (!candidate.validFrom || candidate.validFrom <= row.date)
          && (!candidate.validTo || candidate.validTo >= row.date)).sort((a, b) => {
          return Number(b.origin === "manual") - Number(a.origin === "manual")
            || (b.validFrom ?? "").localeCompare(a.validFrom ?? "")
        })[0]
        const allocation = allocateFunnel(row.spend, classification?.weights, classification?.primary)
        for (const item of allocation.allocated) addSpend(item.role, item.spend)
      }
      if (knownTotal !== null) {
        const unknown = knownTotal.minus(allocatedDetails)
        if (unknown.gt(0) || details.length === 0) addSpend("unknown", unknown.toString())
      }
      if (group.some((row) => row.spend === null || ["missing", "partial", "stale"].includes(row.quality ?? ""))) {
        totals.partial = true
      }
    }
    groups.set(key, totals)
  }
  const results = [...groups.values()].map(({ currency, funding, byRole, partial }) => {
    const total = [...byRole.values()].reduce((sum, value) => sum.plus(value), new Amount(0))
    const roleNames = [...Object.keys(funnelRoles), "unknown"] as (FunnelRole | "unknown")[]
    const stages = roleNames.map((role) => {
      const value = byRole.get(role) ?? new Amount(0)
      const share = partial || total.isZero() ? null : value.div(total).times(100)
      const target = role === "unknown" ? null : targets[role] ?? null
      if (target && (!Number.isFinite(target.minimum) || !Number.isFinite(target.maximum)
        || target.minimum < 0 || target.maximum > 100 || target.maximum < target.minimum)) {
        throw new DomainError("validation_error", "Ønsket funnelspænd skal ligge mellem 0 og 100 procent.")
      }
      const variance = share && target ? share.lt(target.minimum) ? "below" : share.gt(target.maximum) ? "above" : "within" : null
      return { role, spend: value.toString(), sharePercent: share?.toString() ?? null, target, variance }
    })
    return {
      currency, funding, total: partial ? null : total.toString(), observedSubtotal: total.toString(),
      coverage: partial ? "partial" : "complete", stages,
    }
  })
  return { groups: results, issues }
}
