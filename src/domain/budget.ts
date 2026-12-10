import { z } from "zod"
import { Amount, amountSchema, calendarDays, coverageSchema, dateAdd, dateSchema, DomainError } from "./metrics"

export const budgetScopeSchema = z.object({
  accountId: z.string().optional(),
  product: z.string().optional(),
  market: z.string().optional(),
  channel: z.string().optional(),
  costType: z.string().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  funding: z.enum(["cash", "grant_credit"]).optional(),
})
export type BudgetScope = z.infer<typeof budgetScopeSchema>

function nonnegative(value: string | number) {
  return new Amount(value).gte(0)
}
const positiveOrZero = amountSchema.refine(nonnegative, "Beløbet skal være mindst nul.")

export const budgetForecastSchema = z.object({
  budget: positiveOrZero,
  spend: positiveOrZero.nullable(),
  from: dateSchema,
  to: dateSchema,
  completeThrough: dateSchema,
  weights: z.record(dateSchema, positiveOrZero).optional(),
  commitments: z.array(z.object({
    amount: positiveOrZero,
    includedInSpend: z.boolean(),
  })).max(1000).optional(),
  minCompleteDays: z.number().int().nonnegative().max(3660).optional(),
  coverage: coverageSchema.optional(),
  budgetScope: budgetScopeSchema.optional(),
  spendScope: budgetScopeSchema.optional(),
})
export type BudgetForecastInput = z.infer<typeof budgetForecastSchema>

const scopeKeys = ["accountId", "product", "market", "channel", "costType", "currency", "funding"] as const
function incompatibleScope(budget: BudgetScope, spend: BudgetScope) {
  return scopeKeys.find((key) => budget[key] !== spend[key] && (budget[key] !== undefined || spend[key] !== undefined))
}

export function budgetForecast(input: BudgetForecastInput) {
  const options = budgetForecastSchema.parse(input)
  const length = calendarDays(options.from, options.to) + 1
  if (length < 1 || length > 3660) {
    throw new DomainError("validation_error", "Budgetperioden skal omfatte 1–3.660 kalenderdage.")
  }
  for (const date of Object.keys(options.weights ?? {})) {
    if (date < options.from || date > options.to) {
      throw new DomainError("validation_error", `Vægten for ${date} ligger uden for budgetperioden.`)
    }
  }

  const budget = new Amount(options.budget)
  const commitment = (options.commitments ?? []).reduce(
    (total, item) => item.includedInSpend ? total : total.plus(item.amount),
    new Amount(0),
  )
  const days = Array.from({ length }, (_, index) => {
    const date = dateAdd(options.from, index)
    return {
      date,
      weight: new Amount(options.weights?.[date] ?? 1),
      elapsed: date <= options.completeThrough,
    }
  })
  const allWeight = days.reduce((sum, day) => sum.plus(day.weight), new Amount(0))
  const elapsedDays = days.filter((day) => day.elapsed && day.weight.gt(0))
  const elapsedWeight = elapsedDays.reduce((sum, day) => sum.plus(day.weight), new Amount(0))
  const remainingWeight = allWeight.minus(elapsedWeight)
  const planned = allWeight.isZero() ? null : budget.times(elapsedWeight).div(allWeight)
  const unsupported = options.budgetScope ? incompatibleScope(options.budgetScope, options.spendScope ?? {}) : undefined
  const complete = options.coverage === undefined || options.coverage === "complete"
  const observed = options.spend === null ? null : new Amount(options.spend)
  const spend = complete && !unsupported ? observed : null
  const remaining = spend === null ? null : budget.minus(spend)
  const disposable = remaining === null ? null : remaining.minus(commitment)
  const overrun = remaining === null ? null : Amount.max(remaining.neg(), 0)
  const rangeComplete = options.completeThrough >= options.to
  const hasForecastBasis = elapsedWeight.gt(0) && elapsedDays.length >= (options.minCompleteDays ?? 7)
  const projected = spend === null
    ? null
    : rangeComplete ? spend : hasForecastBasis ? spend.times(allWeight).div(elapsedWeight) : null
  const pace = spend !== null && planned?.gt(0)
    ? spend.times(allWeight).div(budget.times(elapsedWeight)).toString()
    : null
  const dailyRate = disposable !== null && remainingWeight.gt(0) ? Amount.max(0, disposable).div(remainingWeight) : null
  let reason: string | null = null
  let status = rangeComplete ? "completed" : "ok"
  if (unsupported) {
    status = "not_calculable"
    reason = "unsupported_dimension"
  } else if (spend === null) {
    status = "not_calculable"
    reason = "incomplete_source"
  } else if (remainingWeight.isZero()) {
    reason = "no_remaining_weight"
    if (!rangeComplete) status = "no_remaining_activity"
  } else if (projected === null) {
    status = "insufficient_history"
    reason = "insufficient_complete_active_days"
  }

  return {
    status,
    reason,
    unsupportedDimension: unsupported ?? null,
    budget: budget.toString(),
    observedSpend: unsupported ? null : observed?.toString() ?? null,
    spend: spend?.toString() ?? null,
    plannedToDate: planned?.toString() ?? null,
    paceRatio: pace,
    projectedTotal: projected?.toString() ?? null,
    remainingBudget: remaining?.toString() ?? null,
    disposableRemaining: disposable?.toString() ?? null,
    outstandingCommitments: commitment.toString(),
    overspend: overrun?.toString() ?? null,
    elapsedActiveDays: elapsedDays.length,
    elapsedWeight: elapsedWeight.toString(),
    totalWeight: allWeight.toString(),
    remainingWeight: remainingWeight.toString(),
    remainingDailyAllowance: dailyRate?.toString() ?? null,
    remainingAllowanceReason: remainingWeight.isZero() ? "no_remaining_weight" : spend === null ? reason : null,
    horizonComplete: rangeComplete,
    days: days.map((day) => ({
      date: day.date,
      elapsed: day.elapsed,
      weight: day.weight.toString(),
      planned: allWeight.isZero() ? null : budget.times(day.weight).div(allWeight).toString(),
      allowance: day.elapsed || dailyRate === null ? null : dailyRate.times(day.weight).toString(),
    })),
  }
}

export interface BudgetIdentity {
  id: string
  parentId?: string | null
  from: string
  to: string
  amount: string | number
  scope: BudgetScope
}

export function validateBudgetHierarchy(input: BudgetIdentity[]) {
  const plans = input.map((plan) => {
    if (plan.scope.costType !== "total") return plan
    const scope = { ...plan.scope }
    delete scope.costType
    return { ...plan, scope }
  })
  const byId = new Map(plans.map((plan) => [plan.id, plan]))
  if (byId.size !== plans.length) throw new DomainError("validation_error", "Budget-id'er skal være entydige.")
  const currency = new Set(plans.map((plan) => plan.scope.currency))
  const funding = new Set(plans.map((plan) => plan.scope.funding))
  const roots = plans.filter((plan) => !plan.parentId)
  for (const plan of plans) {
    if (calendarDays(plan.from, plan.to) < 0) throw new DomainError("validation_error", "Budgetperioden er ugyldig.")
    const visited = new Set([plan.id])
    let current = plan
    while (current.parentId) {
      const parent = byId.get(current.parentId)
      if (!parent || visited.has(parent.id)) {
        throw new DomainError("validation_error", "Budgettets parent-relation mangler eller danner en cirkel.")
      }
      if (current.from < parent.from || current.to > parent.to
        || scopeKeys.some((key) => parent.scope[key] !== undefined && parent.scope[key] !== current.scope[key])) {
        throw new DomainError("validation_error", "Underbudgettets periode og afgrænsning skal ligge inden for hovedbudgettet.")
      }
      visited.add(parent.id)
      current = parent
    }
  }
  for (const [index, first] of plans.entries()) {
    const overlap = plans.slice(index + 1).some((second) => {
      if ((first.parentId ?? null) !== (second.parentId ?? null)) return false
      const matchingScope = scopeKeys.every((key) => first.scope[key] === undefined || second.scope[key] === undefined
        || first.scope[key] === second.scope[key])
      return matchingScope && first.from <= second.to && second.from <= first.to
    })
    if (overlap) throw new DomainError("overlapping_budget", "Overlappende budgetter kræver en hoved- og underbudgetrelation.")
  }
  return {
    rootIds: roots.map((plan) => plan.id),
    total: currency.size > 1 || funding.size > 1 ? null : roots.reduce((sum, plan) => sum.plus(plan.amount), new Amount(0)).toString(),
  }
}

export function economicImpact(input: {
  identifiedSpend?: string | null
  addressableSpend?: string | null
  hypotheticalSaving?: string | null
  observedSpendChange?: string | null
  estimatedRevenueChange?: string | null
  estimatedMarginChange?: string | null
  assumptions?: string[]
}) {
  if (input.hypotheticalSaving != null && !input.assumptions?.length) {
    throw new DomainError("validation_error", "Et hypotetisk beløb kræver dokumenterede antagelser.")
  }
  const netContributionChange = input.estimatedMarginChange == null || input.observedSpendChange == null
    ? null
    : new Amount(input.estimatedMarginChange).minus(input.observedSpendChange).toString()
  return { ...input, netContributionChange, documentedSaving: input.observedSpendChange == null
    ? null : new Amount(input.observedSpendChange).neg().toString() }
}

export const spendAssessmentMetrics = [
  ["identifiedSpend", "Identificeret forbrug"],
  ["addressableSpend", "Muligt påvirkeligt forbrug"],
  ["hypotheticalSaving", "Hypotetisk besparelse"],
  ["observedSpendChange", "Observeret udgiftsændring"],
  ["estimatedRevenueChange", "Estimeret ændring i salg"],
  ["estimatedMarginChange", "Estimeret ændring i dækningsbidrag før marketing"],
] as const

export function budgetEconomicImpact(data: Record<string, unknown>) {
  function amount(key: string) {
    const result = amountSchema.safeParse(data[key])
    return result.success ? new Amount(result.data).toString() : null
  }
  const assumptions = typeof data.savingAssumptions === "string" ? data.savingAssumptions.trim() : ""
  const observedEvidence = typeof data.observedSpendEvidence === "string" ? data.observedSpendEvidence.trim() : ""
  return {
    ...economicImpact({
      identifiedSpend: amount("identifiedSpend"),
      addressableSpend: amount("addressableSpend"),
      hypotheticalSaving: assumptions ? amount("hypotheticalSaving") : null,
      observedSpendChange: observedEvidence ? amount("observedSpendChange") : null,
      estimatedRevenueChange: amount("estimatedRevenueChange"),
      estimatedMarginChange: amount("estimatedMarginChange"),
      assumptions: assumptions ? [assumptions] : [],
    }),
    observedEvidence,
  }
}
