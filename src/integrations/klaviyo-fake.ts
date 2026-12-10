import { KlaviyoClient, type KlaviyoConfig, KLAVIYO_HANDOFF_METRIC, KLAVIYO_REVISION } from "./klaviyo"

type Json = Record<string, unknown>
type FakeResource = { type: string; id: string; attributes: Json; relationships?: Json; links?: Json }
type FakeFault = { method: string; path: string; status?: number; retryAfter?: string; afterWrite?: boolean; malformed?: boolean }
type FixtureOptions = {
  failAfterCreate?: boolean
  faults?: FakeFault[]
  rows?: FakeResource[]
  config?: KlaviyoConfig
  snapshot?: { flows: FakeResource[]; templates: FakeResource[]; events: FakeResource[] }
}

const demoProfile = {
  type: "profile", id: "fixture-profile", attributes: {
    subscriptions: { email: { marketing: { consent: "SUBSCRIBED", can_receive_email_marketing: true, suppression: [] } } },
    properties: { growth_service_allowed: true },
  },
}
const demoMetric = { type: "metric", id: "fixture-metric", attributes: { name: KLAVIYO_HANDOFF_METRIC } }
const demoSegment = { type: "segment", id: "fixture-segment", attributes: { name: "Demonstrationssegment" } }
const demoTemplate = { type: "template", id: "fixture-template", attributes: { name: "Demonstrationsskabelon", html: "<p>Demonstrationsdata.</p>" } }

function json(data: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/vnd.api+json", ...headers } })
}
function list(data: FakeResource[]) {
  return json({ data, links: { next: null } })
}
function object(input: unknown): Json {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Json : {}
}
function filteredName(filter: string | null): string | undefined {
  if (!filter?.startsWith("equals(name,")) return undefined
  try { return JSON.parse(filter.slice("equals(name,".length, -1)) } catch { return undefined }
}
function eventFilter(rows: FakeResource[], filter: string | null) {
  if (!filter) return rows
  const equalMetric = /equals\(metric_id,"([^"]+)"\)/.exec(filter)?.[1]
  const equalProfile = /equals\(profile_id,"([^"]+)"\)/.exec(filter)?.[1]
  const key = /equals\(properties.growth_delivery_id,"([^"]+)"\)/.exec(filter)?.[1]
  const since = /greater-or-equal\(datetime,([^)]*)\)/.exec(filter)?.[1]
  const until = /less-than\(datetime,([^)]*)\)/.exec(filter)?.[1]
  return rows.filter((row) => {
    const relations = row.relationships ?? {}
    const profileId = object(object(relations.profile).data).id
    const metricId = object(object(relations.metric).data).id
    const attributes = row.attributes
    const occurred = typeof attributes.datetime === "string" ? Date.parse(attributes.datetime) : NaN
    return (!equalMetric || equalMetric === metricId) && (!equalProfile || equalProfile === profileId) &&
      (!key || key === object(attributes.event_properties).growth_delivery_id) &&
      (!since || occurred >= Date.parse(since)) && (!until || occurred < Date.parse(until))
  })
}

export function createKlaviyoFake(options: FixtureOptions = {}) {
  const faults = [...(options.faults ?? [])]
  if (options.failAfterCreate) faults.push({ method: "POST", path: "/api/flows", afterWrite: true })
  const flows = new Map((options.snapshot?.flows ?? []).map((flow) => [flow.id, structuredClone(flow)]))
  const templates = new Map((options.snapshot?.templates ?? [demoTemplate]).map((item) => [item.id, structuredClone(item)]))
  const events = structuredClone(options.snapshot?.events ?? options.rows ?? [])
  const profiles = new Map<string, typeof demoProfile>([["fixture-profile", structuredClone(demoProfile)]])
  const requests: { method: string; path: string; query: string; body: unknown }[] = []

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    const path = url.pathname.replace(/\/$/, "")
    const method = init?.method ?? "GET"
    let body: unknown
    if (typeof init?.body === "string") body = JSON.parse(init.body)
    requests.push({ method, path, query: url.search, body })
    const headers = new Headers(init?.headers)
    if (url.origin !== "https://a.klaviyo.com" || headers.get("revision") !== KLAVIYO_REVISION || !headers.get("authorization"))
      return json({ errors: [{ code: "fixture_contract" }] }, 401)
    const faultIndex = faults.findIndex((fault) => fault.method === method && fault.path === path)
    const fault = faultIndex === -1 ? undefined : faults.splice(faultIndex, 1)[0]
    if (fault && !fault.afterWrite) {
      if (fault.malformed) return new Response("{broken", { status: 200 })
      if (fault.status) return json({ errors: [{ code: "fixture" }] }, fault.status,
        fault.retryAfter ? { "retry-after": fault.retryAfter } : undefined)
      throw new DOMException("Fixture timeout", "TimeoutError")
    }
    const data = object(object(body).data)
    const attributes = object(data.attributes)
    const [, , name, key] = path.split("/")
    if (method === "GET") {
      if (name === "metrics" && !key) return list([demoMetric])
      if (name === "metrics" && key === demoMetric.id) return json({ data: demoMetric })
      if (name === "segments" && !key) return list([demoSegment])
      if (name === "segments" && key === demoSegment.id && path.endsWith("/profiles")) return list([...profiles.values()])
      if (name === "profiles" && key && profiles.has(key)) return json({ data: profiles.get(key) })
      if (name === "profiles" && !key) return list([...profiles.values()])
      if (name === "events") return list(eventFilter(events, url.searchParams.get("filter")))
      if (name === "flows") {
        if (key && flows.has(key)) return json({ data: flows.get(key) })
        if (key) return json({ errors: [] }, 404)
        const exact = filteredName(url.searchParams.get("filter"))
        return list([...flows.values()].filter((record) => !exact || record.attributes.name === exact))
      }
      if (name === "templates") {
        if (key && templates.has(key)) return json({ data: templates.get(key) })
        if (key) return json({ errors: [] }, 404)
        const exact = filteredName(url.searchParams.get("filter"))
        return list([...templates.values()].filter((record) => !exact || record.attributes.name === exact))
      }
    }
    if (method === "POST" && path === "/api/templates" && data.type === "template") {
      const created = { type: "template", id: `fixture-template-${templates.size + 1}`, attributes: structuredClone(attributes) }
      templates.set(created.id, created)
      if (fault?.afterWrite) throw new DOMException("Fixture template saved before timeout", "TimeoutError")
      return json({ data: created }, 201)
    }
    if (method === "POST" && path === "/api/flows" && data.type === "flow") {
      const definition = structuredClone(object(attributes.definition))
      const actions = Array.isArray(definition.actions) ? definition.actions.map((value, index) => {
        const action = { ...object(value) }
        delete action.temporary_id
        return { ...action, id: `fixture-action-${index + 1}` }
      }) : []
      const created = {
        type: "flow", id: `fixture-flow-${flows.size + 1}`, attributes: {
          ...structuredClone(attributes), status: "draft", archived: false,
          definition: { ...definition, actions, entry_action_id: "fixture-action-1" },
        },
      }
      flows.set(created.id, created)
      if (fault?.afterWrite) throw new DOMException("Fixture flow saved before timeout", "TimeoutError")
      return json({ data: created }, 201)
    }
    if (method === "PATCH" && name === "flows" && key && flows.has(key)) {
      const flow = flows.get(key)!
      flow.attributes.status = attributes.status
      const definition = object(flow.attributes.definition)
      if (Array.isArray(definition.actions)) {
        definition.actions = definition.actions.map((action) => ({
          ...object(action), data: { ...object(object(action).data), status: attributes.status },
        }))
      }
      if (fault?.afterWrite) throw new DOMException("Fixture status changed before timeout", "TimeoutError")
      return json({ data: flow })
    }
    if (method === "POST" && path === "/api/events" && data.type === "event") {
      const metric = object(object(attributes.metric).data)
      const profile = object(object(attributes.profile).data)
      const properties = object(attributes.properties)
      const existing = events.find((event) => object(event.attributes.event_properties).growth_delivery_id === properties.growth_delivery_id)
      if (!existing) events.push({
        type: "event", id: `fixture-event-${events.length + 1}`,
        attributes: { event_properties: properties, datetime: "2027-04-01T08:00:00Z", uuid: attributes.unique_id },
        relationships: {
          metric: { data: { type: "metric", id: object(metric.attributes).name === demoMetric.attributes.name ? demoMetric.id : "unknown-metric" } },
          profile: { data: { type: "profile", id: profile.id } },
        },
      })
      if (fault?.afterWrite) throw new DOMException("Fixture accepted before timeout", "TimeoutError")
      return new Response(null, { status: 202 })
    }
    if (method === "POST" && (path === "/api/flow-values-reports" || path === "/api/campaign-values-reports")) {
      const kind = path.includes("flow") ? "flow" : "campaign"
      return json({ data: { type: `${kind}-values-report`, attributes: { results: [{
        groupings: { [`${kind}_id`]: "fixture", send_channel: "email" },
        statistics: { recipients: 25, delivered: 24, unsubscribes: 1, opens_unique: 10, clicks_unique: 3, conversions: 2, conversion_value: 410 },
      }] } }, links: { next: null } })
    }
    return json({ errors: [{ code: "fixture_not_found" }] }, 404)
  }
  const client = KlaviyoClient.fixture(transport, {
    hmacKey: "synthetic-fixture-without-credentials", conversionMetricId: "fixture-metric",
    segmentId: "fixture-segment", profileId: "fixture-profile", ...options.config,
  })
  return {
    client,
    requests,
    get flowCount() { return flows.size },
    get eventCount() { return events.length },
    failNext(fault: FakeFault) { faults.push(fault) },
    reviseFlow(flowId: string, editor: (flow: FakeResource) => void) {
      const flow = flows.get(flowId)
      if (flow) editor(flow)
    },
    revokeConsent(profileId = "fixture-profile") {
      if (profiles.has(profileId)) profiles.get(profileId)!.attributes.subscriptions.email.marketing.consent = "UNSUBSCRIBED"
    },
    snapshot() {
      return structuredClone({ flows: [...flows.values()], templates: [...templates.values()], events })
    },
  }
}
