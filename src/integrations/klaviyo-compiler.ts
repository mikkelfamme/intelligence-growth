import { createHash } from "node:crypto"
import { z } from "zod"
import { validateJourney, type Journey, type JourneyContent } from "../domain/journeys"

export const KLAVIYO_REVISION = "2026-10-15"
export const KLAVIYO_OPENAPI_COMMIT = "5491e43876ba6f51b77d2c5fd68dd7e8824d0bed"
export const KLAVIYO_HANDOFF_METRIC = "Intelligence and Growth Qualified Journey"

const identifiers = z.string().regex(/^[A-Za-z0-9._:-]{1,150}$/)
const compileOptionsSchema = z.object({
  journeyId: identifiers,
  version: z.number().int().positive(),
  metricId: identifiers.optional(),
  metricName: z.string().trim().min(1).max(127).optional(),
  templateId: identifiers.optional(),
  senderEmail: z.email().optional(),
  senderName: z.string().trim().min(1).max(120).optional(),
  serviceEligibilityProperty: z.string().regex(/^[a-zA-Z0-9_]{1,100}$/).optional(),
  transactionalApproved: z.boolean().optional(),
  nodeId: identifiers.optional(),
}).strict()
export type CompileJourneyOptions = z.infer<typeof compileOptionsSchema>

export function definitionHash(value: unknown): string {
  function normalize(data: unknown): unknown {
    if (Array.isArray(data)) return data.map(normalize)
    if (!data || typeof data !== "object") return data
    return Object.fromEntries(Object.entries(data)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, normalize(entry)]))
  }
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex")
}

export type KlaviyoTemplatePayload = {
  data: { type: "template"; attributes: { name: string; editor_type: "CODE"; html: string; text: string } }
}
type TriggerCondition = {
  type: "metric-property"
  metric_id: string
  field: string
  filter: { type: "string"; operator: "equals"; value: string }
}
type ProfileCondition =
  | { type: "profile-marketing-consent"; consent: { channel: "email"; can_receive_marketing: true; consent_status: { subscription: "subscribed" } } }
  | { type: "profile-property"; property: string; filter: { type: "boolean"; operator: "equals"; value: boolean } }
export type KlaviyoFlowDefinition = {
  triggers: [{ type: "metric"; id: string | null; trigger_filter: { condition_groups: [{ conditions: [TriggerCondition] }] } | null }]
  profile_filter: { condition_groups: [{ conditions: ProfileCondition[] }] } | null
  actions: [{
    temporary_id: string
    type: "send-email"
    links: { next: null }
    data: {
      status: "draft"
      message: {
        from_email: string | null
        from_label: string | null
        subject_line: string
        preview_text: string
        template_id: string | null
        smart_sending_enabled: boolean
        transactional: boolean
      }
    }
  }]
  entry_action_id: string
  reentry_criteria: { duration: number; unit: "alltime" | "hour" }
}
export type KlaviyoFlowPayload = {
  data: { type: "flow"; attributes: { name: string; definition: KlaviyoFlowDefinition } }
}
export type CompiledJourney = {
  ok: true
  canDeploy: boolean
  issues: string[]
  warnings: string[]
  revision: typeof KLAVIYO_REVISION
  journeyId: string
  version: number
  nodeId: string
  category: Journey["category"]
  operationKey: string
  digest: string
  flowName: string
  metricName: string
  metricId?: string
  token: string
  payload: KlaviyoFlowPayload
  templatePayload: KlaviyoTemplatePayload
  bindings: { nodeId: string; execution: "app" | "klaviyo" | "separate_klaviyo_flow" }[]
}
type CompileFailure = { ok: false; canDeploy: false; issues: string[]; warnings: string[]; revision: typeof KLAVIYO_REVISION }

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!)
}
function templateText(text: string): string {
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, token: string) => `{{ event.${token} }}`)
}
function renderTemplate(content: JourneyContent, name: string, marketing: boolean): KlaviyoTemplatePayload {
  const paragraphs = escapeHtml(content.body).split(/\n\s*\n/).map((paragraph) =>
    `<p>${templateText(paragraph.replace(/\n/g, "<br>"))}</p>`).join("\n")
  const links = content.links.map(({ label, url }) =>
    `<li><a href="${escapeHtml(url)}">${templateText(escapeHtml(label))}</a></li>`).join("")
  const unsubscribe = marketing ? '<p>{% unsubscribe %}</p>' : ""
  const html = `<!doctype html><html lang="${content.language}"><body>${paragraphs}${links ? `<ul>${links}</ul>` : ""}${unsubscribe}</body></html>`
  const linkText = content.links.map(({ label, url }) => `${label}: ${url}`).join("\n")
  const text = templateText([content.body, linkText, marketing ? "{% unsubscribe_link %}" : ""].filter(Boolean).join("\n\n"))
  return { data: { type: "template", attributes: { name, editor_type: "CODE", html, text } } }
}

export function compileJourney(graphInput: unknown, optionInput: CompileJourneyOptions): CompiledJourney | CompileFailure {
  const evaluation = validateJourney(graphInput)
  const parsed = compileOptionsSchema.safeParse(optionInput)
  const fail = (issues: string[]): CompileFailure => ({
    ok: false, canDeploy: false, issues, warnings: [], revision: KLAVIYO_REVISION,
  })
  if (!evaluation.valid || !evaluation.graph) return fail(evaluation.errors)
  if (!parsed.success) return fail(parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`))
  const graph = evaluation.graph
  const options = parsed.data
  if (graph.timing === "klaviyo")
    return fail(["Klaviyo-styrede ventetrin er blokeret. Denne version bruger lokal timing med omplanlægning og genkontrol."])
  const messages = graph.nodes.filter((node) => node.type === "message")
  const message = options.nodeId === undefined && messages.length === 1 ? messages[0] :
    messages.find((node) => node.id === options.nodeId)
  if (!message) return fail(["Vælg meddelelsestrinnet. Flere meddelelser kræver én dedikeret Klaviyo-kladde pr. trin."])

  const suffix = definitionHash([options.journeyId, options.version, message.id, graph]).slice(0, 20)
  const token = `growth-${suffix}`
  const flowName = `${graph.name.slice(0, 92)} [${token}]`
  const metricName = options.metricName ?? KLAVIYO_HANDOFF_METRIC
  const fromTemplate = renderTemplate(message.content, `${flowName} · Mail`, graph.category === "marketing")
  const consentFilter: ProfileCondition[] = graph.category === "marketing" ? [{
    type: "profile-marketing-consent", consent: { channel: "email", can_receive_marketing: true, consent_status: { subscription: "subscribed" } },
  }] : options.serviceEligibilityProperty ? [{
    type: "profile-property", property: `properties['${options.serviceEligibilityProperty}']`,
    filter: { type: "boolean", operator: "equals", value: true },
  }] : []
  const definition: KlaviyoFlowDefinition = {
    triggers: [{
      type: "metric",
      id: options.metricId ?? null,
      trigger_filter: options.metricId ? { condition_groups: [{ conditions: [{
        type: "metric-property",
        metric_id: options.metricId,
        field: "growth_step",
        filter: { type: "string", operator: "equals", value: token },
      }] }] } : null,
    }],
    profile_filter: consentFilter.length ? { condition_groups: [{ conditions: consentFilter }] } : null,
    actions: [{
      temporary_id: "growth-message", type: "send-email", links: { next: null },
      data: {
        status: "draft",
        message: {
          from_email: options.senderEmail ?? null,
          from_label: options.senderName ?? null,
          subject_line: templateText(message.content.subject),
          preview_text: templateText(message.content.preview),
          template_id: options.templateId ?? null,
          smart_sending_enabled: graph.category === "marketing",
          transactional: graph.category === "service" && options.transactionalApproved === true,
        },
      },
    }],
    entry_action_id: "growth-message",
    reentry_criteria: graph.reentry.mode === "never"
      ? { duration: 1, unit: "alltime" }
      : { duration: graph.reentry.hours, unit: "hour" },
  }
  const payload: KlaviyoFlowPayload = { data: { type: "flow", attributes: { name: flowName, definition } } }
  const issues = [
    ...(!options.metricId ? ["Vælg en verificeret Klaviyo-metrik til de kvalificerede triggerhændelser."] : []),
    ...(!options.templateId ? ["Tilknyt den godkendte version af den kompilerede mailskabelon."] : []),
    ...(!options.senderEmail || !options.senderName ? ["Tilføj den verificerede afsenderadresse og afsendernavnet."] : []),
  ]
  const warnings = [
    ...(graph.category === "service" && !options.transactionalApproved ? ["Aktivering kræver særskilt godkendelse af meddelelsens transaktionelle status."] : []),
    ...(graph.category === "service" && !options.serviceEligibilityProperty ? ["Aktivering kræver en verificeret, formålsbestemt servicekontrol i Klaviyo."] : []),
  ]
  return {
    ok: true,
    canDeploy: issues.length === 0,
    issues,
    warnings,
    revision: KLAVIYO_REVISION,
    journeyId: options.journeyId,
    version: options.version,
    nodeId: message.id,
    category: graph.category,
    operationKey: `klaviyo:flow:${options.journeyId}:${options.version}:${message.id}`,
    digest: definitionHash([payload, fromTemplate]),
    flowName, metricName, metricId: options.metricId, token, payload, templatePayload: fromTemplate,
    bindings: graph.nodes.map((node) => ({
      nodeId: node.id, execution: node.id === message.id ? "klaviyo" : node.type === "message" ? "separate_klaviyo_flow" : "app",
    })),
  }
}
