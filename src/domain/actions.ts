import { createHash } from "node:crypto"
import { z } from "zod"
import { Amount, amountSchema, businessDate, calendarDays, dateAdd, dateSchema, DomainError } from "./metrics"

export const actionStates = [
  "new", "investigating", "decided", "planned", "done", "awaiting_followup", "closed", "rejected",
] as const

const band = z.number().min(0).max(5)
const priorityComponents = z.object({
  urgency: band,
  impact: band.nullable(),
  evidence: band,
  effort: band,
  manual: z.object({ score: z.number().finite(), reason: z.string().trim().min(1).max(1000) }).optional(),
})
const weight = z.number().min(0).max(10)
export const priorityWeightsSchema = z.object({ urgency: weight, impact: weight, evidence: weight, effort: weight })
const defaultWeights = { urgency: 3, impact: 2, evidence: 2, effort: 1 }

export function priorityScore(
  components: z.input<typeof priorityComponents>,
  weights: z.input<typeof priorityWeightsSchema> = defaultWeights,
) {
  const options = priorityComponents.parse(components)
  const policy = priorityWeightsSchema.parse(weights)
  const base = options.urgency * policy.urgency + options.evidence * policy.evidence - options.effort * policy.effort
  const automaticScore = options.impact === null ? base : base + options.impact * policy.impact
  return {
    score: options.manual?.score ?? automaticScore,
    automaticScore,
    components: options,
    weights: policy,
    unknownImpact: options.impact === null,
    manualReason: options.manual?.reason ?? null,
  }
}

const ruleNames = [
  "budget_overrun", "unclassified_spend", "seo_deadline", "source_quality", "audience_unknown",
  "experiment_ready", "journey_delivery", "model_stale",
] as const
export type ActionRule = typeof ruleNames[number]
const ruleSetting = z.object({
  active: z.boolean().optional(),
  version: z.number().int().positive().optional(),
  severity: z.enum(["attention", "critical", "info"]).optional(),
})
export const actionSettingsSchema = z.object({
  absoluteBudgetOverrun: amountSchema.refine((value) => new Amount(value).gte(0)).optional(),
  relativeBudgetOverrun: z.number().finite().nonnegative().optional(),
  unknownAudienceFraction: z.number().min(0).max(1).optional(),
  weights: priorityWeightsSchema.optional(),
  rules: z.partialRecord(z.enum(ruleNames), ruleSetting).optional(),
})
export type ActionSettings = z.infer<typeof actionSettingsSchema>
interface ContextRef {
  id: string
  title: string
  scope?: Record<string, string>
  snapshotId?: string
  from?: string
  to?: string
}

export interface SignalsInput {
  asOf: string
  budgets?: (ContextRef & { budget: string; projectedTotal: string | null; currency?: string; description?: string; recommendation?: string })[]
  campaigns?: (ContextRef & { amount: string | null; currency?: string; product?: string | null; funnel?: string | null })[]
  publications?: (ContextRef & { status: string; target?: string | null; minimum?: string | null })[]
  sources?: (ContextRef & { status: string; definitionChanged?: boolean; latestDate?: string | null })[]
  audiences?: (ContextRef & { unknown: number; total: number; missing?: string[] })[]
  experiments?: (ContextRef & { status: string; maturedOn: string | null })[]
  journeys?: (ContextRef & { error?: string | null; validatesConsent?: boolean; externalStatusExpected?: boolean })[]
  models?: (ContextRef & { status: string; changedFields?: string[] })[]
}

interface SignalDetails {
  title: string
  issue: string
  recommendation: string
  evidence: Record<string, string | number | boolean | string[] | null>
  priority: z.input<typeof priorityComponents>
  dueDate?: string | null
  severity?: "attention" | "critical" | "info"
}

export function signalKey(
  rule: ActionRule, version: number, id: string, scope: Record<string, string>, from: string | null, to: string | null,
) {
  const dimensions = Object.entries(scope).sort(([left], [right]) => left.localeCompare(right))
  return createHash("sha256").update(JSON.stringify([rule, version, id, dimensions, from, to])).digest("hex")
}

export function generateSignals(context: SignalsInput, policy: ActionSettings = {}) {
  const settings = actionSettingsSchema.parse(policy)
  const today = context.asOf.length === 10 ? dateSchema.parse(context.asOf) : businessDate(context.asOf)
  const signals: ReturnType<typeof build>[] = []
  function build(rule: ActionRule, object: ContextRef, detail: SignalDetails) {
    const override = settings.rules?.[rule]
    const version = override?.version ?? 1
    const scope = object.scope ?? {}
    const from = object.from ?? null
    const to = object.to ?? null
    return {
      key: signalKey(rule, version, object.id, scope, from, to),
      rule,
      ruleVersion: version,
      objectId: object.id,
      objectTitle: object.title,
      title: detail.title,
      issue: detail.issue,
      recommendation: detail.recommendation,
      state: "new",
      origin: "rule",
      dueDate: detail.dueDate ?? null,
      severity: override?.severity ?? detail.severity ?? "attention",
      ...priorityScore(detail.priority, settings.weights),
      evidence: { ...detail.evidence, from, to, snapshotId: object.snapshotId ?? null, observedOn: today, scope },
    }
  }
  function add(rule: ActionRule, object: ContextRef, detail: SignalDetails) {
    if (settings.rules?.[rule]?.active !== false) signals.push(build(rule, object, detail))
  }
  for (const object of context.budgets ?? []) {
    if (object.projectedTotal === null) continue
    const budget = new Amount(object.budget)
    const increase = new Amount(object.projectedTotal).minus(budget)
    const relative = budget.gt(0) ? increase.div(budget) : null
    const absLimit = new Amount(settings.absoluteBudgetOverrun ?? "5000")
    const relLimit = settings.relativeBudgetOverrun ?? 0.1
    if (increase.lte(absLimit) || relative === null || relative.lte(relLimit)) continue
    add("budget_overrun", object, {
      title: "Budgettet ligger til at blive overskredet",
      issue: object.description ?? `Skønnet for ${object.title} ligger over den planlagte ramme. Åbn budgetplanen for at se de registrerede udgifter og de datoer, skønnet bygger på.`,
      recommendation: object.recommendation ?? "Tjek det aktuelle dagsbudget i annoncekontoen og overvej, om den planlagte ramme skal justeres.",
      evidence: { budget: object.budget, projectedTotal: object.projectedTotal, absoluteDeviation: increase.toString(),
        relativeDeviation: relative.toString(), currency: object.currency ?? null,
        absoluteThreshold: absLimit.toString(), relativeThreshold: relLimit },
      priority: { urgency: 4, impact: increase.gt(absLimit.times(3)) ? 5 : 4, evidence: 4, effort: 2 },
    })
  }
  for (const object of context.campaigns ?? []) {
    const missing = [
      !object.product || object.product === "unknown" ? "produkt" : null,
      !object.funnel || object.funnel === "unknown" ? "funneltrin" : null,
    ].filter((item): item is string => item !== null)
    if (!missing.length || object.amount === null || new Amount(object.amount).lte(0)) continue
    add("unclassified_spend", object, {
      title: "Forbrug mangler en klassifikation",
      issue: `${object.title} mangler ${missing.join(" og ")}.`,
      recommendation: "Kontrollér kampagnens formål og bekræft eller ret klassifikationen.",
      evidence: { observedSpend: object.amount, currency: object.currency ?? null, missing },
      priority: { urgency: 2, impact: null, evidence: 4, effort: 1 },
    })
  }
  for (const object of context.publications ?? []) {
    if (!["critical", "too_late", "minimum_only"].includes(object.status)) continue
    const urgent = object.status === "critical" || object.status === "too_late"
    add("seo_deadline", object, {
      title: urgent ? "Landingssiden kræver opfølgning" : "Landingssiden ligger efter den anbefalede dato",
      issue: `${object.title} ligger uden for den anbefalede planlægningsbuffer.`,
      recommendation: "Kontrollér publiceringsdato, afhængigheder og faktisk sidestatus.",
      evidence: { status: object.status, recommendedTarget: object.target ?? null, minimum: object.minimum ?? null },
      priority: { urgency: urgent ? 5 : 3, impact: null, evidence: 4, effort: 2 },
      severity: urgent ? "critical" : "attention",
      dueDate: object.minimum ?? object.target,
    })
  }
  for (const object of context.sources ?? []) {
    if (!object.definitionChanged && !["stale", "delayed", "forsinket", "incomplete", "partial"].includes(object.status)) continue
    add("source_quality", object, {
      title: object.definitionChanged ? "Datadefinitionen er ændret" : "Datadækningen kræver opfølgning",
      issue: `${object.title} har ændringer i definition eller dækning.`,
      recommendation: "Åbn kildens seneste forsøg og gennemgå datodækning og feltafstemning.",
      evidence: { status: object.status, definitionChanged: object.definitionChanged === true, latestDate: object.latestDate ?? null },
      priority: { urgency: 4, impact: null, evidence: 4, effort: 3 },
    })
  }
  for (const object of context.audiences ?? []) {
    const limit = settings.unknownAudienceFraction ?? 0
    if (!object.total || object.unknown / object.total <= limit) continue
    add("audience_unknown", object, {
      title: "Målgruppe mangler kvalifikationsdata",
      issue: `${object.title} omfatter profiler med uafklarede betingelser.`,
      recommendation: "Gennemgå ukendte produkter, besøg og tilladelser før en aktivering.",
      evidence: { unknown: object.unknown, population: object.total, missing: object.missing ?? [], fractionThreshold: limit },
      priority: { urgency: 3, impact: null, evidence: 4, effort: 2 },
    })
  }
  for (const object of context.experiments ?? []) {
    if (!object.maturedOn || object.maturedOn > today || !["collecting", "awaiting_maturation"].includes(object.status)) continue
    add("experiment_ready", object, {
      title: "Forsøgets observationsvindue er modnet",
      issue: `${object.title} kan analyseres efter det planlagte observationsvindue.`,
      recommendation: "Validér randomisering, datakomplethed og den præregistrerede analyse.",
      evidence: { maturedOn: object.maturedOn, status: object.status },
      priority: { urgency: 3, impact: null, evidence: 4, effort: 2 },
    })
  }
  for (const object of context.journeys ?? []) {
    if (!object.error && object.validatesConsent !== false && object.externalStatusExpected !== false) continue
    add("journey_delivery", object, {
      title: "Gæsterejsen kræver en driftskontrol",
      issue: `${object.title} har en afvigelse i validering eller flowstatus.`,
      recommendation: "Se den berørte version, kontrollér samtykke og afstem status med leverandøren.",
      evidence: { error: object.error ?? null, validatesConsent: object.validatesConsent ?? null,
        expectedExternalStatus: object.externalStatusExpected ?? null },
      priority: { urgency: 5, impact: null, evidence: 4, effort: 2 },
      severity: "critical",
    })
  }
  for (const object of context.models ?? []) {
    if (object.status !== "stale") continue
    add("model_stale", object, {
      title: "Mediemixmodellen kræver ny vurdering",
      issue: `${object.title} bruger et datasnapshot med ændret grundlag.`,
      recommendation: "Sammenlign datasnapshots og genkør de valgte diagnostiske kontroller.",
      evidence: { status: object.status, changedFields: object.changedFields ?? [] },
      priority: { urgency: 3, impact: null, evidence: 4, effort: 4 },
    })
  }
  return [...new Map(signals.map((signal) => [signal.key, signal])).values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
}

export function followUpDates(decisionAt: string, intervals = [14, 30]) {
  const date = decisionAt.length === 10 ? dateSchema.parse(decisionAt) : businessDate(decisionAt)
  if (!intervals.length || intervals.some((days) => !Number.isInteger(days) || days < 1 || days > 3660)) {
    throw new DomainError("validation_error", "Opfølgning skal ligge 1–3.660 kalenderdage efter beslutningen.")
  }
  return [...new Set(intervals)].sort((a, b) => a - b).map((days) => ({
    date: dateAdd(date, days),
    daysAfterDecision: days,
  }))
}

export function visibleActions<T extends { snoozedUntil?: string | null; state?: string; dueDate?: string | null; score?: number }>(
  actions: T[], asOf: string, limit = 5,
): T[] {
  const date = businessDate(asOf)
  const instant = new Date(asOf)
  return actions.filter((action) => !["closed", "rejected"].includes(action.state ?? "")
    && (!action.snoozedUntil || new Date(action.snoozedUntil) <= instant))
    .sort((first, second) => {
      const score = (second.score ?? 0) - (first.score ?? 0)
      return score || (first.dueDate ? calendarDays(date, first.dueDate) : Infinity) - (second.dueDate ? calendarDays(date, second.dueDate) : Infinity)
    }).slice(0, limit)
}
