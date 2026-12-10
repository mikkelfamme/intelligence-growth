import { parkingUrl } from "./journeys-constants"
import type { GuestEvent, Journey, JourneyNode } from "./journeys"

type Seed = { id: string; graph: Journey; prerequisites: string[] }

function template(
  id: string, name: string, category: Journey["category"], trigger: Extract<JourneyNode, { type: "trigger" }>["event"],
  checks: JourneyNode[], subject: string, body: string, prerequisites: string[],
  outcome: Extract<JourneyNode, { type: "track_outcome" }>["outcome"],
  links: { label: string; url: string }[] = [],
): Seed {
  return {
    id,
    graph: {
      name,
      description: prerequisites.join(" "),
      category,
      timing: "app",
      reentry: { mode: "cooldown", hours: category === "marketing" ? 720 : 24 },
      nodes: [
        { id: "trigger", type: "trigger", event: trigger, next: checks[0]?.id ?? "purpose" },
        ...checks,
        { id: "purpose", type: "consent_check", purpose: category, yes: "suppression", no: "not-eligible" },
        { id: "suppression", type: "suppression_check", yes: "email", no: "not-eligible" },
        { id: "email", type: "message", content: { subject, preview: name, body, language: "da", links }, next: "outcome" },
        { id: "outcome", type: "track_outcome", outcome, windowHours: 168, next: "end" },
        { id: "end", type: "exit", reason: "Forløbet er gennemført." },
        { id: "not-eligible", type: "exit", reason: "Forudsætningerne for forløbet er ikke opfyldt." },
      ],
    },
    prerequisites,
  }
}

export const startJourneys: Seed[] = [
  template("journey-before-visit", "Praktisk information før besøget", "service", "order_paid", [
    { id: "paid", type: "condition", field: "order_valid", equals: true, yes: "visit-future", no: "not-eligible" },
    { id: "visit-future", type: "condition", field: "visit_in_future", equals: true, yes: "wait-visit", no: "not-eligible" },
    { id: "wait-visit", type: "wait_until_visit", daysBefore: 1, localTime: "10:00", next: "purpose" },
  ], "Praktisk information til dit besøg", "Dit planlagte besøg er {{visit_date}}. Find vej og se parkeringsmuligheder før afgang.", [
    "Billetkilden bekræfter betaling, besøgsdato og fuld refundering.",
    "Meddelelsen skal godkendes som transaktionel af Klaviyo.",
  ], "ticket_scanned", [{ label: "Find vej og parkering", url: parkingUrl }]),
  template("journey-flexible", "Fleksibel billet", "service", "order_paid", [
    { id: "paid", type: "condition", field: "order_valid", equals: true, yes: "flexible", no: "not-eligible" },
    { id: "flexible", type: "condition", field: "visit_date_known", equals: false, yes: "purpose", no: "not-eligible" },
  ], "Planlæg dit besøg", "Din billet har ingen fast besøgsdato. Du kan planlægge dit besøg, når det passer dig.", [
    "Billetkilden har bekræftet, at billetten er fleksibel.",
    "Meddelelsen skal godkendes som transaktionel af Klaviyo.",
  ], "visit_date_changed", [{ label: "Planlæg besøget", url: parkingUrl }]),
  template("journey-after-visit", "Efter besøget", "marketing", "ticket_scanned", [
    { id: "scan", type: "condition", field: "scan_verified", equals: true, yes: "wait", no: "not-eligible" },
    { id: "wait", type: "delay", hours: 24, next: "purpose" },
  ], "Tak for dit besøg", "Tak for dit besøg. Du er velkommen til at fortælle os, hvad der fungerede for dig.", [
    "Et dokumenteret besøg og marketingtilladelse skal være tilgængelige.",
  ], "order_paid"),
  template("journey-upgrade", "Opgradering til Årskort", "marketing", "order_paid", [
    { id: "qualifying", type: "condition", field: "qualifying_ticket", equals: true, yes: "offer", no: "not-eligible" },
    { id: "offer", type: "condition", field: "offer_eligible", equals: true, yes: "purpose", no: "not-eligible" },
  ], "Mulighed for Årskort", "Se mulighederne for Årskort, og læs om betingelserne for at opgradere din billet.", [
    "Ordrelinjen og tilbudsreglerne skal være verificeret.",
    "Marketingtilladelse og suppression skal kunne genkontrolleres.",
  ], "membership_started"),
  template("journey-repeat-visit", "Genbesøg", "marketing", "ticket_scanned", [
    { id: "scan", type: "condition", field: "scan_verified", equals: true, yes: "wait", no: "not-eligible" },
    { id: "wait", type: "delay", hours: 720, next: "holdout" },
    { id: "holdout", type: "holdout", percent: 10, seed: "repeat-visit-v1", yes: "purpose", no: "not-eligible" },
  ], "Skal du besøge os igen?", "Du kan finde aktuelle oplysninger og planlægge et nyt besøg.", [
    "Besøgsdatakilden, holdoutdesignet og marketingtilladelsen skal verificeres.",
  ], "ticket_scanned"),
  template("journey-renew", "Fornyelse af Årskort", "marketing", "membership_started", [
    { id: "valid", type: "condition", field: "membership_valid", equals: true, yes: "expiry", no: "not-eligible" },
    { id: "expiry", type: "delay", anchor: "membership_expiry", daysBefore: 14, localTime: "10:00", next: "purpose" },
  ], "Dit Årskort nærmer sig udløb", "Dit Årskort er registreret som gyldigt til {{membership_expires}}. Se dine muligheder for fornyelse.", [
    "Kortets udløbsdato og aktuel marketingtilladelse skal kunne genkontrolleres.",
  ], "membership_renewed"),
]

export const DEMO_JOURNEY_AS_OF = "2027-04-10T12:00:00.000Z"
function guest(
  eventId: string, subjectKey: string, date: string, payload: Pick<GuestEvent, "type" | "properties" | "orderKey" | "ticketKey">,
): GuestEvent {
  return {
    eventId, sourceEventId: eventId, source: "demonstration", schemaVersion: 1,
    occurredAt: date, receivedAt: date, subjectKey, ...payload,
  } as GuestEvent
}

export const demoJourneyEvents: GuestEvent[] = [
  guest("demo-consent-1", "demo-1", "2027-03-10T09:00:00Z", {
    type: "consent_changed", properties: { marketingAllowed: true, serviceAllowed: true, suppressed: false },
  }),
  guest("demo-paid-1", "demo-1", "2027-03-12T09:00:00Z", {
    type: "order_paid", orderKey: "fixture-order-1",
    properties: { visitDate: "2027-03-30", product: "Dagsbillet", qualifyingTicket: true, offerEligible: true },
  }),
  guest("demo-date-1", "demo-1", "2027-03-25T09:00:00Z", {
    type: "visit_date_changed", orderKey: "fixture-order-1", properties: { visitDate: "2027-04-02" },
  }),
  guest("demo-visit-1", "demo-1", "2027-04-02T10:00:00Z", {
    type: "ticket_scanned", orderKey: "fixture-order-1", properties: { verified: true },
  }),
  guest("demo-revoke-1", "demo-1", "2027-04-02T12:00:00Z", {
    type: "consent_changed", properties: { marketingAllowed: false },
  }),
  guest("demo-consent-2", "demo-2", "2027-03-12T09:00:00Z", {
    type: "consent_changed", properties: { marketingAllowed: false, serviceAllowed: true, suppressed: false },
  }),
  guest("demo-paid-2", "demo-2", "2027-03-17T09:00:00Z", {
    type: "order_paid", orderKey: "fixture-order-2", properties: { visitDate: "2027-03-28", qualifyingTicket: true },
  }),
  guest("demo-refund-2", "demo-2", "2027-03-24T09:00:00Z", {
    type: "order_refunded", orderKey: "fixture-order-2", properties: { full: true },
  }),
  guest("demo-consent-3", "demo-3", "2027-03-15T09:00:00Z", {
    type: "consent_changed", properties: { marketingAllowed: null, serviceAllowed: true, suppressed: false },
  }),
  guest("demo-paid-3", "demo-3", "2027-03-16T09:00:00Z", {
    type: "order_paid", orderKey: "fixture-order-3", properties: { visitDate: null, qualifyingTicket: true },
  }),
  guest("demo-consent-4", "demo-4", "2027-02-15T09:00:00Z", {
    type: "consent_changed", properties: { marketingAllowed: true, suppressed: false },
  }),
  guest("demo-card-4", "demo-4", "2027-02-16T09:00:00Z", {
    type: "membership_started", ticketKey: "fixture-card-4", properties: { validUntil: "2027-04-20" },
  }),
  guest("demo-renew-4", "demo-4", "2027-03-30T09:00:00Z", {
    type: "membership_renewed", ticketKey: "fixture-card-4", properties: { validUntil: "2028-04-20" },
  }),
]
