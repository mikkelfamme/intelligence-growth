import { readFileSync } from "node:fs"
import Ajv from "ajv"
import { describe, expect, it, vi } from "vitest"
import { DEMO_JOURNEY_AS_OF, demoJourneyEvents, type GuestEvent, type Journey, simulateJourney, startJourneys, validateJourney } from "../../src/domain/journeys"
import {
  compileJourney, createKlaviyoFake, KlaviyoClient, KLAVIYO_REVISION,
  type CompiledJourney, type KlaviyoFlowBinding, type KlaviyoFlowOperation,
} from "../../src/integrations/klaviyo"

const practical = startJourneys[0]
const flexible = startJourneys[1]
const followUp = startJourneys[2]
const upgrade = startJourneys[3]
const context = { mode: "demo", liveExternalActions: false }
const demoSender = {
  metricId: "fixture-metric", templateId: "fixture-template",
  senderEmail: "fixture@example.invalid", senderName: "Demonstration",
}

function simulate(seed: { id: string; graph: Journey }, events: GuestEvent[] = demoJourneyEvents, asOf = DEMO_JOURNEY_AS_OF) {
  return simulateJourney(seed.graph, events, { asOf, journeyId: seed.id, version: 1 })
}
function fixtureCompile(seed = upgrade): CompiledJourney {
  const draft = compileJourney(seed.graph, { journeyId: seed.id, version: 1, ...demoSender })
  if (!draft.ok) throw Error(draft.issues.join(" "))
  return draft
}
function binding(draft: CompiledJourney, operation: KlaviyoFlowOperation): KlaviyoFlowBinding {
  if (!operation.providerId || !operation.definitionHash) throw Error("Missing remote binding")
  return {
    journeyId: draft.journeyId, version: draft.version, nodeId: draft.nodeId,
    providerId: operation.providerId, remoteHash: operation.definitionHash,
  }
}
function jsonSchema(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(jsonSchema)
  if (!input || typeof input !== "object") return input
  const { nullable, ...schema } = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, jsonSchema(value)]))
  // OpenAPI 3.0 allows nullable siblings on a reference. Translate that syntax to JSON Schema.
  if (nullable === true && !schema.type) return { anyOf: [{ type: "null" }, schema] }
  return nullable === true ? { ...schema, nullable } : schema
}
function vendorSchema(file: string, path: string, method: "post" | "patch", payload: unknown) {
  const doc = JSON.parse(readFileSync(new URL(`./fixtures/klaviyo/${file}.json`, import.meta.url), "utf8"))
  expect(doc.info.version).toBe(KLAVIYO_REVISION)
  const schema = jsonSchema({
    ...doc.paths[path][method].requestBody.content["application/vnd.api+json"].schema,
    components: doc.components,
  }) as object
  const check = new Ajv({ strict: false, allErrors: true, validateFormats: false }).compile(schema)
  expect(check(payload), JSON.stringify(check.errors)).toBe(true)
}

describe("G31–G34 gæsterejser", () => {
  it("validerer og afvikler seks adskilte, inaktive startforløb", () => {
    expect(startJourneys).toHaveLength(6)
    for (const seed of startJourneys) {
      expect(seed.prerequisites.length).toBeGreaterThan(0)
      expect(validateJourney(seed.graph).errors, seed.graph.name).toEqual([])
      expect(simulate(seed).valid, seed.graph.name).toBe(true)
    }
  })

  it("afviser løkker, manglende overgange, samtykkeomgåelse og ukendte placeholders", () => {
    const graph = structuredClone(practical.graph)
    const trigger = graph.nodes.find((node) => node.type === "trigger")!
    trigger.next = trigger.id
    expect(validateJourney(graph).errors.join(" ")).toMatch(/løkke/)
    trigger.next = "missing"
    expect(validateJourney(graph).errors.join(" ")).toMatch(/Ukendt overgang/)
    const graph2 = structuredClone(practical.graph)
    const gate = graph2.nodes.find((node) => node.type === "consent_check")!
    gate.no = gate.yes
    const exit = graph2.nodes.find((node) => node.id === "not-eligible")!
    expect(exit.type).toBe("exit")
    expect(validateJourney(graph2).errors.join(" ")).toMatch(/samtykketjek/)
    const message = graph2.nodes.find((node) => node.type === "message")!
    message.content.body = "{{ credit_card }}"
    expect(validateJourney(graph2).errors.join(" ")).toMatch(/Ukendt placeholder/)
  })

  it("omplanlægger et afventende mailtrin over sommertid og annullerer ved fuld refundering", () => {
    const result = simulate(practical)
    expect(result.valid, result.errors.join(" ")).toBe(true)
    const its = result.runs.find((run) => run.triggerEventId === "demo-paid-1")!
    expect(its.steps.find((step) => step.outcome === "rescheduled")?.dueAt).toBe("2027-04-01T08:00:00.000Z")
    expect(its.proposals[0].dueAt).toBe("2027-04-01T08:00:00.000Z")
    expect(its.proposals[0].content.body).toContain("2027-04-02")
    expect(its.steps.some((step) => step.outcome === "observed")).toBe(true)
    const cancelled = result.runs.find((run) => run.triggerEventId === "demo-paid-2")!
    expect(cancelled.proposals).toEqual([])
    expect(cancelled.steps.find((step) => step.outcome === "cancelled")?.reason).toContain("refunderet")
  })

  it("genkontrollerer sen modtaget refundering umiddelbart før workerens beslutning", () => {
    const changed = demoJourneyEvents.map((event) => event.eventId === "demo-refund-2" ?
      { ...event, receivedAt: "2027-03-30T14:00:00Z" } : event)
    const simulated = simulate(practical, changed)
    expect(simulated.runs.find((run) => run.triggerEventId === "demo-paid-2")?.proposals).toHaveLength(1)
    const checked = simulateJourney(practical.graph, changed, {
      asOf: DEMO_JOURNEY_AS_OF, version: 1, journeyId: practical.id, processing: "worker",
    })
    expect(checked.runs.find((run) => run.triggerEventId === "demo-paid-2")?.proposals).toHaveLength(0)
  })

  it("adskiller ukendt samtykke, tilbagekaldelse, fleksibel billet og ukendt besøgsdato", () => {
    const hold = simulate(followUp)
    expect(hold.summary.eligible).toBe(0)
    expect(hold.runs[0].steps.find((step) => step.type === "consent_check")?.reason).toMatch(/afslået/)
    const unknownConsent = demoJourneyEvents.filter((event) => event.eventId !== "demo-consent-1")
    expect(simulate(upgrade, unknownConsent).runs[0].steps.find((step) => step.type === "consent_check")?.reason).toMatch(/ukendt/)
    const result = simulate(flexible)
    const flex = result.runs.find((run) => run.triggerEventId === "demo-paid-3")?.proposals[0]
    expect(flex?.content.body).toMatch(/ingen fast besøgsdato/)
    expect(flex?.properties).not.toHaveProperty("visit_date")
    const missingDate = demoJourneyEvents.map((event) => event.type === "order_paid" && event.eventId === "demo-paid-3"
      ? { ...event, properties: { qualifyingTicket: true } } : event)
    expect(simulate(flexible, missingDate).summary.eligible).toBe(0)
  })

  it("genbruger samme nøgle ved genforsøg og forkaster modstridende kildedubletter", () => {
    const duplicate = demoJourneyEvents.find((event) => event.eventId === "demo-paid-1")!
    const original = simulate(practical)
    const repeat = simulate(practical, [...demoJourneyEvents, duplicate])
    expect(repeat.summary.duplicates).toBe(1)
    expect(repeat.runs[0].proposals[0].key).toBe(original.runs[0].proposals[0].key)
    const conflict = simulate(practical, [...demoJourneyEvents, { ...duplicate, occurredAt: "2027-03-11T09:00:00Z" }])
    expect(conflict.valid).toBe(false)
    expect(conflict.errors).toHaveLength(1)
  })
})

describe("G35–G38 Klaviyo-kontrakt og kontrolleret levering", () => {
  it("kompilerer flow og mailskabelon efter den låste officielle OpenAPI", async () => {
    const draft = fixtureCompile()
    expect(draft.canDeploy).toBe(true)
    expect(draft.payload.data.attributes.definition.actions[0].data.status).toBe("draft")
    expect(draft.payload.data.attributes.definition.profile_filter).toMatchObject({ condition_groups: [{ conditions: [{ type: "profile-marketing-consent" }] }] })
    expect(draft.templatePayload.data.attributes.html).toContain("{% unsubscribe %}")
    vendorSchema("create_flow", "/api/flows", "post", draft.payload)
    vendorSchema("create_template", "/api/templates", "post", draft.templatePayload)
    const fake = createKlaviyoFake()
    const result = await fake.client.deployDraft(draft, context)
    expect(result).toMatchObject({ state: "submitted", providerStatus: "draft", fixture: true })
    expect(fake.flowCount).toBe(1)
  })

  it("blokerer ukendt node og Klaviyo-styret timing med forklaring", () => {
    const graph = { ...upgrade.graph, timing: "klaviyo" }
    expect(compileJourney(graph, { journeyId: upgrade.id, version: 1 }).issues.join(" ")).toMatch(/ventetrin/)
    const bad = { ...graph, timing: "app", nodes: [{ id: "alien", type: "alien" }, ...graph.nodes] }
    expect(compileJourney(bad, { journeyId: upgrade.id, version: 1 }).canDeploy).toBe(false)
  })

  it("afstemmer flow, der blev oprettet før timeout, ved læsning uden dublet-POST", async () => {
    const fake = createKlaviyoFake({ failAfterCreate: true })
    const draft = fixtureCompile()
    const timedOut = await fake.client.deployDraft(draft, context)
    expect(timedOut.state).toBe("external_result_unknown")
    const restored = createKlaviyoFake({ snapshot: fake.snapshot() })
    const final = await restored.client.deployDraft(draft, context, timedOut)
    expect(final).toMatchObject({ state: "reconciled", providerStatus: "draft", providerId: "fixture-flow-1" })
    expect(restored.flowCount).toBe(1)
    expect(restored.requests.every((request) => request.method === "GET")).toBe(true)
  })

  it("bruger kontraktvalideret aktivering, delivery-id og afstemning ved afbrudt POST", async () => {
    const fake = createKlaviyoFake()
    const draft = fixtureCompile()
    const deployed = await fake.client.deployDraft(draft, context)
    const active = await fake.client.changeFlowStatus(draft, binding(draft, deployed), "activate", context)
    expect(active).toMatchObject({ state: "verified", providerStatus: "live" })
    vendorSchema("update_flow", "/api/flows/{id}", "patch", fake.requests.find((request) => request.method === "PATCH")!.body)
    const proposal = simulate(upgrade).runs[0].proposals[0]
    fake.failNext({ path: "/api/events", method: "POST", afterWrite: true })
    const submit = await fake.client.handoff(draft, binding(draft, active), proposal, "fixture-profile", context)
    vendorSchema("create_event", "/api/events", "post", fake.requests.find((request) => request.method === "POST" && request.path === "/api/events")!.body)
    expect(submit.state).toBe("external_result_unknown")
    const reconcile = await fake.client.reconcileHandoff(draft, proposal.key, "fixture-profile")
    expect(reconcile).toMatchObject({ state: "provider_accepted", fixture: true })
    const paused = await fake.client.changeFlowStatus(draft, binding(draft, active), "pause", context)
    expect(paused).toMatchObject({ state: "verified", providerStatus: "manual" })
    expect(fake.eventCount).toBe(1)
  })

  it("afstemmer en statusændring med ukendt svar uden ny PATCH", async () => {
    const fake = createKlaviyoFake()
    const draft = fixtureCompile()
    const draftReceipt = await fake.client.deployDraft(draft, context)
    const mapping = binding(draft, draftReceipt)
    fake.failNext({ path: "/api/flows/" + mapping.providerId, method: "PATCH", afterWrite: true })
    const attempted = await fake.client.changeFlowStatus(draft, mapping, "activate", context)
    expect(attempted.state).toBe("external_result_unknown")
    const confirmed = await fake.client.reconcileFlowStatus(draft, mapping, "activate")
    expect(confirmed).toMatchObject({ state: "verified", providerStatus: "live" })
    expect(fake.requests.filter((request) => request.method === "PATCH")).toHaveLength(1)
  })

  it("afviser reel skrivning, fixture i produktion, ekstern redigering og tilbagekaldt samtykke", async () => {
    const draft = fixtureCompile()
    const live = new KlaviyoClient({ apiKey: "example-never-transmitted" })
    const fetchGuard = vi.spyOn(globalThis, "fetch")
    try {
      await expect(live.deployDraft(draft, { mode: "production", liveExternalActions: false })).rejects.toMatchObject({ code: "external_actions_disabled" })
      expect(fetchGuard).not.toHaveBeenCalled()
    } finally {
      fetchGuard.mockRestore()
    }
    const fake = createKlaviyoFake()
    await expect(fake.client.deployDraft(draft, { mode: "production", liveExternalActions: true })).rejects.toMatchObject({ code: "external_actions_disabled" })
    const deployed = await fake.client.deployDraft(draft, context)
    const active = await fake.client.changeFlowStatus(draft, binding(draft, deployed), "activate", context)
    const proposal = simulate(upgrade).runs[0].proposals[0]
    fake.revokeConsent()
    await expect(fake.client.handoff(draft, binding(draft, active), proposal, "fixture-profile", context)).rejects.toMatchObject({ code: "unsafe_handoff" })
    fake.reviseFlow(active.providerId!, (value) => {
      const definition = value.attributes.definition as Record<string, unknown>
      definition.reentry_criteria = { unit: "alltime", duration: 1 }
    })
    await expect(fake.client.changeFlowStatus(draft, binding(draft, active), "pause", context)).rejects.toMatchObject({ code: "external_conflict" })
    expect(fake.requests.filter((request) => request.method === "PATCH")).toHaveLength(1)
  })

  it("mærker capabilitytest som fixture og skelner mellem 401, 403, 429 og uventet skema", async () => {
    const fake = createKlaviyoFake()
    const test = await fake.client.verify()
    expect(test.fixture).toBe(true)
    expect(test.capabilities.metadata.status).toBe("verified")
    expect(test.capabilities.activation.status).toBe("unverified")
    const failures = [
      { fault: { status: 401 }, code: "invalid_credentials" },
      { fault: { status: 403 }, code: "permission_denied" },
      { fault: { status: 429, retryAfter: "12" }, code: "rate_limited", retryAfterMs: 12000 },
      { fault: { malformed: true }, code: "schema_changed" },
      { fault: {}, code: "timeout" },
    ]
    for (const { fault, code, retryAfterMs } of failures) {
      fake.failNext({ path: "/api/events", method: "GET", ...fault })
      await expect(fake.client.resources("/api/events")).rejects.toMatchObject({ code, ...(retryAfterMs ? { retryAfterMs } : {}) })
    }
  })

  it("mapper inkrementelle event- og segmentdata uden rå kontaktværdier", async () => {
    const fake = createKlaviyoFake({ rows: [{
      type: "event", id: "raw-123", attributes: {
        datetime: "2027-04-01T08:00:00Z",
        event_properties: { Ordered: "A-123", ProvidesVisitDate: null, PrivateEmail: "never-return@example.invalid" },
      }, relationships: { metric: { data: { id: "example-metric" } }, profile: { data: { id: "fixture-profile" } } },
    }] })
    const result = await fake.client.pollEvents({
      since: "2027-03-31T08:00:00Z", through: "2027-04-02T08:00:00Z", observedAt: "2027-04-02T08:00:00Z",
      eventMap: { "example-metric": { type: "order_paid", orderProperty: "Ordered", properties: { visitDate: "ProvidesVisitDate" } } },
    })
    expect(result.events).toHaveLength(1)
    expect(result.watermark).toBe("2027-04-02T08:00:00Z")
    expect(result.events[0].properties).toEqual({ visitDate: null })
    expect(result.events[0].orderKey).toMatch(/^v1:[a-f0-9]{64}$/)
    expect(JSON.stringify(result.events)).not.toContain("never-return")
    expect(await fake.client.segmentMembers("fixture-segment")).toEqual([result.events[0].subjectKey])
  })
})
