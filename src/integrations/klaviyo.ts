import { createHmac } from "node:crypto"
import { z } from "zod"
import { guestEventSchema, guestEventType, journeyPlaceholderSources, type GuestEvent, type JourneyProposal } from "../domain/journeys"
import {
  compileJourney, definitionHash, KLAVIYO_REVISION, type CompiledJourney, type KlaviyoTemplatePayload,
} from "./klaviyo-compiler"

export * from "./klaviyo-compiler"
export { createKlaviyoFake } from "./klaviyo-fake"

const apiOrigin = "https://a.klaviyo.com"
const jsonApi = "application/vnd.api+json"
const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,150}$/).refine((value) => value !== "." && value !== "..")
const timestamp = z.iso.datetime({ offset: true })
const resource = z.object({
  id, type: z.string(), attributes: z.record(z.string(), z.unknown()).default({}),
  relationships: z.record(z.string(), z.object({ data: z.unknown().optional() })).optional(),
})
type Resource = z.infer<typeof resource>
const collection = z.object({
  data: z.array(resource),
  links: z.object({ next: z.string().nullable().optional() }).optional(),
})
const single = z.object({ data: resource })
const subscription = z.object({
  subscriptions: z.object({
    email: z.object({
      marketing: z.object({
        consent: z.enum(["SUBSCRIBED", "UNSUBSCRIBED", "NEVER_SUBSCRIBED"]).optional(),
        can_receive_email_marketing: z.boolean().optional(),
        suppression: z.array(z.unknown()).nullable().optional(),
      }).nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  properties: z.record(z.string(), z.unknown()).nullable().optional(),
})
type Fetch = typeof globalThis.fetch

export class KlaviyoError extends Error {
  constructor(
    readonly code: "not_configured" | "permission_denied" | "invalid_credentials" | "rate_limited" | "timeout" |
      "schema_changed" | "external_result_unknown" | "request_failed" | "external_actions_disabled" |
      "approval_required" | "external_conflict" | "unsafe_handoff",
    message: string,
    readonly status: number,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = "KlaviyoError"
  }
}

export type KlaviyoConfig = {
  apiKey?: string
  writeApiKey?: string
  revision?: string
  timeoutMs?: number
  maxRequestsPerMinute?: number
  maxPages?: number
  hmacKey?: string
  identityKeyVersion?: string
  conversionMetricId?: string
  segmentId?: string
  profileId?: string
  flowsScopes?: readonly string[]
  signal?: AbortSignal
  reserveRequest?: () => Promise<void>
}

const testingTransport = Symbol("Klaviyo fixture transport")
type FixtureOption = { transport: Fetch; marker: typeof testingTransport }
export type FlowReceipt = { id: string; name: string; status: string; definition: unknown; archived: boolean }
type FlowOperation = {
  state: "submitted" | "reconciled" | "external_result_unknown" | "verified";
  operationKey: string
  digest: string
  name: string
  providerId?: string
  providerStatus?: string
  definitionHash?: string
  fixture: boolean
}
export type KlaviyoFlowOperation = FlowOperation
export type KlaviyoApproval = {
  operationKey: string
  digest: string
  action: "deploy-draft" | "activate" | "pause" | "create-template"
}
export type KlaviyoWriteContext = {
  mode: string
  liveExternalActions: boolean
  approval?: KlaviyoApproval
}
export type KlaviyoFlowBinding = {
  journeyId: string
  version: number
  nodeId: string
  providerId: string
  remoteHash: string
}
type KlaviyoCapability = {
  status: "not_configured" | "verified" | "awaiting_data" | "missing_permission" | "unverified" | "error"
  scopes: string[]
  reason?: string
}
export const klaviyoEventMappingSchema = z.object({
  type: guestEventType,
  orderProperty: z.string().max(120).optional(),
  ticketProperty: z.string().max(120).optional(),
  properties: z.record(z.string(), z.string().max(120)).default({}),
}).strict()
const reportRow = z.object({
  groupings: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])),
  statistics: z.record(z.string(), z.number().finite().nullable()),
})
const reportSchema = z.object({
  data: z.object({ attributes: z.object({ results: z.array(reportRow) }) }),
  links: z.object({ next: z.string().nullable().optional() }).optional(),
})
const billingTimeframe = z.object({ start: timestamp, end: timestamp })
type StatsResult = z.infer<typeof reportRow>[]

function endpoint(path: string, params?: Record<string, string>): string {
  const url = new URL(path, apiOrigin)
  if (url.origin !== apiOrigin || !url.pathname.startsWith("/api/") || url.username || url.password || url.hash)
    throw new KlaviyoError("schema_changed", "Klaviyos sideadresse ligger uden for API'et.", 502)
  if (!url.pathname.endsWith("/")) url.pathname += "/"
  if (params) for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.href
}
function identifier(value: string): string {
  const result = id.safeParse(value)
  if (!result.success) throw new KlaviyoError("request_failed", "Klaviyo-id er ikke gyldigt.", 422)
  return encodeURIComponent(value)
}
function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const time = Date.parse(value)
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : undefined
}
async function readJson(response: Response): Promise<unknown> {
  const maximumBytes = 4 * 1024 * 1024
  if (Number(response.headers.get("content-length")) > maximumBytes || !response.body)
    throw new KlaviyoError("schema_changed", "Svaret fra Klaviyo overskrider den aftalte grænse.", 502)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let json = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximumBytes) {
        await reader.cancel()
        throw new KlaviyoError("schema_changed", "Svaret fra Klaviyo overskrider den aftalte grænse.", 502)
      }
      json += decoder.decode(value, { stream: true })
    }
    json += decoder.decode()
    return JSON.parse(json)
  } catch (error) {
    if (error instanceof KlaviyoError) throw error
    throw new KlaviyoError("schema_changed", "Klaviyo returnerede et svar, der ikke kunne læses.", 502)
  } finally {
    reader.releaseLock()
  }
}
function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new KlaviyoError("schema_changed", "Svaret fra Klaviyo matcher ikke den låste kontrakt.", 502)
}

export class KlaviyoClient {
  private readonly transport: Fetch
  private readonly recentRequests: number[] = []
  readonly fixture: boolean
  readonly revision: typeof KLAVIYO_REVISION = KLAVIYO_REVISION

  constructor(readonly config: KlaviyoConfig = {}, fixture?: FixtureOption) {
    if (config.revision !== undefined && config.revision !== KLAVIYO_REVISION)
      throw new KlaviyoError("not_configured", `Den testede Klaviyo-revision er ${KLAVIYO_REVISION}.`, 503)
    this.fixture = fixture?.marker === testingTransport
    this.transport = this.fixture ? fixture!.transport : globalThis.fetch
  }

  static fixture(transport: Fetch, config: KlaviyoConfig = {}): KlaviyoClient {
    return new KlaviyoClient({ apiKey: "deterministic-fixture", maxRequestsPerMinute: 500, ...config }, { transport, marker: testingTransport })
  }

  private async request(path: string, options: {
    method?: "GET" | "POST" | "PATCH";
    params?: Record<string, string>;
    body?: unknown;
    mode?: "read" | "write";
  } = {}): Promise<unknown> {
    const writing = options.mode === "write"
    const apiKey = writing && !this.fixture ? this.config.writeApiKey : this.config.apiKey
    if (!apiKey) throw new KlaviyoError("not_configured", writing
      ? "Tilføj den særskilte Klaviyo-skrivenøgle i serverens secretlager."
      : "Tilføj en servernøgle med Klaviyo-læsescope.", 503)
    const now = Date.now()
    while (this.recentRequests.length && this.recentRequests[0] <= now - 60_000) this.recentRequests.shift()
    const cap = this.config.maxRequestsPerMinute ?? 30
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000)
      throw new KlaviyoError("not_configured", "Konfigurér et gyldigt API-frekvensloft for Klaviyo.", 503)
    if (this.recentRequests.length >= cap) throw new KlaviyoError("rate_limited", "Det lokale frekvensloft for Klaviyo er nået.", 429, true,
      this.recentRequests[0] + 60_000 - now)
    const url = endpoint(path, options.params)
    await this.config.reserveRequest?.()
    this.recentRequests.push(now)
    const timeout = this.config.timeoutMs ?? 10_000
    const deadline = AbortSignal.timeout(timeout)
    const signal = this.config.signal ? AbortSignal.any([deadline, this.config.signal]) : deadline
    try {
      const response = await this.transport(url, {
        method: options.method ?? "GET",
        headers: {
          authorization: `Klaviyo-API-Key ${apiKey}`,
          accept: jsonApi,
          revision: this.revision,
          ...(options.body === undefined ? {} : { "content-type": jsonApi }),
        },
        signal,
        redirect: "error",
        cache: "no-store",
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      })
      if (response.status === 401) throw new KlaviyoError("invalid_credentials", "Klaviyo afviste godkendelsen.", 401)
      if (response.status === 403) throw new KlaviyoError("permission_denied", "Klaviyo-nøglen mangler endpointets tilladelse.", 403)
      if (response.status === 429) throw new KlaviyoError("rate_limited", "Klaviyos frekvensloft er nået.", 429, true,
        retryAfter(response.headers.get("retry-after")))
      if (!response.ok) {
        if (writing && (response.status === 408 || response.status >= 500)) throw this.ambiguous()
        throw new KlaviyoError("request_failed", "Klaviyo kunne ikke gennemføre forespørgslen.", response.status,
          response.status >= 500)
      }
      if (response.status === 202 || response.status === 204) return null
      try {
        return await readJson(response)
      } catch (error) {
        if (writing) throw this.ambiguous()
        throw error
      }
    } catch (error) {
      if (error instanceof KlaviyoError) throw error
      if (writing) throw this.ambiguous()
      throw new KlaviyoError("timeout", "Forbindelsen til Klaviyo blev afbrudt. Prøv igen efter kontrol.", 504, true)
    }
  }

  private ambiguous(): KlaviyoError {
    return new KlaviyoError("external_result_unknown", "Klaviyo kan have registreret ændringen. Afstem hos leverandøren før et nyt forsøg.", 409)
  }

  async resources(path: string, params?: Record<string, string>): Promise<Resource[]> {
    let page: string | null | undefined = endpoint(path, params)
    const seen = new Set<string>()
    const records: Resource[] = []
    const maximumPages = this.config.maxPages ?? 100
    while (page) {
      const checked = endpoint(page)
      if (seen.size >= maximumPages || seen.has(checked))
        throw new KlaviyoError("schema_changed", "Klaviyo returnerede en ufuldstændig eller gentaget sidekæde.", 502)
      seen.add(checked)
      const response = validated(collection, await this.request(checked))
      records.push(...response.data)
      page = response.links?.next
    }
    return records
  }

  async readFlow(flowId: string): Promise<FlowReceipt> {
    const { data } = validated(single, await this.request(`/api/flows/${identifier(flowId)}`, { params: { "additional-fields[flow]": "definition" } }))
    return this.flowReceipt(data)
  }

  async profileConsent(profileId: string, serviceProperty?: string) {
    const { data } = validated(single, await this.request(`/api/profiles/${identifier(profileId)}`, { params: { "additional-fields[profile]": "subscriptions", "fields[profile]": "subscriptions,properties" } }))
    const parsed = validated(subscription, data.attributes)
    const marketing = parsed.subscriptions?.email?.marketing
    const externalSuppression = marketing?.suppression
    return {
      marketingAllowed: marketing?.consent === undefined || marketing.can_receive_email_marketing === undefined
        ? null : marketing.consent === "SUBSCRIBED" && marketing.can_receive_email_marketing,
      suppressed: Array.isArray(externalSuppression) ? externalSuppression.length > 0 : null,
      serviceAllowed: serviceProperty && typeof parsed.properties?.[serviceProperty] === "boolean"
        ? parsed.properties[serviceProperty] as boolean : null,
    }
  }

  async segmentMembers(segmentId: string): Promise<string[]> {
    const rows = await this.resources(`/api/segments/${identifier(segmentId)}/profiles`, { "fields[profile]": "id" })
    return [...new Set(rows.map((row) => this.pseudonym("profile", row.id)))]
  }

  private pseudonym(kind: string, value: string): string {
    const key = this.config.hmacKey
    if (!key || Buffer.byteLength(key) < 32)
      throw new KlaviyoError("not_configured", "Konfigurér den private HMAC-nøgle, før profilnøgler behandles.", 503)
    return `${this.config.identityKeyVersion ?? "v1"}:${createHmac("sha256", key).update(`klaviyo:${kind}:${value}`).digest("hex")}`
  }

  async pollEvents(options: { since: string; through: string; eventMap: Record<string, z.input<typeof klaviyoEventMappingSchema>>; observedAt?: string }) {
    const start = timestamp.parse(options.since)
    const stop = timestamp.parse(options.through)
    const receivedAt = timestamp.parse(options.observedAt ?? new Date().toISOString())
    if (Date.parse(start) >= Date.parse(stop)) throw new KlaviyoError("request_failed", "Hændelsesperioden er tom eller omvendt.", 422)
    const mappings = z.record(id, klaviyoEventMappingSchema).parse(options.eventMap)
    if (!Object.keys(mappings).length) throw new KlaviyoError("not_configured", "Tilslut verificerede Klaviyo-metrik-id'er før eventpolling.", 503)
    const profiles = new Map<string, string>()
    const events: GuestEvent[] = []
    const keys = new Set<string>()
    for (const [metricId, mapping] of Object.entries(mappings)) {
      const rows = await this.resources("/api/events", {
        filter: `and(equals(metric_id,${JSON.stringify(metricId)}),greater-or-equal(datetime,${start}),less-than(datetime,${stop}))`,
        sort: "datetime",
      })
      for (const row of rows) {
        if (keys.has(row.id)) throw new KlaviyoError("schema_changed", "Klaviyo leverede et event-id flere gange i samme synkronisering.", 502)
        keys.add(row.id)
        const profile = validated(z.object({ id }), row.relationships?.profile?.data)
        const metric = validated(z.object({ id }), row.relationships?.metric?.data)
        const eventTime = validated(timestamp, row.attributes.datetime)
        if (metric.id !== metricId || Date.parse(eventTime) < Date.parse(start) || Date.parse(eventTime) >= Date.parse(stop))
          throw new KlaviyoError("schema_changed", "Klaviyo returnerede en hændelse uden for det valgte scope.", 502)
        const properties = validated(z.record(z.string(), z.unknown()), row.attributes.event_properties)
        const orderKey = mapping.orderProperty ? properties[mapping.orderProperty] : undefined
        const ticketKey = mapping.ticketProperty ? properties[mapping.ticketProperty] : undefined
        const scalarId = (value: unknown) => typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)) ? String(value) : undefined
        const subjectKey = this.pseudonym("profile", profile.id)
        profiles.set(subjectKey, profile.id)
        events.push(validated(guestEventSchema, {
          eventId: this.pseudonym("event", row.id),
          sourceEventId: row.id, source: "klaviyo", schemaVersion: 1, type: mapping.type,
          occurredAt: eventTime, receivedAt, subjectKey,
          ...(scalarId(orderKey) ? { orderKey: this.pseudonym("order", scalarId(orderKey)!) } : {}),
          ...(scalarId(ticketKey) ? { ticketKey: this.pseudonym("ticket", scalarId(ticketKey)!) } : {}),
          properties: Object.fromEntries(Object.entries(mapping.properties)
            .filter(([, field]) => Object.hasOwn(properties, field))
            .map(([name, field]) => [name, properties[field]])),
        }))
      }
    }
    return {
      status: "complete" as const, events,
      profileBindings: [...profiles].map(([subjectKey, providerProfileId]) => ({ subjectKey, providerProfileId })),
      watermark: stop,
    }
  }

  async report(kind: "flow" | "campaign", period: z.input<typeof billingTimeframe>, filterId?: string) {
    const conversion = this.config.conversionMetricId
    if (!conversion) throw new KlaviyoError("not_configured", "Angiv konverteringens verificerede Klaviyo-metrik-id.", 503)
    const timeframe = billingTimeframe.parse(period)
    const days = (Date.parse(timeframe.end) - Date.parse(timeframe.start)) / 86_400_000
    if (!(days > 0 && days <= 366)) throw new KlaviyoError("request_failed", "Rapportperioden skal ligge inden for ét år.", 422)
    const body = { data: { type: `${kind}-values-report`, attributes: {
      statistics: ["recipients", "delivered", "unsubscribes", "opens_unique", "clicks_unique", "conversions", "conversion_value"],
      timeframe,
      conversion_metric_id: conversion,
      ...(filterId ? { filter: `equals(${kind}_id,${JSON.stringify(id.parse(filterId))})` } : {}),
    } } }
    const results: StatsResult = []
    const seen = new Set<string>()
    let path: string | null | undefined = `/api/${kind}-values-reports`
    while (path) {
      const target = endpoint(path)
      if (seen.has(target) || seen.size >= (this.config.maxPages ?? 100))
        throw new KlaviyoError("schema_changed", "Klaviyos rapportpaginering er ufuldstændig.", 502)
      seen.add(target)
      const page = validated(reportSchema, await this.request(target, { method: "POST", body }))
      results.push(...page.data.attributes.results)
      path = page.links?.next
    }
    return { dateBasis: "send_date" as const, timeframe, kind, conversionMetricId: conversion, results }
  }

  async verify(): Promise<{ revision: string; capabilities: Record<string, KlaviyoCapability>; fixture: boolean }> {
    const scopes = {
      metadata: ["flows:read", "segments:read", "metrics:read"],
      reporting: ["flows:read", "campaigns:read"],
      events: ["events:read"],
      segments: ["segments:read", "profiles:read"],
      consent: ["profiles:read"],
      flowDefinition: ["flows:read"],
      draft: ["flows:write", "templates:read"],
      templates: ["templates:write"],
      activation: ["flows:write"],
      eventDelivery: ["events:write"],
    }
    const capabilities = Object.fromEntries(Object.entries(scopes).map(([key, value]) => [key, {
      status: this.config.apiKey ? "unverified" : "not_configured", scopes: value,
    }])) as Record<string, KlaviyoCapability>
    if (!this.config.apiKey) return { revision: this.revision, capabilities, fixture: this.fixture }
    const probe = async (key: string, callback: () => Promise<unknown>) => {
      try {
        await callback()
        capabilities[key].status = "verified"
      } catch (error) {
        const problem = error instanceof KlaviyoError ? error : undefined
        capabilities[key].status = problem?.code === "permission_denied" ||
          problem?.code === "invalid_credentials" ? "missing_permission" : "error"
        capabilities[key].reason = problem?.message ?? "Klaviyos forbindelseskontrol fejlede."
      }
    }
    const find = async (path: string, params?: Record<string, string>) =>
      validated(collection, await this.request(path, { params: { "page[size]": "1", ...params } })).data.at(0)
    let firstFlow: Resource | undefined
    let firstSegment: Resource | undefined
    await probe("metadata", async () => {
      firstFlow = await find("/api/flows")
      firstSegment = await find("/api/segments")
      await find("/api/metrics")
    })
    await probe("events", async () => { await find("/api/events") })
    if (firstFlow) await probe("flowDefinition", async () => {
      if (!(await this.readFlow(firstFlow!.id)).definition) throw new KlaviyoError("schema_changed", "Det valgte flow har ingen læsbar definition.", 502)
    })
    else Object.assign(capabilities.flowDefinition, { status: "awaiting_data", reason: "Tilslut et flow med en læsbar definition." })
    const segmentId = this.config.segmentId || firstSegment?.id
    if (segmentId) await probe("segments", async () => { await find(`/api/segments/${identifier(segmentId)}/profiles`, { "fields[profile]": "id" }) })
    else Object.assign(capabilities.segments, { status: "awaiting_data", reason: "Tilslut et segment for at afprøve medlemskab." })
    if (this.config.profileId) await probe("consent", () => this.profileConsent(this.config.profileId!))
    else Object.assign(capabilities.consent, { status: "awaiting_data", reason: "Angiv en autoriseret testprofil til samtykkeafprøvning." })
    if (this.config.conversionMetricId) await probe("reporting", async () => {
      const now = new Date()
      const period = { start: new Date(now.getTime() - 86_400_000).toISOString(), end: now.toISOString() }
      await this.report("flow", period)
      await this.report("campaign", period)
    })
    else Object.assign(capabilities.reporting, { status: "awaiting_data", reason: "Angiv konverteringsmetrikkens id til Reporting API." })
    for (const key of ["draft", "templates", "activation", "eventDelivery"]) {
      const declared = capabilities[key].scopes.every((scope) => this.config.flowsScopes?.includes(scope) === true)
      capabilities[key].reason = declared
        ? "Scopes er dokumenteret i opsætningen. Skrivning afventer kontrolleret aktivering."
        : "Tilføj de nødvendige separate skrivecapabilities."
    }
    return { revision: this.revision, capabilities, fixture: this.fixture }
  }

  private gate(context: KlaviyoWriteContext, approval?: KlaviyoApproval) {
    if (this.fixture && (context.mode === "demo" || context.mode === "test")) return
    if (context.mode !== "production" || this.fixture || !context.liveExternalActions ||
      process.env.LIVE_EXTERNAL_ACTIONS !== "true") {
      throw new KlaviyoError("external_actions_disabled", "Ekstern ændring er slået fra i dette miljø.", 403)
    }
    if (approval && (!context.approval || Object.entries(approval).some(([field, value]) =>
      context.approval![field as keyof KlaviyoApproval] !== value))) {
      throw new KlaviyoError("approval_required", "Driftsgodkendelsen skal matche handlingen og den viste ændring.", 409)
    }
  }

  private flowReceipt(record: Resource): FlowReceipt {
    if (record.type !== "flow") throw new KlaviyoError("schema_changed", "Klaviyo returnerede en anden objekttype end flow.", 502)
    const attributes = validated(z.object({
      name: z.string(),
      status: z.string(),
      archived: z.boolean().nullable().optional(),
      definition: z.unknown(),
    }), record.attributes)
    return { id: record.id, name: attributes.name, status: attributes.status,
      archived: attributes.archived ?? false, definition: attributes.definition }
  }

  private operation(draft: CompiledJourney, state: FlowOperation["state"], receipt?: FlowReceipt): FlowOperation {
    return {
      state, operationKey: draft.operationKey, digest: draft.digest, name: draft.flowName,
      ...(receipt ? { providerId: receipt.id, providerStatus: receipt.status,
        definitionHash: definitionHash(receipt.definition ?? null) } : {}),
      fixture: this.fixture,
    }
  }

  private assertRemote(draft: CompiledJourney, flow: FlowReceipt) {
    const expected = draft.payload.data.attributes.definition
    const template = expected.actions[0].data.message
    const fields = z.object({
      from_email: z.string().nullable(),
      from_label: z.string().nullable(),
      template_id: z.string().nullable(),
      subject_line: z.string().nullable(),
      preview_text: z.string().nullable(),
      transactional: z.boolean(),
      smart_sending_enabled: z.boolean(),
    })
    const parsed = z.object({
      triggers: z.array(z.object({ type: z.literal("metric"), id: z.string(), trigger_filter: z.unknown() })).length(1),
      profile_filter: z.unknown(),
      reentry_criteria: z.unknown(),
      entry_action_id: z.string(),
      actions: z.array(z.object({
        id: z.string(),
        type: z.literal("send-email"),
        links: z.object({ next: z.null().optional() }).nullable().optional(),
        data: z.object({ message: fields }),
      })).length(1),
    }).safeParse(flow.definition)
    if (flow.name !== draft.flowName || flow.archived || !parsed.success)
      throw new KlaviyoError("external_conflict", "Klaviyos flow matcher ikke den kompilerede version.", 409)
    const definition = parsed.data
    if (definition.entry_action_id !== definition.actions[0].id || definition.triggers[0].id !== draft.metricId ||
      definitionHash(definition.triggers[0].trigger_filter) !== definitionHash(expected.triggers[0].trigger_filter) ||
      definitionHash(definition.reentry_criteria) !== definitionHash(expected.reentry_criteria) ||
      definitionHash(definition.profile_filter ?? null) !== definitionHash(expected.profile_filter) ||
      definitionHash(definition.actions[0].data.message) !== definitionHash(template)) {
      throw new KlaviyoError("external_conflict", "Klaviyos trigger, meddelelse eller adgangsfiltre afviger fra den kompilerede version.", 409)
    }
  }

  async reconcileTemplate(draft: CompiledJourney) {
    const name = draft.templatePayload.data.attributes.name
    const templates = await this.resources("/api/templates", { filter: `equals(name,${JSON.stringify(name)})` })
    const exact = templates.filter((result) => result.type === "template" && result.attributes.name === name &&
      result.attributes.html === draft.templatePayload.data.attributes.html)
    return exact.length === 1 ? { state: "reconciled", id: exact[0].id } : { state: "external_result_unknown" }
  }

  async createTemplate(draft: CompiledJourney, context: KlaviyoWriteContext, previous?: { state: string; id?: string }) {
    this.gate(context, {
      operationKey: `${draft.operationKey}:template`, digest: definitionHash(draft.templatePayload), action: "create-template",
    })
    if (previous?.id) return { state: "reconciled", id: previous.id }
    if (previous?.state === "external_result_unknown") return this.reconcileTemplate(draft)
    try {
      const response = await this.request("/api/templates", { method: "POST", mode: "write", body: draft.templatePayload })
      const result = single.safeParse(response)
      return result.success ? { state: "submitted", id: result.data.data.id } : { state: "external_result_unknown" }
    } catch (error) {
      if (error instanceof KlaviyoError && error.code === "external_result_unknown") return { state: "external_result_unknown" }
      throw error
    }
  }

  async reconcileFlow(draft: CompiledJourney, prior: FlowOperation): Promise<FlowOperation> {
    if (prior.operationKey !== draft.operationKey || prior.digest !== draft.digest || prior.fixture !== this.fixture)
      throw new KlaviyoError("external_conflict", "Den tidligere operation gælder en anden definition.", 409)
    if (prior.providerId) {
      const flow = await this.readFlow(prior.providerId)
      this.assertRemote(draft, flow)
      return this.operation(draft, "reconciled", flow)
    }
    const flows = await this.resources("/api/flows", { filter: `equals(name,${JSON.stringify(draft.flowName)})` })
    const matching = flows.filter((flow) => flow.attributes.name === draft.flowName)
    if (matching.length !== 1) return this.operation(draft, "external_result_unknown")
    const flow = await this.readFlow(matching[0].id)
    this.assertRemote(draft, flow)
    if (flow.status !== "draft") throw new KlaviyoError("external_conflict", "Flowet har ændret status hos Klaviyo.", 409)
    return this.operation(draft, "reconciled", flow)
  }

  async deployDraft(draft: CompiledJourney, context: KlaviyoWriteContext, prior?: FlowOperation): Promise<FlowOperation> {
    this.gate(context, { operationKey: draft.operationKey, digest: draft.digest, action: "deploy-draft" })
    if (!draft.canDeploy) throw new KlaviyoError("not_configured", draft.issues.join(" "), 503)
    if (prior) return this.reconcileFlow(draft, prior)
    if (!this.fixture) {
      const templateId = draft.payload.data.attributes.definition.actions[0].data.message.template_id!
      const response = validated(single, await this.request(`/api/templates/${identifier(templateId)}`))
      if (response.data.attributes.html !== draft.templatePayload.data.attributes.html)
        throw new KlaviyoError("external_conflict", "Den eksterne mailskabelon afviger fra det godkendte HTML-indhold.", 409)
      const metric = validated(single, await this.request(`/api/metrics/${identifier(draft.metricId!)}`))
      if (metric.data.attributes.name !== draft.metricName)
        throw new KlaviyoError("external_conflict", "Triggerens metrik-id peger på et andet navn i Klaviyo.", 409)
    }
    try {
      const result = single.safeParse(await this.request("/api/flows", { method: "POST", mode: "write", body: draft.payload }))
      if (!result.success) return this.operation(draft, "external_result_unknown")
      const receipt = this.flowReceipt(result.data.data)
      if (receipt.status !== "draft" || !receipt.definition) return this.operation(draft, "external_result_unknown")
      this.assertRemote(draft, receipt)
      return this.operation(draft, "submitted", receipt)
    } catch (error) {
      if (error instanceof KlaviyoError && ["external_result_unknown", "schema_changed", "external_conflict"].includes(error.code))
        return this.operation(draft, "external_result_unknown")
      throw error
    }
  }

  async reconcileFlowStatus(draft: CompiledJourney, binding: KlaviyoFlowBinding, action: "activate" | "pause") {
    if (binding.journeyId !== draft.journeyId || binding.version !== draft.version || binding.nodeId !== draft.nodeId)
      throw new KlaviyoError("external_conflict", "Det eksterne flow tilhører en anden rejseversion.", 409)
    const newStatus = action === "activate" ? "live" : "manual"
    const operationKey = `${draft.operationKey}:${action}`
    const digest = definitionHash([draft.digest, binding.providerId, binding.remoteHash, newStatus])
    const actual = await this.readFlow(binding.providerId)
    this.assertRemote(draft, actual)
    const state = actual.status === newStatus ? "verified" : "external_result_unknown"
    return { ...this.operation(draft, state, actual), operationKey, digest }
  }

  async changeFlowStatus(draft: CompiledJourney, binding: KlaviyoFlowBinding, action: "activate" | "pause", context: KlaviyoWriteContext) {
    const newStatus = action === "activate" ? "live" : "manual"
    const operationKey = `${draft.operationKey}:${action}`
    const digest = definitionHash([draft.digest, binding.providerId, binding.remoteHash, newStatus])
    this.gate(context, { operationKey, digest, action })
    if (binding.journeyId !== draft.journeyId || binding.version !== draft.version || binding.nodeId !== draft.nodeId)
      throw new KlaviyoError("external_conflict", "Det eksterne flow tilhører en anden rejseversion.", 409)
    const original = await this.readFlow(binding.providerId)
    this.assertRemote(draft, original)
    if (original.status === newStatus) return { ...this.operation(draft, "verified", original), operationKey, digest }
    if (definitionHash(original.definition) !== binding.remoteHash)
      throw new KlaviyoError("external_conflict", "Flowdefinitionen er ændret direkte i Klaviyo. Vis ny diff, før status ændres.", 409)
    if (action === "activate" && (!draft.canDeploy ||
      (draft.category === "service" && (!draft.payload.data.attributes.definition.actions[0].data.message.transactional ||
        draft.payload.data.attributes.definition.profile_filter === null)))) {
      throw new KlaviyoError("unsafe_handoff", "Flowets formålsbestemte platformkontroller er ikke konfigureret.", 409)
    }
    const patch = { data: { type: "flow", id: binding.providerId, attributes: { status: newStatus } } }
    let submitted = false
    try {
      await this.request(`/api/flows/${identifier(binding.providerId)}`, { method: "PATCH", mode: "write", body: patch })
      submitted = true
      return await this.reconcileFlowStatus(draft, binding, action)
    } catch (error) {
      if (!submitted && (!(error instanceof KlaviyoError) || error.code !== "external_result_unknown")) throw error
    }
    return { ...this.operation(draft, "external_result_unknown", original), operationKey, digest }
  }

  async handoff(
    draft: CompiledJourney,
    binding: KlaviyoFlowBinding,
    proposal: JourneyProposal,
    profileId: string,
    context: KlaviyoWriteContext,
    prior?: "provider_accepted" | "external_result_unknown",
    confirmLatest?: () => Promise<boolean>,
  ) {
    this.gate(context)
    identifier(profileId)
    if (prior) return { state: prior, key: proposal.key, fixture: this.fixture }
    if (binding.journeyId !== draft.journeyId || binding.version !== draft.version ||
      binding.nodeId !== proposal.nodeId || draft.nodeId !== proposal.nodeId ||
      !/^[a-f0-9]{64}$/.test(proposal.key)) {
      throw new KlaviyoError("unsafe_handoff", "Meddelelsen matcher ikke den aktive flowversion.", 409)
    }
    const flow = await this.readFlow(binding.providerId)
    this.assertRemote(draft, flow)
    if (flow.status !== "live" || definitionHash(flow.definition) !== binding.remoteHash)
      throw new KlaviyoError("external_conflict", "Den seneste Klaviyo-definition er ikke verificeret som aktiv.", 409)
    const profileFilter = draft.payload.data.attributes.definition.profile_filter?.condition_groups[0].conditions[0]
    const serviceProperty = profileFilter?.type === "profile-property" ?
      /^properties\['(\w+)'\]$/.exec(profileFilter.property)?.[1] : undefined
    const consent = await this.profileConsent(profileId, serviceProperty)
    const allowed = draft.category === "marketing" ? consent.marketingAllowed : consent.serviceAllowed
    if (allowed !== true || consent.suppressed !== false)
      throw new KlaviyoError("unsafe_handoff", "Den aktuelle tilladelse eller suppressionstatus blokerer triggerhændelsen.", 409)
    if ((!this.fixture && !confirmLatest) || (confirmLatest && !await confirmLatest())) {
      throw new KlaviyoError("unsafe_handoff", "Ordre- eller besøgsgrundlaget er ændret siden det afventende trin blev beregnet.", 409)
    }
    const properties = Object.fromEntries(Object.entries(proposal.properties).filter(([key]) => Object.hasOwn(journeyPlaceholderSources, key)))
    const payload = { data: { type: "event", attributes: {
      properties: { ...properties, growth_step: draft.token, growth_delivery_id: proposal.key },
      unique_id: proposal.key,
      backfill: false,
      metric: { data: { type: "metric", attributes: { name: draft.metricName } } },
      profile: { data: { type: "profile", id: profileId, attributes: {} } },
    } } }
    try {
      await this.request("/api/events", { method: "POST", mode: "write", body: payload })
      return { state: "provider_accepted" as const, key: proposal.key, fixture: this.fixture }
    } catch (error) {
      if (error instanceof KlaviyoError && error.code === "external_result_unknown")
        return { state: "external_result_unknown" as const, key: proposal.key, fixture: this.fixture }
      throw error
    }
  }

  async reconcileHandoff(draft: CompiledJourney, handoffKey: string, profileId: string) {
    if (!/^[a-f0-9]{64}$/.test(handoffKey)) throw new KlaviyoError("request_failed", "Overdragelsesnøglen er ugyldig.", 422)
    if (!draft.metricId) throw new KlaviyoError("not_configured", "Triggerens metrik-id mangler.", 503)
    const rows = await this.resources("/api/events", {
      filter: `and(equals(metric_id,${JSON.stringify(draft.metricId)}),equals(profile_id,${JSON.stringify(id.parse(profileId))}),equals(properties.growth_delivery_id,${JSON.stringify(handoffKey)}))`,
    })
    const matches = rows.filter((row) => {
      const props = z.record(z.string(), z.unknown()).safeParse(row.attributes.event_properties)
      const relationship = z.object({ id }).safeParse(row.relationships?.profile?.data)
      const metric = z.object({ id }).safeParse(row.relationships?.metric?.data)
      return props.success && props.data.growth_delivery_id === handoffKey && props.data.growth_step === draft.token &&
        relationship.success && relationship.data.id === profileId && metric.success && metric.data.id === draft.metricId
    })
    return { state: matches.length === 1 ? "provider_accepted" : "external_result_unknown", key: handoffKey, fixture: this.fixture }
  }
}

export function klaviyoRuntime(config: Partial<KlaviyoConfig> = {}): KlaviyoClient {
  return new KlaviyoClient({
    apiKey: process.env.KLAVIYO_PRIVATE_API_KEY,
    writeApiKey: process.env.KLAVIYO_WRITE_API_KEY,
    revision: process.env.KLAVIYO_REVISION || KLAVIYO_REVISION,
    hmacKey: process.env.IDENTITY_HMAC_KEY,
    identityKeyVersion: process.env.IDENTITY_HMAC_KEY_VERSION,
    conversionMetricId: process.env.KLAVIYO_CONVERSION_METRIC_ID,
    segmentId: process.env.KLAVIYO_TEST_SEGMENT_ID,
    profileId: process.env.KLAVIYO_TEST_PROFILE_ID,
    flowsScopes: process.env.KLAVIYO_SCOPES?.split(/[\s,]+/).filter(Boolean),
    maxRequestsPerMinute: process.env.KLAVIYO_REQUESTS_PER_MINUTE ? Number(process.env.KLAVIYO_REQUESTS_PER_MINUTE) : undefined,
    ...config,
  })
}

export type { KlaviyoTemplatePayload }
export { compileJourney }
