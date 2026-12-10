import { createHmac } from "node:crypto";
import Decimal from "decimal.js";
import { z } from "zod";
import { SourceError, normalizeDecimal, type SourceGuestEvent } from "./source-contract";

const eventTypes = [
  "order_paid", "order_refunded", "visit_date_changed", "ticket_scanned", "membership_started",
  "membership_renewed", "membership_expired", "consent_changed",
] as const;
const eventTypeSchema = z.enum(eventTypes);
const identifiers = z.string().min(1).max(256);
const productCode = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/);
const amountSchema = z.string().regex(/^\d{1,18}(?:\.\d{1,8})?$/);
const columnName = z.string().min(1).max(100);

export const ticketLogicalColumns = [
  "event_id", "event_type", "occurred_at", "subject_id", "order_id", "ticket_id", "product", "quantity",
  "amount", "currency", "tax_basis", "visit_date", "refund_kind", "scan_kind", "valid_from", "valid_to",
  "consent_channel", "consent_purpose", "consent_state",
] as const;
type TicketColumn = typeof ticketLogicalColumns[number];

export const ticketMappingSchema = z.object({
  source: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
  columns: z.partialRecord(z.enum(ticketLogicalColumns), columnName),
  eventTypes: z.record(z.string().max(100), eventTypeSchema).default({}),
  products: z.record(z.string().max(100), productCode).default({}),
  moneyLocale: z.enum(["decimal_point", "da-DK"]).default("decimal_point"),
  allowCanonicalProducts: z.boolean().default(false),
  allowCanonicalEvents: z.boolean().default(false),
}).superRefine(({ columns }, refine) => {
  for (const column of ["event_id", "event_type", "occurred_at", "subject_id"] as const) {
    if (!columns[column]) refine.addIssue({ code: "custom", path: ["columns", column], message: "Tilknyt en kildekolonne." });
  }
  if (new Set(Object.values(columns)).size !== Object.values(columns).length) {
    refine.addIssue({ code: "custom", path: ["columns"], message: "En kildekolonne må kun bruges én gang." });
  }
});

export type TicketMapping = z.input<typeof ticketMappingSchema>;

const verifiedData = z.object({
  eventId: identifiers,
  eventType: eventTypeSchema,
  occurredAt: z.iso.datetime({ offset: true }),
  subjectId: identifiers,
  orderId: identifiers.optional(),
  ticketId: identifiers.optional(),
  product: productCode.optional(),
  quantity: z.number().int().positive().max(100_000).optional(),
  amount: amountSchema.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  taxBasis: z.enum(["inclusive", "exclusive", "unknown"]).optional(),
  visitDate: z.iso.date().optional(),
  refundKind: z.enum(["full_order", "full_line", "partial"]).optional(),
  scanKind: z.enum(["entry", "reentry"]).optional(),
  validFrom: z.iso.date().optional(),
  validTo: z.iso.date().optional(),
  consentChannel: z.enum(["email", "sms", "ads"]).optional(),
  consentPurpose: z.enum(["service", "marketing", "audience_matching"]).optional(),
  consentState: z.enum(["granted", "denied", "withdrawn", "unknown"]).optional(),
}).superRefine((row, issues) => {
  function require(fields: readonly (keyof typeof row)[]) {
    for (const field of fields) {
      if (row[field] === undefined) issues.addIssue({ code: "custom", path: [field], message: "Feltet mangler til den valgte eventtype." });
    }
  }
  switch (row.eventType) {
    case "order_paid":
      require(["orderId", "amount", "currency", "taxBasis"]);
      break;
    case "order_refunded":
      require(["orderId", "refundKind", "amount", "currency", "taxBasis", ...(row.refundKind === "full_line" ? ["ticketId"] as const : [])]);
      break;
    case "visit_date_changed":
      require(["orderId", "visitDate"]);
      break;
    case "ticket_scanned":
      require(["ticketId", "scanKind"]);
      break;
    case "membership_started":
    case "membership_renewed":
      require(["product", "validFrom", "validTo"]);
      break;
    case "membership_expired":
      require(["product", "validTo"]);
      break;
    case "consent_changed":
      require(["consentChannel", "consentPurpose", "consentState"]);
      break;
  }
  if (row.validFrom && row.validTo && row.validTo < row.validFrom) {
    issues.addIssue({ code: "custom", path: ["validTo"], message: "Slutdato skal være efter startdato." });
  }
});

const defaultColumns = Object.fromEntries(ticketLogicalColumns.map((key) => [key, key]));
export const sampleTicketMapping: TicketMapping = {
  source: "ticket_export",
  columns: defaultColumns,
  allowCanonicalProducts: true,
  allowCanonicalEvents: true,
};
export const TICKET_IMPORT_TEMPLATE = [
  ticketLogicalColumns.join(";"),
  "evt-1;order_paid;2027-03-27T12:00:00+01:00;buyer-001;order-001;ticket-001;dagsbillet;1;500.00;DKK;inclusive;2027-03-31;;;;;;;",
  "evt-2;order_refunded;2027-03-28T12:00:00+02:00;buyer-001;order-001;ticket-001;dagsbillet;1;200.00;DKK;inclusive;;partial;;;;;;",
  "evt-3;visit_date_changed;2027-03-29T12:00:00+02:00;buyer-001;order-001;ticket-001;;;;;;2027-04-01;;;;;;;",
].join("\n");

interface TicketIdentityConfig {
  key: string;
  keyVersion: string;
  receivedAt: string;
}
interface RejectedRow {
  row: number;
  errors: Array<{ field: string; message: string }>;
}

function amountText(raw: string | undefined, locale: TicketMapping["moneyLocale"]) {
  if (raw === undefined) return undefined;
  return locale === "da-DK" && /^\d{1,3}(?:\.\d{3})*(?:,\d{1,8})?$|^\d+(?:,\d{1,8})?$/.test(raw)
    ? raw.replace(/\./g, "").replace(",", ".")
    : locale === "da-DK" ? "invalid" : raw;
}

function pseudonym(input: string, kind: string, source: string, config: TicketIdentityConfig) {
  const digest = createHmac("sha256", config.key)
    .update(JSON.stringify([config.keyVersion, source, kind, input]))
    .digest("base64url");
  return `${config.keyVersion}:${digest}`;
}

export function previewTicketEvents(
  rows: unknown[],
  inputMapping: unknown,
  identity: TicketIdentityConfig,
) {
  if (rows.length > 100_000) throw new SourceError("upload_limit", "Billetimporten er begrænset til 100.000 rækker.", 413);
  if (Buffer.byteLength(identity.key) < 32 || !/^[a-z0-9._-]{1,32}$/i.test(identity.keyVersion)) {
    throw new SourceError("source_not_configured", "Angiv versioneret HMAC-nøgle på mindst 32 byte til billetimport.", 409);
  }
  const mapping = ticketMappingSchema.parse(inputMapping);
  const events: SourceGuestEvent[] = [];
  const rejected: RejectedRow[] = [];
  const rowNumbers: number[] = [];
  const identifiers = new Set<string>();
  for (const [index, raw] of rows.entries()) {
    const rowNumber = index + 1;
    const cells = z.record(z.string(), z.unknown()).safeParse(raw);
    if (!cells.success) {
      rejected.push({ row: rowNumber, errors: [{ field: "row", message: "Rækken har ingen navngivne kolonner." }] });
      continue;
    }
    const field = (key: TicketColumn) => {
      const name = mapping.columns[key];
      const value = name && Object.hasOwn(cells.data, name) ? cells.data[name] : undefined;
      return typeof value === "number" || typeof value === "string" ? (String(value).trim() || undefined) : undefined;
    };
    const product = field("product");
    const eventType = field("event_type");
    const quantity = field("quantity");
    const documentedProduct = product && Object.hasOwn(mapping.products, product) ? mapping.products[product] : undefined;
    const documentedEventType = eventType && Object.hasOwn(mapping.eventTypes, eventType) ? mapping.eventTypes[eventType] : mapping.allowCanonicalEvents ? eventType : undefined;
    const result = verifiedData.safeParse({
      eventId: field("event_id"), eventType: documentedEventType, occurredAt: field("occurred_at"),
      subjectId: field("subject_id"), orderId: field("order_id"), ticketId: field("ticket_id"),
      product: product ? documentedProduct ?? (mapping.allowCanonicalProducts ? product : "unknown") : undefined,
      quantity: quantity ? (/^\d+$/.test(quantity) ? Number(quantity) : NaN) : undefined,
      amount: amountText(field("amount"), mapping.moneyLocale), currency: field("currency"),
      taxBasis: field("tax_basis"), visitDate: field("visit_date"), refundKind: field("refund_kind"),
      scanKind: field("scan_kind"), validFrom: field("valid_from"), validTo: field("valid_to"),
      consentChannel: field("consent_channel"), consentPurpose: field("consent_purpose"), consentState: field("consent_state"),
    });
    if (!result.success) {
      rejected.push({
        row: rowNumber,
        errors: result.error.issues.map(({ path }) => ({
          field: String(path[0] ?? "row"), message: "Kontrollér format og dokumenteret kildeværdi.",
        })),
      });
      continue;
    }
    const data = result.data;
    const sourceEventId = pseudonym(data.eventId, "event", mapping.source, identity);
    if (identifiers.has(sourceEventId)) {
      rejected.push({ row: rowNumber, errors: [{ field: "event_id", message: "Event-id forekommer flere gange i importen." }] });
      continue;
    }
    identifiers.add(sourceEventId);
    const properties: SourceGuestEvent["properties"] = { identityKeyVersion: identity.keyVersion };
    for (const key of [
      "product", "quantity", "amount", "currency", "taxBasis", "visitDate", "refundKind", "scanKind",
      "validFrom", "validTo", "consentChannel", "consentPurpose", "consentState",
    ] as const) {
      const value = data[key];
      if (value !== undefined) properties[key] = value;
    }
    events.push({
      eventId: sourceEventId,
      source: mapping.source,
      sourceEventId,
      schemaVersion: "1.0",
      type: data.eventType,
      occurredAt: new Date(data.occurredAt).toISOString(),
      receivedAt: identity.receivedAt,
      subjectKey: pseudonym(data.subjectId, "subject", mapping.source, identity),
      ...(data.orderId ? { orderKey: pseudonym(data.orderId, "order", mapping.source, identity) } : {}),
      ...(data.ticketId ? { ticketKey: pseudonym(data.ticketId, "ticket", mapping.source, identity) } : {}),
      properties,
    });
    rowNumbers.push(rowNumber);
  }
  return { events, rowNumbers, rejected };
}

export function aggregateTicketOrder(order: SourceGuestEvent, refunds: readonly SourceGuestEvent[]) {
  if (order.type !== "order_paid" || !order.orderKey) {
    throw new SourceError("validation_error", "Beregn nettobeløb på en verificeret betalt ordre.");
  }
  const gross = normalizeDecimal(order.properties.amount, "order.amount");
  if (gross === null) return { gross: null, refunds: null, net: null, state: "missing" };
  let refunded = new Decimal(0);
  const seen = new Set<string>();
  for (const row of refunds) {
    if (row.type !== "order_refunded" || row.orderKey !== order.orderKey || row.source !== order.source || seen.has(row.sourceEventId)) continue;
    if (row.properties.currency !== order.properties.currency || row.properties.taxBasis !== order.properties.taxBasis) {
      return { gross, refunds: null, net: null, state: "incompatible_basis" };
    }
    const amount = normalizeDecimal(row.properties.amount, "refund.amount");
    if (amount === null) return { gross, refunds: null, net: null, state: "missing" };
    refunded = refunded.plus(amount);
    seen.add(row.sourceEventId);
  }
  if (refunded.gt(gross)) return { gross, refunds: refunded.toFixed(), net: null, state: "invalid_refund_total" };
  return { gross, refunds: refunded.toFixed(), net: new Decimal(gross).minus(refunded).toFixed(), state: "ok" };
}
