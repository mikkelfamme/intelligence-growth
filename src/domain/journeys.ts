import { createHash } from "node:crypto"
import { Temporal } from "@js-temporal/polyfill"
import { z } from "zod"
import { parkingUrl } from "./journeys-constants"

const identifier = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,150}$/)
const instant = z.iso.datetime({ offset: true })
const localTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const consent = z.boolean().nullable().optional()
const eventFields = {
  eventId: identifier,
  sourceEventId: identifier,
  source: identifier,
  schemaVersion: z.literal(1),
  occurredAt: instant,
  receivedAt: instant,
  subjectKey: identifier,
  orderKey: identifier.optional(),
  ticketKey: identifier.optional(),
}
const paymentProperties = z.object({
  visitDate: z.iso.date().nullable().optional(),
  product: z.string().max(120).optional(),
  market: z.string().max(100).optional(),
  purchaseChannel: z.string().max(100).optional(),
  qualifyingTicket: z.boolean().optional(),
  offerEligible: z.boolean().optional(),
  serviceAllowed: z.boolean().optional(),
}).strict()
const membershipProperties = z.object({ validUntil: z.iso.date() }).strict()
export const guestEventType = z.enum([
  "order_paid", "order_refunded", "visit_date_changed", "ticket_scanned",
  "membership_started", "membership_renewed", "membership_expired", "consent_changed",
])
export const guestEventSchema = z.discriminatedUnion("type", [
  z.object({ ...eventFields, type: z.literal("order_paid"), orderKey: identifier, properties: paymentProperties }).strict(),
  z.object({ ...eventFields, type: z.literal("order_refunded"), orderKey: identifier, properties: z.object({ full: z.boolean() }).strict() }).strict(),
  z.object({ ...eventFields, type: z.literal("visit_date_changed"), orderKey: identifier, properties: z.object({ visitDate: z.iso.date().nullable() }).strict() }).strict(),
  z.object({ ...eventFields, type: z.literal("ticket_scanned"), properties: z.object({ verified: z.boolean() }).strict() }).strict(),
  z.object({ ...eventFields, type: z.literal("membership_started"), properties: membershipProperties }).strict(),
  z.object({ ...eventFields, type: z.literal("membership_renewed"), properties: membershipProperties }).strict(),
  z.object({ ...eventFields, type: z.literal("membership_expired"), properties: z.object({}).strict() }).strict(),
  z.object({
    ...eventFields,
    type: z.literal("consent_changed"),
    properties: z.object({
      marketingAllowed: consent,
      serviceAllowed: consent,
      suppressed: consent,
    }).strict().refine((value) => Object.keys(value).length > 0, "Samtykkehændelsen skal indeholde mindst én kendt ændring"),
  }).strict(),
])
export type GuestEvent = z.infer<typeof guestEventSchema>

export const journeyFields = [
  "order_valid", "qualifying_ticket", "visit_date_known", "visit_in_future",
  "scan_verified", "membership_valid", "offer_eligible", "product", "market", "purchase_channel",
] as const
const textFields = new Set<string>(["product", "market", "purchase_channel"])
const category = z.enum(["service", "marketing"])
const httpsUrl = z.url({ protocol: /^https$/ }).refine((raw) => {
  const url = new URL(raw)
  return !url.username && !url.password
}, "Linket må ikke indeholde loginoplysninger")
export const journeyContentSchema = z.object({
  subject: z.string().trim().min(1).max(240),
  preview: z.string().max(250).default(""),
  body: z.string().trim().min(1).max(20_000),
  language: z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/).default("da"),
  links: z.array(z.object({ label: z.string().trim().min(1).max(200), url: httpsUrl }).strict()).max(20).default([]),
}).strict()
const base = { id: identifier }
const next = { next: identifier }
const branches = { yes: identifier, no: identifier }
const dateTiming = { daysBefore: z.number().int().min(0).max(365), localTime }
export const journeyNodeSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("trigger"), event: guestEventType, ...next }).strict(),
  z.object({ ...base, type: z.literal("condition"), field: z.enum(journeyFields), equals: z.union([z.boolean(), z.string().max(150)]), ...branches }).strict(),
  z.object({
    ...base,
    type: z.literal("delay"),
    hours: z.number().int().min(1).max(24 * 365).optional(),
    anchor: z.literal("membership_expiry").optional(),
    daysBefore: dateTiming.daysBefore.optional(),
    localTime: dateTiming.localTime.optional(),
    ...next,
  }).strict(),
  z.object({ ...base, type: z.literal("wait_until_visit"), ...dateTiming, ...next }).strict(),
  z.object({ ...base, type: z.literal("consent_check"), purpose: category, ...branches }).strict(),
  z.object({ ...base, type: z.literal("suppression_check"), ...branches }).strict(),
  z.object({ ...base, type: z.literal("holdout"), percent: z.number().min(0).max(100), seed: identifier, ...branches }).strict(),
  z.object({ ...base, type: z.literal("message"), content: journeyContentSchema, ...next }).strict(),
  z.object({ ...base, type: z.literal("track_outcome"), outcome: guestEventType, windowHours: z.number().int().min(1).max(24 * 365), ...next }).strict(),
  z.object({ ...base, type: z.literal("exit"), reason: z.string().trim().min(1).max(200) }).strict(),
])
export const journeySchema = z.object({
  name: z.string().trim().min(1).max(140),
  description: z.string().max(2000).optional(),
  category,
  timing: z.enum(["app", "klaviyo"]),
  reentry: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("never") }).strict(),
    z.object({ mode: z.literal("cooldown"), hours: z.number().int().min(1).max(24 * 365) }).strict(),
  ]),
  nodes: z.array(journeyNodeSchema).min(2).max(80),
}).strict()

export type Journey = z.infer<typeof journeySchema>
export type JourneyNode = z.infer<typeof journeyNodeSchema>
export type JourneyContent = z.infer<typeof journeyContentSchema>
type CheckNode = Extract<JourneyNode, { type: "condition" }>
type WaitNode = Extract<JourneyNode, { type: "wait_until_visit" | "delay" }>
const timezone = "Europe/Copenhagen"
export { parkingUrl }

export const journeyPlaceholderSources = {
  visit_date: "Verificeret planlagt besøgsdato på den relevante ordre",
  membership_expires: "Verificeret gyldighedsdato for knyttet Årskort",
  product: "Verificeret produkt på kvalificerende ordrelinje",
  language: "Meddelelsens valgte sprog",
  parking_url: "Fast, offentlig vej- og parkeringsside",
} as const

function destinations(node: JourneyNode): string[] {
  if ("next" in node) return [node.next]
  if ("yes" in node) return [node.yes, node.no]
  return []
}

function checkPlaceholders(text: string): string[] {
  const errors: string[] = []
  const withoutTokens = text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, name: string) => {
    if (!Object.hasOwn(journeyPlaceholderSources, name)) errors.push(`Ukendt placeholder {{${name}}}.`)
    return ""
  })
  if (/\{[{%#]|[}%#]\}/.test(withoutTokens)) errors.push("Indhold må kun bruge dokumenterede placeholders.")
  return errors
}

export function validateJourney(input: unknown): { valid: boolean; errors: string[]; graph?: Journey } {
  const parsed = journeySchema.safeParse(input)
  if (!parsed.success) {
    return { valid: false, errors: parsed.error.issues.map((item) => `${item.path.join(".")}: ${item.message}`) }
  }
  const graph = parsed.data
  const errors = new Set<string>()
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const triggers = graph.nodes.filter((node) => node.type === "trigger")
  if (triggers.length !== 1) errors.add("Grafen skal have præcis én trigger.")
  if (byId.size !== graph.nodes.length) errors.add("Hvert trin skal have sit eget id.")
  if (!graph.nodes.some((node) => node.type === "message")) errors.add("Grafen skal indeholde en meddelelse.")
  for (const node of graph.nodes) {
    for (const target of destinations(node)) {
      if (!byId.has(target)) errors.add(`${node.id}: Ukendt overgang til ${target}.`)
      if (byId.get(target)?.type === "trigger") errors.add(`${node.id}: En trigger må ikke have en indgående overgang.`)
    }
    if (node.type === "condition" && textFields.has(node.field) !== (typeof node.equals === "string"))
      errors.add(`${node.id}: Sammenligningsværdien passer ikke til ${node.field}.`)
    if (node.type === "consent_check" && node.purpose !== graph.category)
      errors.add(`${node.id}: Samtykkeformålet skal svare til rejsens kategori.`)
    if (node.type === "delay") {
      const relative = node.hours !== undefined && node.daysBefore === undefined && node.localTime === undefined && !node.anchor
      const anchored = node.hours === undefined && node.daysBefore !== undefined && node.localTime !== undefined && node.anchor === "membership_expiry"
      if (!relative && !anchored) errors.add(`${node.id}: Angiv timer eller en lokal dato for kortets udløb.`)
    }
    if (node.type === "message") {
      for (const field of [node.content.subject, node.content.preview, node.content.body, ...node.content.links.map((link) => link.label)]) {
        for (const error of checkPlaceholders(field)) errors.add(`${node.id}: ${error}`)
      }
    }
  }
  const visited = new Set<string>()
  const active = new Set<string>()
  function visit(id: string) {
    if (active.has(id)) {
      errors.add(`${id}: Grafen indeholder en løkke.`)
      return
    }
    const node = byId.get(id)
    if (visited.has(id) || !node) return
    active.add(id)
    for (const child of destinations(node)) visit(child)
    active.delete(id)
    visited.add(id)
  }
  if (triggers.length === 1) visit(triggers[0].id)
  for (const node of graph.nodes) {
    if (!visited.has(node.id)) errors.add(`${node.id}: Trinnet kan ikke nås fra triggeren.`)
  }
  if (errors.size === 0) {
    const checked = new Set<string>()
    function examine(id: string, allowed: boolean, clear: boolean) {
      const key = `${id}:${allowed}:${clear}`
      if (checked.has(key)) return
      checked.add(key)
      const node = byId.get(id)!
      if (node.type === "message" && (!allowed || !clear))
        errors.add(`${id}: Alle veje til en meddelelse skal bestå et formålsbestemt samtykketjek og et suppressiontjek.`)
      if (node.type === "consent_check") {
        examine(node.yes, true, clear)
        examine(node.no, false, clear)
      } else if (node.type === "suppression_check") {
        examine(node.yes, allowed, true)
        examine(node.no, allowed, false)
      } else {
        for (const child of destinations(node)) examine(child, allowed, clear)
      }
    }
    examine(triggers[0].id, false, false)
  }
  return { valid: errors.size === 0, errors: [...errors], graph }
}

type KnownEvent = { event: GuestEvent; seenAt: number; occurredAt: number }
type State = {
  orderKnown?: boolean
  refunded?: boolean
  product?: string
  market?: string
  purchaseChannel?: string
  qualifyingTicket?: boolean
  offerEligible?: boolean
  visitDate?: string | null
  scanVerified?: boolean
  membershipUntil?: string
  membershipExpired?: boolean
  marketingAllowed?: boolean | null
  serviceAllowed?: boolean | null
  suppressed?: boolean | null
}
export type JourneyStep = {
  nodeId: string
  type: JourneyNode["type"]
  outcome: "passed" | "failed" | "waiting" | "excluded" | "eligible" | "observed" | "rescheduled" | "cancelled" | "skipped"
  reason: string
  at: string
  dueAt?: string
  nextNode?: string
}
export type JourneyProposal = {
  key: string
  nodeId: string
  dueAt: string
  subjectKey: string
  properties: Record<string, string>
  triggerEventId: string
  content: JourneyContent
}
export type JourneyRun = {
  id: string
  state: "waiting" | "excluded" | "completed" | "eligible"
  subjectKey: string
  triggerEventId: string
  steps: JourneyStep[]
  proposals: JourneyProposal[]
}
export type JourneySimulationOptions = {
  asOf: string
  journeyId: string
  version: number
  processing?: "simulation" | "worker"
  dispatchedKeys?: readonly string[]
  activeSince?: string
}

function observed(event: GuestEvent): KnownEvent {
  const occurredAt = Date.parse(event.occurredAt)
  return { event, occurredAt, seenAt: Math.max(occurredAt, Date.parse(event.receivedAt)) }
}

function readState(history: KnownEvent[], at: number, trigger: GuestEvent): State {
  const state: State = {}
  const effective = new Map<keyof State, number>()
  const apply = (change: Partial<State>, occurredAt: number) => {
    for (const key of Object.keys(change) as Array<keyof State>) {
      if ((effective.get(key) ?? -Infinity) <= occurredAt && change[key] !== undefined) {
        Object.assign(state, { [key]: change[key] })
        effective.set(key, occurredAt)
      }
    }
  }
  for (const { event, seenAt, occurredAt } of history) {
    if (seenAt > at) break
    const relevantOrder = trigger.orderKey !== undefined && event.orderKey === trigger.orderKey
    const relevantTicket = !trigger.ticketKey || !event.ticketKey || event.ticketKey === trigger.ticketKey
    switch (event.type) {
      case "order_paid":
        if (relevantOrder && relevantTicket) apply({ orderKnown: true, ...event.properties }, occurredAt)
        break
      case "order_refunded":
        if (relevantOrder && relevantTicket && event.properties.full) state.refunded = true
        break
      case "visit_date_changed":
        if (relevantOrder && relevantTicket) apply({ visitDate: event.properties.visitDate }, occurredAt)
        break
      case "ticket_scanned":
        if ((!trigger.orderKey && event.eventId === trigger.eventId) || (relevantOrder && relevantTicket)) {
          if (event.properties.verified === true) state.scanVerified = true
          else state.scanVerified ??= false
        }
        break
      case "membership_started":
      case "membership_renewed":
        if (relevantTicket) apply({ membershipUntil: event.properties.validUntil, membershipExpired: false }, occurredAt)
        break
      case "membership_expired":
        if (relevantTicket) apply({ membershipExpired: true }, occurredAt)
        break
      case "consent_changed":
        apply(event.properties, occurredAt)
        break
    }
  }
  return state
}

function localDate(at: number): string {
  return Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timezone).toPlainDate().toString()
}
function localDateAt(date: string, daysBefore: number, time: string): number {
  return Temporal.PlainDate.from(date).subtract({ days: daysBefore }).toZonedDateTime({
    timeZone: timezone, plainTime: Temporal.PlainTime.from(time),
  }).epochMilliseconds
}

function fieldValue(field: CheckNode["field"], state: State, time: number): string | boolean | undefined {
  switch (field) {
    case "order_valid": return state.refunded ? false : state.orderKnown
    case "qualifying_ticket": return state.qualifyingTicket
    case "visit_date_known": return state.visitDate === undefined ? undefined : state.visitDate !== null
    case "visit_in_future": return state.visitDate === undefined ? undefined : state.visitDate !== null && state.visitDate > localDate(time)
    case "scan_verified": return state.scanVerified
    case "membership_valid": return state.membershipExpired ? false : state.membershipUntil === undefined ? undefined : state.membershipUntil >= localDate(time)
    case "offer_eligible": return state.offerEligible
    case "product": return state.product
    case "market": return state.market
    case "purchase_channel": return state.purchaseChannel
  }
}

function approval(state: State, purpose: Journey["category"]): boolean | null | undefined {
  return purpose === "marketing" ? state.marketingAllowed : state.serviceAllowed
}

function hex(input: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex")
}

function renderContent(content: JourneyContent, state: State) {
  const properties = {
    ...(state.visitDate ? { visit_date: state.visitDate } : {}),
    ...(state.membershipUntil ? { membership_expires: state.membershipUntil } : {}),
    ...(state.product ? { product: state.product } : {}),
    language: content.language,
    parking_url: parkingUrl,
  }
  let missing: string | null = null
  function render(text: string) {
    return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, name: string) => {
      const value = properties[name as keyof typeof properties]
      if (value === undefined) missing = name
      return value ?? ""
    })
  }
  const rendered = {
    ...content,
    subject: render(content.subject),
    preview: render(content.preview),
    body: render(content.body),
    links: content.links.map((link) => ({ ...link, label: render(link.label) })),
  }
  return { missing, properties, rendered }
}

function waitTime(
  node: WaitNode, startedAt: number, asOf: number, history: KnownEvent[], trigger: GuestEvent, worker: boolean,
  rescheduled: (seenAt: number, dueAt: number) => void,
): { due: number | null; reason?: string } {
  const isVisit = node.type === "wait_until_visit"
  if (!isVisit && !node.anchor) return { due: startedAt + (node.hours ?? 0) * 3_600_000 }
  const stateDate = (state: State) => isVisit ? state.visitDate : state.membershipUntil
  const cancelled = (state: State) => isVisit ? state.refunded : state.membershipExpired
  const initial = readState(history, startedAt, trigger)
  const date = stateDate(initial)
  if (!date || cancelled(initial) || (isVisit && date <= localDate(startedAt))) {
    return { due: null, reason: isVisit ? "Der er ingen aktiv fremtidig besøgsdato." : "Der er ingen aktiv udløbsdato." }
  }
  let due = Math.max(startedAt, localDateAt(date, node.daysBefore!, node.localTime!))
  let knownDate = date
  for (const { seenAt } of history) {
    if (seenAt <= startedAt) continue
    if (seenAt > asOf || (!worker && seenAt > due)) break
    const state = readState(history, seenAt, trigger)
    const changedDate = stateDate(state)
    if (cancelled(state) || !changedDate) {
      return { due: null, reason: isVisit ? "Besøgsdatoen blev fjernet, eller ordren blev fuldt refunderet." : "Kortet er udløbet." }
    }
    if (changedDate !== knownDate) {
      due = Math.max(seenAt, localDateAt(changedDate, node.daysBefore!, node.localTime!))
      knownDate = changedDate
      rescheduled(seenAt, due)
    }
  }
  return { due }
}

export function simulateJourney(input: unknown, eventsInput: unknown, options: JourneySimulationOptions) {
  const validated = validateJourney(input)
  const parsedEvents = z.array(guestEventSchema).max(10_000).safeParse(eventsInput)
  const optionsValid = instant.safeParse(options.asOf).success && identifier.safeParse(options.journeyId).success &&
    Number.isSafeInteger(options.version) && options.version > 0 &&
    (options.activeSince === undefined || instant.safeParse(options.activeSince).success)
  const errors = [
    ...validated.errors,
    ...(parsedEvents.success ? [] : parsedEvents.error.issues.map((issue) => `Hændelser ${issue.path.join(".")}: ${issue.message}`)),
    ...(optionsValid ? [] : ["Angiv et gyldigt simuleringstidspunkt, journey-id og versionsnummer."]),
  ]
  const summary = { triggered: 0, waiting: 0, excluded: 0, completed: 0, eligible: 0, outcomes: 0, duplicates: 0 }
  const runs: JourneyRun[] = []
  const excludedEvents: { eventId: string; reason: string }[] = []
  const rejected = () => ({ valid: false, errors, asOf: options.asOf, runs, summary, excludedEvents })
  if (errors.length || !validated.graph || !parsedEvents.success) return rejected()
  const graph = validated.graph
  const asOf = Date.parse(options.asOf)
  const activationTime = options.activeSince ? Date.parse(options.activeSince) : -Infinity
  const worker = options.processing === "worker"
  const dispatchedKeys = new Set(options.dispatchedKeys ?? [])
  const byKey = new Map<string, KnownEvent>()
  for (const event of parsedEvents.data) {
    const known = observed(event)
    if (known.seenAt > asOf) continue
    const key = JSON.stringify([event.source, event.sourceEventId])
    const previous = byKey.get(key)
    if (previous) {
      const a = previous.event
      if (a.type !== event.type || a.subjectKey !== event.subjectKey || a.orderKey !== event.orderKey ||
        a.ticketKey !== event.ticketKey || previous.occurredAt !== known.occurredAt ||
        JSON.stringify(a.properties) !== JSON.stringify(event.properties)) {
        errors.push("Samme kildehændelse har modstridende indhold. Afstem kildens id'er.")
        return rejected()
      }
      summary.duplicates++
      if (previous.seenAt <= known.seenAt) continue
    }
    byKey.set(key, known)
  }
  const histories = new Map<string, KnownEvent[]>()
  const sorted = [...byKey.values()].sort((a, b) => a.seenAt - b.seenAt || a.occurredAt - b.occurredAt ||
    a.event.eventId.localeCompare(b.event.eventId))
  for (const event of sorted) {
    const history = histories.get(event.event.subjectKey) ?? []
    history.push(event)
    histories.set(event.event.subjectKey, history)
  }
  const trigger = graph.nodes.find((node) => node.type === "trigger")!
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const previousEntry = new Map<string, number>()
  for (const known of sorted) {
    const event = known.event
    if (event.type !== trigger.event || known.occurredAt < activationTime) continue
    const subject = event.subjectKey
    const lastEntry = previousEntry.get(subject)
    if (lastEntry !== undefined && (graph.reentry.mode === "never" ||
      known.seenAt - lastEntry < graph.reentry.hours * 3_600_000)) {
      excludedEvents.push({ eventId: event.eventId, reason: "Reglen for genindtræden tillader ikke et nyt forløb endnu." })
      continue
    }
    previousEntry.set(subject, known.seenAt)
    const history = histories.get(subject)!
    const run: JourneyRun = {
      id: hex([options.journeyId, options.version, event.source, event.sourceEventId, subject]),
      state: "completed", subjectKey: subject, triggerEventId: event.eventId, steps: [], proposals: [],
    }
    runs.push(run)
    summary.triggered++
    const retainedConditions: { node: CheckNode; value: CheckNode["equals"] }[] = []
    let id = trigger.id
    let time = known.seenAt
    let messageReached = false
    const add = (node: JourneyNode, outcome: JourneyStep["outcome"], reason: string, detail: Partial<JourneyStep> = {}) =>
      run.steps.push({ nodeId: node.id, type: node.type, outcome, reason, at: new Date(time).toISOString(), ...detail })
    while (id) {
      const node = byId.get(id)!
      const state = readState(history, time, event)
      if (node.type === "exit") {
        if (!messageReached) run.state = "excluded"
        else if (run.proposals.length) run.state = "eligible"
        add(node, "passed", node.reason)
        break
      }
      if (node.type === "condition" || node.type === "consent_check" || node.type === "suppression_check" || node.type === "holdout") {
        let qualifies: boolean
        let reason: string
        if (node.type === "condition") {
          const value = fieldValue(node.field, state, time)
          qualifies = value !== undefined && value === node.equals
          reason = value === undefined ? `Ukendt værdi for ${node.field}.` : `${node.field}: ${String(value)}. Forventet ${String(node.equals)}.`
          if (qualifies) retainedConditions.push({ node, value: node.equals })
        } else if (node.type === "consent_check") {
          const allowed = approval(state, node.purpose)
          qualifies = allowed === true
          reason = qualifies ? "Tilladelse for formålet dokumenteret." : allowed === false ? "Tilladelsen er afslået eller trukket tilbage." : "Tilladelsen er ukendt."
        } else if (node.type === "suppression_check") {
          qualifies = state.suppressed === false
          reason = qualifies ? "Profilen er registreret uden suppression." : state.suppressed === true ? "Profilen er undertrykt." : "Suppressionstatus er ukendt."
        } else {
          const draw = Number.parseInt(hex([node.seed, subject]).slice(0, 8), 16) / 2 ** 32 * 100
          qualifies = draw >= node.percent
          reason = qualifies ? "Profilen er placeret i behandlingsgruppen." : "Profilen er placeret i holdoutgruppen."
        }
        id = qualifies ? node.yes : node.no
        add(node, qualifies ? "passed" : "failed", reason, { nextNode: id })
        add(byId.get(qualifies ? node.no : node.yes)!, "skipped", "Alternativ overgang blev fravalgt.")
        continue
      }
      if (node.type === "wait_until_visit" || node.type === "delay") {
        const result = waitTime(node, time, asOf, history, event, worker, (seenAt, dueAt) =>
          add(node, "rescheduled", "Ny kildedato ændrede planlagt tidspunkt.", {
            at: new Date(seenAt).toISOString(), dueAt: new Date(dueAt).toISOString(),
          }))
        if (result.due === null) {
          run.state = "excluded"
          add(node, "cancelled", result.reason ?? "Ventetrinnet kunne ikke gennemføres.")
          break
        }
        const dueAt = new Date(result.due).toISOString()
        if (result.due > asOf) {
          run.state = "waiting"
          add(node, "waiting", "Meddelelsen afventer det planlagte tidspunkt.", { dueAt })
          break
        }
        add(node, "passed", "Det planlagte tidspunkt er nået.", { dueAt, nextNode: node.next })
        time = result.due
        id = node.next
        continue
      }
      if (node.type === "message") {
        messageReached = true
        const key = hex([run.id, node.id])
        if (dispatchedKeys.has(key)) {
          add(node, "passed", "Meddelelsen er allerede afleveret eller afventer afstemning.", { nextNode: node.next })
          id = node.next
          continue
        }
        const latestAt = worker ? asOf : time
        const latest = readState(history, latestAt, event)
        const changed = retainedConditions.find(({ node: prior, value }) => fieldValue(prior.field, latest, latestAt) !== value)
        const content = renderContent(node.content, latest)
        const reason = latest.refunded ? "Ordren er fuldt refunderet."
          : approval(latest, graph.category) !== true ? "Aktuel tilladelse er afslået eller ukendt."
          : latest.suppressed !== false ? "Suppressionstatus er blokeret eller ukendt."
          : changed ? `Betingelsen ${changed.node.field} er ændret eller ukendt.`
          : content.missing ? `Placeholder ${content.missing} mangler en kildeværdi.`
          : null
        if (reason) {
          run.state = "excluded"
          add(node, "cancelled", reason, { at: new Date(latestAt).toISOString() })
          break
        }
        run.proposals.push({
          key, nodeId: node.id, dueAt: new Date(time).toISOString(), subjectKey: subject,
          properties: content.properties, content: content.rendered, triggerEventId: event.eventId,
        })
        run.state = "eligible"
        add(node, "eligible", "Meddelelsen kvalificerer ved seneste samtykke- og statuskontrol.", {
          dueAt: new Date(time).toISOString(), at: new Date(latestAt).toISOString(), nextNode: node.next,
        })
        id = node.next
        continue
      }
      if (node.type === "track_outcome") {
        const until = time + node.windowHours * 3_600_000
        const outcome = history.find((candidate) =>
          candidate.event.type === node.outcome && candidate.occurredAt > time && candidate.occurredAt <= until &&
          (!event.orderKey || candidate.event.orderKey === event.orderKey) &&
          (candidate.event.type !== "ticket_scanned" || candidate.event.properties.verified))
        if (outcome) summary.outcomes++
        add(node, outcome ? "observed" : asOf < until ? "waiting" : "failed",
          outcome ? "Bekræftet udfald i observationsvinduet." : asOf < until ? "Observationsvinduet er åbent." : "Udfaldet er ikke observeret.", {
            dueAt: new Date(until).toISOString(), nextNode: node.next,
          })
      } else {
        add(node, "passed", "Triggerhændelsen er registreret.", { nextNode: node.next })
      }
      id = node.next
    }
    summary[run.state]++
  }
  return { valid: true, errors, asOf: new Date(asOf).toISOString(), runs, summary, excludedEvents }
}

export { DEMO_JOURNEY_AS_OF, demoJourneyEvents, startJourneys } from "./journeys-fixtures"
