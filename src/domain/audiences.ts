import { createHash } from "node:crypto"
import { Temporal } from "@js-temporal/polyfill"
import { z } from "zod"
import { Amount, amountSchema, BUSINESS_TIME_ZONE, businessDate, calendarDays, dateAdd, dateSchema, DomainError, netRevenue } from "./metrics"

const timestampSchema = z.iso.datetime({ offset: true })
const isoCurrency = z.string().regex(/^[A-Z]{3}$/)
const orderState = z.enum(["paid", "partial_refund", "refunded", "cancelled", "pending"])
const optionalText = z.string().nullable().optional()

const lineSchema = z.object({
  product: optionalText,
  quantity: z.number().int().nonnegative(),
  refundedQuantity: z.number().int().nonnegative().nullable().optional(),
  visitDate: dateSchema.nullable().optional(),
}).refine((line) => line.refundedQuantity == null || line.refundedQuantity <= line.quantity, {
  path: ["refundedQuantity"],
  message: "Refunderet mængde må højst være lig det oprindelige antal.",
})

const orderSchema = z.object({
  id: z.string().min(1),
  at: timestampSchema,
  status: orderState.nullable().optional(),
  amount: amountSchema,
  contribution: amountSchema.nullable().optional(),
  currency: isoCurrency,
  market: optionalText,
  lines: z.array(lineSchema).nullable().optional(),
  refunds: z.array(z.object({
    id: optionalText,
    amount: amountSchema,
    at: timestampSchema.nullable().optional(),
  })).nullable().optional(),
})

export const profileSchema = z.object({
  id: z.string().min(1),
  market: optionalText,
  geography: optionalText,
  orders: z.array(orderSchema).nullable().optional(),
  completeOrderHistory: z.boolean().optional(),
  visits: z.array(z.object({ at: timestampSchema, verified: z.boolean().optional() })).nullable().optional(),
  memberships: z.array(z.object({
    product: optionalText,
    validFrom: dateSchema.nullable().optional(),
    validTo: dateSchema.nullable().optional(),
    status: z.enum(["active", "expired", "cancelled", "pending"]).nullable().optional(),
  })).nullable().optional(),
  consents: z.array(z.object({
    channel: z.string().min(1),
    purpose: z.string().min(1),
    status: z.enum(["granted", "withdrawn", "denied", "unknown"]),
    at: timestampSchema,
  })).nullable().optional(),
  segments: z.array(z.string()).nullable().optional(),
})
export type Profile = z.infer<typeof profileSchema>
type Order = z.infer<typeof orderSchema>

export const audienceFields = {
  product: { label: "Ordrelinjens produkt", kind: "text" },
  orderStatus: { label: "Ordrestatus", kind: "text" },
  orderDate: { label: "Købsdato", kind: "date" },
  refundState: { label: "Refunderingsstatus", kind: "text" },
  hasPlannedVisit: { label: "Kendt planlagt besøgsdato", kind: "boolean" },
  plannedVisitDate: { label: "Planlagt besøgsdato", kind: "date" },
  hasVerifiedVisit: { label: "Verificeret besøg", kind: "boolean" },
  lastVisitDate: { label: "Seneste verificerede besøg", kind: "date" },
  validMembership: { label: "Gyldigt Årskort", kind: "boolean" },
  membershipProduct: { label: "Gyldigt kortprodukt", kind: "text" },
  market: { label: "Marked", kind: "text" },
  geography: { label: "Geografi", kind: "text" },
  completedOrders: { label: "Observerede gyldige ordrer", kind: "number" },
  verifiedVisits: { label: "Observerede verificerede besøgsdage", kind: "number" },
  marketingConsent: { label: "Tilladelse til marketing", kind: "boolean" },
  serviceConsent: { label: "Tilladelse til service", kind: "boolean" },
  segment: { label: "Klaviyo-segment", kind: "text" },
  recentDayTicket: { label: "Relevant dagsbilletkøb inden for kalenderdage", kind: "calendar_window" },
} as const
type AudienceField = keyof typeof audienceFields
const fieldSchema = z.enum(Object.keys(audienceFields) as [AudienceField, ...AudienceField[]])
const primitive = z.union([z.string().min(1).max(200), z.number().finite(), z.boolean()])
const operations = z.enum(["eq", "neq", "in", "gte", "lte", "before", "after", "is_true", "is_false", "within_days"])
type Operator = z.infer<typeof operations>
type Primitive = z.infer<typeof primitive>

const conditions = z.object({
  op: z.literal("condition"),
  field: fieldSchema,
  operator: operations,
  value: z.union([primitive, z.array(primitive).min(1).max(100)]).optional(),
}).superRefine(({ field, operator, value }, ctx) => {
  const kind = audienceFields[field].kind
  const values = operator === "in" ? value : [value]
  let valid = false
  if (kind === "calendar_window") {
    valid = operator === "within_days" && Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 3660
  } else if (operator === "is_true" || operator === "is_false") {
    valid = kind === "boolean" && value === undefined
  } else if (["eq", "neq", "in"].includes(operator)) {
    valid = Array.isArray(values) && values.every((item) => kind === "date"
      ? dateSchema.safeParse(item).success : typeof item === (kind === "text" ? "string" : kind))
  } else if (kind === "date" && ["before", "after", "gte", "lte"].includes(operator)) {
    valid = dateSchema.safeParse(value).success
  } else if (kind === "number" && ["gte", "lte"].includes(operator)) {
    valid = typeof value === "number"
  }
  if (!valid) ctx.addIssue({ code: "custom", path: ["value"], message: "Operator og værdi passer ikke til det valgte felt." })
})
type Condition = z.infer<typeof conditions>
export type AudienceRule =
  | Condition
  | { op: "and" | "or"; rules: AudienceRule[] }
  | { op: "not"; rule: AudienceRule }

export const audienceRuleSchema: z.ZodType<AudienceRule> = z.lazy(() => z.union([
  conditions,
  z.object({ op: z.enum(["and", "or"]), rules: z.array(audienceRuleSchema).min(1).max(25) }),
  z.object({ op: z.literal("not"), rule: audienceRuleSchema }),
]))

export const recentDayTicketRule: AudienceRule = {
  op: "condition",
  field: "recentDayTicket",
  operator: "within_days",
  value: 60,
}

export function audienceDateWindow(asOf: string, days: number) {
  if (!Number.isInteger(days) || days < 1 || days > 3660) {
    throw new DomainError("validation_error", "Vinduet skal omfatte 1–3.660 kalenderdage.")
  }
  const instant = Temporal.Instant.from(timestampSchema.parse(asOf))
  const localAsOf = instant.toZonedDateTimeISO(BUSINESS_TIME_ZONE)
  const start = localAsOf.toPlainDate().subtract({ days: days - 1 }).toZonedDateTime(BUSINESS_TIME_ZONE).toInstant()
  return { start: start.toString(), end: instant.toString(), timezone: BUSINESS_TIME_ZONE, days }
}

function compareAt(left: string, right: string) {
  return Temporal.Instant.compare(left, right)
}

type Truth = true | false | null
const and = (values: Truth[]): Truth => values.includes(false) ? false : values.includes(null) ? null : true
const or = (values: Truth[]): Truth => values.includes(true) ? true : values.includes(null) ? null : false
const not = (truth: Truth): Truth => truth === null ? null : !truth

function observedOrders(profile: Profile, asOf: string) {
  return profile.orders?.filter((order) => compareAt(order.at, asOf) < 0)
}
function refundsAt(order: Order, asOf: string) {
  return (order.refunds ?? []).filter((refund) => !refund.at || compareAt(refund.at, asOf) < 0)
}
function qualifyingOrder(order: Order, asOf: string): Truth {
  if (!order.status) return null
  if (["refunded", "cancelled", "pending"].includes(order.status)) return false
  return new Amount(netRevenue(order.amount, refundsAt(order, asOf))).gt(0)
}
function qualifiedLine(
  line: z.infer<typeof lineSchema>,
  order: Order,
  asOf: string,
): Truth {
  if (line.quantity === 0) return false
  if (line.refundedQuantity != null) return line.refundedQuantity < line.quantity
  if (order.status === "partial_refund" || refundsAt(order, asOf).length) return null
  return true
}

function recentTicket(profile: Profile, asOf: string, days: number): Truth {
  const window = audienceDateWindow(asOf, days)
  const orders = observedOrders(profile, asOf)
  if (!orders) return null
  return or(orders.filter((order) => compareAt(order.at, window.start) >= 0).map((order) => {
    const qualifying = qualifyingOrder(order, asOf)
    if (qualifying === false) return false
    if (!order.lines) return null
    const lines = order.lines.map((line) => {
      if (!line.product || line.product === "unknown") return null
      if (line.product !== "day_ticket") return false
      return qualifiedLine(line, order, asOf)
    })
    return and([qualifying, or(lines)])
  }))
}

function consentAt(profile: Profile, asOf: string, channel: string, purpose: string): Truth {
  const matching = (profile.consents ?? []).filter((entry) => entry.channel === channel && entry.purpose === purpose
    && compareAt(entry.at, asOf) <= 0)
  const latest = matching.sort((a, b) => compareAt(b.at, a.at))[0]
  if (!latest) return null
  const effective = matching.filter((entry) => compareAt(entry.at, latest.at) === 0)
  if (effective.some((entry) => entry.status === "denied" || entry.status === "withdrawn")) return false
  if (effective.some((entry) => entry.status === "unknown")) return null
  return true
}

function membershipState(item: NonNullable<Profile["memberships"]>[number], today: string): Truth {
  if (item.status === "cancelled" || item.status === "expired" || item.status === "pending") return false
  if (item.validFrom && item.validFrom > today || item.validTo && item.validTo < today) return false
  return item.status === "active" && item.validFrom && item.validTo ? true : null
}

function orderLines(orders: Order[] | undefined, get: (line: z.infer<typeof lineSchema>) => Primitive | null | undefined) {
  return orders?.flatMap((order) => order.lines?.map((line) => get(line) ?? null) ?? [null]) ?? null
}

function fieldValues(profile: Profile, field: AudienceField, asOf: string, channel: string, operand?: Primitive | Primitive[]) {
  const orders = observedOrders(profile, asOf)
  const today = businessDate(asOf)
  const visits = profile.visits?.filter((visit) => compareAt(visit.at, asOf) < 0)
  const verified = visits?.filter((visit) => visit.verified === true)
  switch (field) {
    case "product": return orderLines(orders, (line) => line.product === "unknown" ? null : line.product)
    case "orderStatus": return orders?.map((order) => order.status ?? null) ?? null
    case "orderDate": return orders?.map((order) => businessDate(order.at)) ?? null
    case "refundState": return orders?.map((order) => {
      const refunded = refundsAt(order, asOf)
      if (order.status === "refunded" || refunded.length && netRevenue(order.amount, refunded) === "0") return "full"
      if (order.status === "partial_refund" || refunded.some((refund) => new Amount(refund.amount).gt(0))) return "partial"
      return order.status === "paid" ? "none" : null
    }) ?? null
    case "hasPlannedVisit": {
      const dates = orderLines(orders, (line) => line.visitDate === null ? false : line.visitDate)
      return dates?.map((date) => date === null ? null : date !== false) ?? null
    }
    case "plannedVisitDate": return orderLines(orders, (line) => line.visitDate === null ? false : line.visitDate)
    case "hasVerifiedVisit": return visits?.map((visit) => visit.verified ?? null) ?? null
    case "lastVisitDate": {
      if (!visits) return null
      const date = verified?.map((visit) => businessDate(visit.at)).sort().at(-1)
      return visits.some((visit) => visit.verified == null) && date === undefined ? null : date ? [date] : []
    }
    case "validMembership": return profile.memberships?.map((item) => {
      const state = membershipState(item, today)
      if (state === false) return false
      if (!item.product || item.product === "unknown") return null
      return ["membership", "aarskort"].includes(item.product.toLowerCase()) ? state : false
    }) ?? null
    case "membershipProduct": return profile.memberships?.flatMap((item) => {
      const state = membershipState(item, today)
      return state === false ? [] : [state === null ? null : item.product ?? null]
    }) ?? null
    case "market": return profile.market === undefined || profile.market === null || profile.market === "unknown" ? null : [profile.market]
    case "geography": return profile.geography === undefined || profile.geography === null || profile.geography === "unknown" ? null : [profile.geography]
    case "completedOrders": {
      const results = orders?.map((order) => qualifyingOrder(order, asOf))
      return !results || results.includes(null) ? null : [results.filter(Boolean).length]
    }
    case "verifiedVisits": return !visits || visits.some((visit) => visit.verified == null)
      ? null : [new Set(verified?.map((visit) => businessDate(visit.at))).size]
    case "marketingConsent": return [consentAt(profile, asOf, channel, "marketing")]
    case "serviceConsent": return [consentAt(profile, asOf, channel, "service")]
    case "segment": return profile.segments ?? null
    case "recentDayTicket": return [recentTicket(profile, asOf, Number(operand))]
  }
}

const operatorLabels: Record<Operator, string> = {
  eq: "er", neq: "er forskellig fra", in: "er en af", gte: "er mindst", lte: "er højst",
  before: "er før", after: "er efter", is_true: "ja", is_false: "nej", within_days: "i de seneste",
}
export function describeAudience(rule: AudienceRule): string {
  switch (rule.op) {
    case "and":
    case "or": return `(${rule.rules.map(describeAudience).join(rule.op === "and" ? " OG " : " ELLER ")})`
    case "not": return `IKKE (${describeAudience(rule.rule)})`
    case "condition":
      return [audienceFields[rule.field].label, operatorLabels[rule.operator], Array.isArray(rule.value)
        ? rule.value.join(", ") : rule.value, rule.operator === "within_days" ? "kalenderdage" : ""]
        .filter((item) => item !== undefined && item !== "").join(" ")
  }
}

function compareField(actual: Primitive | null, operator: Operator, expected: Condition["value"]): Truth {
  if (actual === null) return null
  switch (operator) {
    case "eq": return actual === expected
    case "neq": return actual === expected
    case "in": return Array.isArray(expected) && expected.includes(actual)
    case "is_true":
    case "within_days": return actual === true
    case "is_false": return actual === true
    case "gte": return typeof actual === typeof expected && actual >= (expected as string | number)
    case "lte": return typeof actual === typeof expected && actual <= (expected as string | number)
    case "before": return typeof actual === "string" && typeof expected === "string" && actual < expected
    case "after": return typeof actual === "string" && typeof expected === "string" && actual > expected
  }
}

function evaluate(rule: AudienceRule, profile: Profile, asOf: string, channel: string): { truth: Truth; reasons: string[] } {
  if (rule.op === "condition") {
    const values = fieldValues(profile, rule.field, asOf, channel, rule.value)
    const result = values === null ? null : or(values.map((value) => compareField(value, rule.operator, rule.value)))
    const truth = ["is_false", "neq"].includes(rule.operator) ? not(result) : result
    return { truth, reasons: [`${rule.field}:${truth === null ? "unknown" : truth ? "match" : "no_match"}`] }
  }
  if (rule.op === "not") {
    const result = evaluate(rule.rule, profile, asOf, channel)
    return { truth: not(result.truth), reasons: result.reasons }
  }
  const children = rule.rules.map((child) => evaluate(child, profile, asOf, channel))
  return {
    truth: rule.op === "and" ? and(children.map((child) => child.truth)) : or(children.map((child) => child.truth)),
    reasons: children.flatMap((child) => child.reasons),
  }
}

function assertRuleComplexity(input: AudienceRule) {
  const pending: [AudienceRule, number][] = [[input, 1]]
  let total = 0
  while (pending.length) {
    const [rule, depth] = pending.pop()!
    if (rule == null || typeof rule !== "object") throw new DomainError("validation_error", "Ugyldig segmentregel.")
    if (depth > 12 || ++total > 150) throw new DomainError("validation_error", "Segmentreglen er for omfattende.")
    if (rule.op === "not") pending.push([rule.rule, depth + 1])
    if ((rule.op === "and" || rule.op === "or") && Array.isArray(rule.rules)) {
      for (const child of rule.rules) pending.push([child, depth + 1])
    }
  }
}

export function evaluateAudience(
  definition: AudienceRule,
  profiles: Profile[],
  asOf: string,
  options: { purpose?: string; channel?: string; requireConsent?: boolean } = {},
) {
  assertRuleComplexity(definition)
  const rule = audienceRuleSchema.parse(definition)
  timestampSchema.parse(asOf)
  const channel = options.channel ?? "email"
  const purpose = options.purpose ?? "marketing"
  const reasons: Record<string, number> = {}
  const members: { id: string; reasons: string[]; activatable: boolean }[] = []
  const seen = new Set<string>()
  let unknown = 0
  let excluded = 0
  let consentUnknown = 0
  for (const input of profiles) {
    const profile = profileSchema.parse(input)
    if (seen.has(profile.id)) throw new DomainError("validation_error", "Profil-id'er i et snapshot skal være entydige.")
    seen.add(profile.id)
    const match = evaluate(rule, profile, asOf, channel)
    const reasonCodes = [...new Set(match.reasons)]
    for (const reason of reasonCodes) reasons[reason] = (reasons[reason] ?? 0) + 1
    if (match.truth === true) {
      const consent = options.requireConsent === false ? true : consentAt(profile, asOf, channel, purpose)
      if (consent === null) consentUnknown++
      if (consent !== true) {
        const reason = consent === null ? "activation:unknown_consent" : "activation:withheld_consent"
        reasons[reason] = (reasons[reason] ?? 0) + 1
        reasonCodes.push(reason)
      }
      members.push({ id: profile.id, reasons: reasonCodes, activatable: consent === true })
    } else if (match.truth === null) unknown++
    else excluded++
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(members.map((member) => member.id).sort())).digest("hex")
  return {
    definition: describeAudience(rule),
    asOf,
    channel,
    purpose,
    count: members.length,
    eligible: members.filter((member) => member.activatable).length,
    activatable: members.filter((member) => member.activatable).length,
    totalProfiles: profiles.length,
    excluded,
    unknown,
    consentUnknown,
    reasons,
    members,
    fingerprint,
    coverage: profiles.length === 0 ? "missing" : unknown ? "partial" : "complete",
  }
}

export function audienceOverlap(a: number, b: number, overlap: number | null = null) {
  if (![a, b].every((value) => Number.isInteger(value) && value >= 0)
    || overlap !== null && (!Number.isInteger(overlap) || overlap < 0 || overlap > Math.min(a, b))) {
    throw new DomainError("validation_error", "Overlap skal ligge mellem nul og den mindste målgruppes størrelse.")
  }
  return { a, b, intersection: overlap, union: overlap === null ? null : a + b - overlap, reason: overlap === null ? "overlap_unknown" : null }
}

export function overlapById(a: readonly string[], b: readonly string[], identityLinkVerified: boolean) {
  const first = new Set(a)
  const second = new Set(b)
  const intersection = identityLinkVerified ? [...first].filter((id) => second.has(id)).length : null
  return audienceOverlap(first.size, second.size, intersection)
}

export function audienceExportPreview(input: {
  destination: "internal" | "google" | "meta" | "klaviyo"
  size: number
  activatable: number
  capabilityVerified?: boolean
  identifierPipelineVerified?: boolean
  approvedPurpose?: boolean
}) {
  if (![input.size, input.activatable].every((count) => Number.isInteger(count) && count >= 0)
    || input.activatable > input.size) {
    throw new DomainError("validation_error", "Størrelserne skal være hele, ikke-negative tal.")
  }
  const reasons: string[] = []
  if (input.destination !== "internal") {
    if (!input.capabilityVerified) reasons.push("Destinationens mulighed for den konkrete kampagnetype afventer verifikation.")
    if (!input.identifierPipelineVerified) reasons.push("Destinationens identifikatorformat afventer en godkendt pipeline.")
    if (!input.approvedPurpose) reasons.push("Det konkrete formål og behandlingsgrundlaget skal registreres.")
  }
  return {
    destination: input.destination,
    status: reasons.length ? "blocked" : "prepared",
    size: input.size,
    activatable: input.activatable,
    matchCount: null,
    reached: null,
    reasons,
  }
}

export function cohortValue(profiles: Profile[], asOf: string, horizons = [30, 90, 180, 365]) {
  const today = businessDate(asOf)
  if (!horizons.length || !horizons.every((days) => Number.isInteger(days) && days >= 1 && days <= 3660)) {
    throw new DomainError("validation_error", "En kohortehorisont skal omfatte 1–3.660 kalenderdage.")
  }
  const cohorts = new Map<string, { profile: Profile; orders: Order[]; acquisition: string }[]>()
  const seen = new Set<string>()
  for (const input of profiles) {
    const profile = profileSchema.parse(input)
    if (seen.has(profile.id)) throw new DomainError("validation_error", "Køber-id'er skal være entydige.")
    seen.add(profile.id)
    const orders = observedOrders(profile, asOf)?.filter((order) => qualifyingOrder(order, asOf) === true)
      .sort((a, b) => compareAt(a.at, b.at))
    if (!orders?.length) continue
    const acquisition = businessDate(orders[0].at)
    const cohort = acquisition.slice(0, 7)
    const group = cohorts.get(cohort) ?? []
    group.push({ profile, orders, acquisition })
    cohorts.set(cohort, group)
  }
  const results = [...cohorts.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([cohort, buyers]) => {
    return [...new Set(horizons)].sort((a, b) => a - b).map((days) => {
      const mature = buyers.filter((buyer) => calendarDays(buyer.acquisition, today) >= days)
      const orders = mature.flatMap((buyer) => {
        const end = dateAdd(buyer.acquisition, days)
        return buyer.orders.filter((entry) => businessDate(entry.at) < end)
      })
      const currencies = [...new Set(orders.map((order) => order.currency))]
      const currency = currencies.length === 1 ? currencies[0] : null
      const revenue = currency ? orders.reduce((sum, order) => sum.plus(netRevenue(order.amount, refundsAt(order, asOf))), new Amount(0)) : null
      const contribution = currency && orders.every((order) => order.contribution != null)
        ? orders.reduce((sum, order) => sum.plus(order.contribution!), new Amount(0)).toString() : null
      const combinations: Record<string, number> = {}
      for (const { acquisition, orders: personOrders } of mature) {
        const end = dateAdd(acquisition, days)
        const products = [...new Set(personOrders.filter((order) => businessDate(order.at) < end)
          .flatMap((order) => order.lines?.flatMap((line) => line.product != null && qualifiedLine(line, order, asOf) === true
            ? [line.product] : []) ?? []))].sort()
        if (products.length) {
          const label = products.join(" + ")
          combinations[label] = (combinations[label] ?? 0) + 1
        }
      }
      return {
        cohort, days, buyers: buyers.length, mature: mature.length, censored: buyers.length - mature.length,
        firstKnownOnly: buyers.filter((buyer) => buyer.profile.completeOrderHistory !== true).length,
        comparable: mature.length > 0 && currency !== null,
        orders: orders.length,
        repeatOrders: orders.length - mature.length,
        currency,
        netRevenue: revenue?.toString() ?? null,
        revenuePerBuyer: revenue && mature.length ? revenue.div(mature.length).toString() : null,
        orderFrequency: mature.length ? new Amount(orders.length).div(mature.length).toString() : null,
        contribution,
        productCombinations: combinations,
      }
    })
  })
  return { asOf, results }
}
