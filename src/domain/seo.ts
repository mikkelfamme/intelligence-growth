import { z } from "zod"
import { businessDate, dateAdd, dateSchema, DomainError } from "./metrics"

export const publicationChannelSchema = z.enum(["ads", "organic", "landing", "combined", "llm"])
type Channel = z.infer<typeof publicationChannelSchema>
const leadDays = z.number().int().min(0).max(3660)
const leadRange = z.tuple([leadDays, leadDays]).refine(([low, high]) => low <= high, "Fristintervallet skal være stigende.")
export const publicationPolicySchema = z.object({
  version: z.number().int().positive(),
  name: z.string().trim().min(1),
  minimum: leadRange.nullable(),
  recommended: leadRange.nullable(),
  defaultLeadDays: leadDays.nullable(),
  provenance: z.string().trim().min(1),
}).superRefine((policy, ctx) => {
  if (policy.defaultLeadDays !== null && (!policy.recommended || policy.defaultLeadDays < policy.recommended[0]
    || policy.defaultLeadDays > policy.recommended[1])) {
    ctx.addIssue({ code: "custom", path: ["defaultLeadDays"], message: "Måldatoen skal ligge i anbefalingsvinduet." })
  }
  if (policy.minimum && policy.recommended && policy.recommended[0] < policy.minimum[1]) {
    ctx.addIssue({ code: "custom", path: ["recommended"], message: "Anbefalingsvinduet må ikke slutte efter den konservative minimumsfrist." })
  }
})
export type PublicationPolicy = z.infer<typeof publicationPolicySchema>

const provenance = "Interne planlægningsregler, version 1"
export const publicationPolicies: Record<Channel, PublicationPolicy> = {
  ads: { name: "Google Ads Search/PMax", version: 1, minimum: [2, 3], recommended: [7, 14], defaultLeadDays: 14, provenance },
  organic: { name: "Organisk SEO", version: 1, minimum: [7, 14], recommended: [28, 42], defaultLeadDays: 42, provenance },
  landing: { name: "Generel landingsside", version: 1, minimum: null, recommended: [14, 28], defaultLeadDays: 28, provenance },
  combined: { name: "Samlet SEO- og AI-synlighed", version: 1, minimum: null, recommended: [42, 56], defaultLeadDays: 56, provenance },
  llm: { name: "LLM-livesøgning alene", version: 1, minimum: null, recommended: null, defaultLeadDays: null, provenance },
}

export const seoDeadlineSchema = z.object({
  campaignStart: dateSchema,
  channels: z.array(publicationChannelSchema).min(1).max(5),
  plannedDate: dateSchema.nullable().optional(),
  publishedDate: dateSchema.nullable().optional(),
  verified: z.boolean().optional(),
  asOf: z.union([dateSchema, z.iso.datetime({ offset: true })]).optional(),
  policies: z.partialRecord(publicationChannelSchema, publicationPolicySchema).optional(),
  chosenLeadDays: z.partialRecord(publicationChannelSchema, leadDays).optional(),
})
export type SeoDeadlineInput = z.infer<typeof seoDeadlineSchema>

export const publicationStatusLabels = {
  buffer_met: "Valgt publiceringsbuffer opfyldt",
  recommended_window: "Inden for det anbefalede vindue",
  minimum_only: "Efter anbefaling og inden minimumsfrist",
  minimum_met: "Minimumsfristen opfyldt",
  too_late: "Efter intern minimumsfrist",
  critical: "Kritisk forsinket",
  not_calculable: "Friststatus kan ikke beregnes",
} as const
export type PublicationStatus = keyof typeof publicationStatusLabels

interface Deadlines {
  minimum: string | null
  recommendedStart: string | null
  recommendedEnd: string | null
  target: string | null
}

function statusFor(date: string | null, start: string, dates: Deadlines): PublicationStatus {
  if (!date) return "not_calculable"
  if (date > start) return "critical"
  if (dates.minimum && date > dates.minimum) return "too_late"
  if (dates.target && date <= dates.target) return "buffer_met"
  if (dates.recommendedEnd && date <= dates.recommendedEnd) return "recommended_window"
  if (dates.minimum) return dates.recommendedEnd ? "minimum_only" : "minimum_met"
  return "not_calculable"
}

export function seoDeadlines(input: SeoDeadlineInput) {
  const options = seoDeadlineSchema.parse(input)
  const start = options.campaignStart
  const today = options.asOf ? options.asOf.length === 10 ? options.asOf : businessDate(options.asOf) : businessDate()
  const planned = options.plannedDate ?? null
  const reportedPublication = options.publishedDate ?? null
  const actual = options.verified === true && reportedPublication && reportedPublication <= today ? reportedPublication : null
  const startedWithoutPublication = today >= start && actual === null
  const channels = [...new Set(options.channels)].map((channel) => {
    const policy = options.policies?.[channel] ?? publicationPolicies[channel]
    const selectedLead = options.chosenLeadDays?.[channel] ?? policy.defaultLeadDays ?? policy.recommended?.[1] ?? null
    if (selectedLead !== null && (!policy.recommended || selectedLead < policy.recommended[0] || selectedLead > policy.recommended[1])) {
      throw new DomainError("validation_error", `Den valgte buffer for ${policy.name} skal ligge i anbefalingsvinduet.`)
    }
    const dates = {
      minimum: policy.minimum ? dateAdd(start, -policy.minimum[1]) : null,
      minimumWindowStart: policy.minimum ? dateAdd(start, -policy.minimum[1]) : null,
      minimumWindowEnd: policy.minimum ? dateAdd(start, -policy.minimum[0]) : null,
      recommendedStart: policy.recommended ? dateAdd(start, -policy.recommended[1]) : null,
      recommendedEnd: policy.recommended ? dateAdd(start, -policy.recommended[0]) : null,
      target: selectedLead === null ? null : dateAdd(start, -selectedLead),
    }
    return {
      channel,
      name: policy.name,
      policyVersion: policy.version,
      provenance: policy.provenance,
      chosenLeadDays: selectedLead,
      ...dates,
      noMinimumRule: dates.minimum === null,
      plannedStatus: statusFor(planned, start, dates),
      actualStatus: startedWithoutPublication ? "critical" as const : statusFor(actual, start, dates),
    }
  })
  const earliest = (keys: (string | null)[]) => keys.filter((date): date is string => !!date).sort()[0] ?? null
  const overall = {
    minimum: earliest(channels.map((entry) => entry.minimum)),
    target: earliest(channels.map((entry) => entry.target)),
    recommendedStart: earliest(channels.map((entry) => entry.recommendedStart)),
    recommendedEnd: earliest(channels.map((entry) => entry.recommendedEnd)),
  }
  const plannedStatus = statusFor(planned, start, overall)
  const actualStatus = startedWithoutPublication ? "critical" : statusFor(actual, start, overall)
  return {
    campaignStart: start,
    plannedDate: planned,
    publishedDate: reportedPublication,
    verifiedPublicationDate: actual,
    ...overall,
    channels,
    plannedStatus,
    actualStatus,
    status: actual || startedWithoutPublication ? actualStatus : plannedStatus,
    missingMinimumChannels: channels.filter((entry) => entry.noMinimumRule).map((entry) => entry.channel),
  }
}

export function previewPublicationMove(
  current: SeoDeadlineInput,
  proposed: Partial<Pick<SeoDeadlineInput, "campaignStart" | "plannedDate" | "chosenLeadDays">>,
) {
  const asOf = current.asOf ?? new Date().toISOString()
  const before = seoDeadlines({ ...current, asOf })
  const after = seoDeadlines({ ...current, ...proposed, asOf })
  return {
    before,
    after,
    requiresFollowUp: after.plannedStatus !== before.plannedStatus || after.minimum !== before.minimum || after.target !== before.target,
  }
}
