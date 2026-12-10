import { z } from "zod"
import { Amount, amountSchema, dateSchema, DomainError } from "./metrics"

const stableId = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
const adjustmentEntity = z.enum(["actions", "campaigns", "audiences", "seo", "experiments", "journeys"])
const fieldKind = z.enum(["text", "long_text", "integer", "decimal", "currency", "date", "select", "multi_select", "boolean", "url", "relation"])
const timestamp = z.iso.datetime({ offset: true })

export const customFieldSchema = z.object({
  id: stableId,
  entity: adjustmentEntity,
  name: z.string().trim().min(1).max(100),
  type: fieldKind,
  help: z.string().max(500).optional(),
  archivedAt: timestamp.nullable().optional(),
  required: z.boolean().optional(),
  min: amountSchema.optional(),
  max: amountSchema.optional(),
  maxLength: z.number().int().positive().max(10000).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  options: z.array(z.object({ id: stableId, label: z.string().trim().min(1).max(100) })).min(1).max(100).optional(),
  relationKind: stableId.optional(),
  defaultValue: z.unknown().optional(),
}).superRefine((field, ctx) => {
  if ((field.type === "select" || field.type === "multi_select") && !field.options?.length) {
    ctx.addIssue({ code: "custom", path: ["options"], message: "Vælg mindst én valgmulighed." })
  }
  if (field.options && new Set(field.options.map((option) => option.id)).size !== field.options.length) {
    ctx.addIssue({ code: "custom", path: ["options"], message: "Valgmuligheder skal have entydige id'er." })
  }
  if (field.min !== undefined && field.max !== undefined && new Amount(field.min).gt(field.max)) {
    ctx.addIssue({ code: "custom", path: ["max"], message: "Maksimum skal være mindst lig minimum." })
  }
  if (field.type === "relation" && !field.relationKind) {
    ctx.addIssue({ code: "custom", path: ["relationKind"], message: "Vælg objekttype for relationen." })
  }
  if (field.type === "currency" && !field.currency) {
    ctx.addIssue({ code: "custom", path: ["currency"], message: "Angiv valuta." })
  }
})
export type CustomField = z.infer<typeof customFieldSchema>
type FieldValue = string | number | boolean | string[] | { id: string; kind: string } | { amount: string; currency: string } | null

function invalid(name: string, expected: string): never {
  throw new DomainError("validation_error", `${name} kræver ${expected}.`)
}

function numerical(field: CustomField, value: unknown) {
  const checked = amountSchema.safeParse(value)
  if (!checked.success) invalid(field.name, "en gyldig talværdi")
  const number = new Amount(checked.data)
  if (field.min !== undefined && number.lt(field.min)) invalid(field.name, `en værdi på mindst ${field.min}`)
  if (field.max !== undefined && number.gt(field.max)) invalid(field.name, `en værdi på højst ${field.max}`)
  return number
}

function fieldValue(field: CustomField, value: unknown, relationExists?: (kind: string, id: string) => boolean): FieldValue {
  if (value === "" || value === undefined || value === null) {
    if (field.required) invalid(field.name, "en værdi")
    return null
  }
  switch (field.type) {
    case "text":
    case "long_text": {
      const limit = field.maxLength ?? (field.type === "text" ? 250 : 5000)
      if (typeof value !== "string" || value.length > limit) invalid(field.name, `tekst på højst ${limit} tegn`)
      return value
    }
    case "integer": {
      const number = numerical(field, value)
      if (!number.isInteger() || number.abs().gt(Number.MAX_SAFE_INTEGER)) invalid(field.name, "et gyldigt heltal")
      return number.toNumber()
    }
    case "decimal": return numerical(field, value).toString()
    case "currency": {
      const amount = typeof value === "object" && "amount" in value ? value.amount : value
      const currency = typeof value === "object" && "currency" in value ? value.currency : field.currency!
      if (currency !== field.currency) invalid(field.name, `beløb i ${field.currency}`)
      return { amount: numerical(field, amount).toString(), currency: field.currency! }
    }
    case "date": {
      const date = dateSchema.safeParse(value)
      if (!date.success) invalid(field.name, "en gyldig ISO-dato")
      return date.data
    }
    case "boolean":
      if (typeof value !== "boolean") invalid(field.name, "ja eller nej")
      return value
    case "select":
      if (typeof value !== "string" || !field.options?.some((option) => option.id === value)) {
        invalid(field.name, "et valg fra listen")
      }
      return value
    case "multi_select":
      if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && field.options?.some((option) => option.id === id))
        || (field.required && !value.length)) {
        invalid(field.name, "gyldige valg fra listen")
      }
      return [...new Set(value)] as string[]
    case "url": {
      const url = typeof value === "string" ? URL.parse(value) : null
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) invalid(field.name, "en gyldig HTTP- eller HTTPS-adresse")
      return url.toString()
    }
    case "relation": {
      const relation = typeof value === "string" ? { id: value, kind: field.relationKind } : value
      const result = z.object({ id: stableId, kind: stableId }).safeParse(relation)
      if (!result.success || result.data.kind !== field.relationKind
        || (relationExists && !relationExists(result.data.kind, result.data.id))) {
        invalid(field.name, "en reference til et eksisterende objekt af den valgte type")
      }
      return result.data
    }
  }
}

export function validateCustomValues(
  fieldDefinitions: CustomField[],
  input: Record<string, unknown>,
  options: { existing?: Record<string, unknown>; relationExists?: (kind: string, id: string) => boolean } = {},
) {
  const fields = fieldDefinitions.map((field) => customFieldSchema.parse(field))
  if (new Set(fields.map((field) => field.id)).size !== fields.length) {
    throw new DomainError("validation_error", "Brugerdefinerede felt-id'er skal være entydige.")
  }
  const values: Record<string, FieldValue | unknown> = Object.fromEntries(Object.entries(options.existing ?? {}))
  const errors = new Map<string, string>()
  for (const field of fields) {
    const provided = Object.hasOwn(input, field.id)
    if (field.archivedAt) {
      if (provided && JSON.stringify(values[field.id]) !== JSON.stringify(input[field.id])) {
        errors.set(field.id, "Feltet er arkiveret og kan ikke ændres.")
      }
      continue
    }
    try {
      const candidate = provided ? input[field.id] : Object.hasOwn(values, field.id) ? values[field.id] : field.defaultValue
      Object.defineProperty(values, field.id, { value: fieldValue(field, candidate, options.relationExists),
        writable: true, enumerable: true, configurable: true })
    } catch (error) {
      errors.set(field.id, error instanceof DomainError ? error.message : "Værdien kunne ikke valideres.")
    }
  }
  for (const id of Object.keys(input)) {
    if (!fields.some((field) => field.id === id)) errors.set(id, "Feltet findes ikke.")
  }
  return { valid: errors.size === 0, values, errors: Object.fromEntries(errors) }
}

function migratedValue(field: CustomField, value: unknown) {
  if (typeof value === "string" && (field.type === "decimal" || field.type === "integer" || field.type === "currency")) {
    return value.trim().replace(/^(?<whole>-?\d+),(?<decimal>\d+)$/, "$<whole>.$<decimal>")
  }
  if (typeof value === "number" && (field.type === "text" || field.type === "long_text")) return String(value)
  return value
}

export function previewFieldMigration(
  previous: CustomField,
  definition: CustomField,
  records: { id: string; value: unknown }[],
  relationExists?: (kind: string, id: string) => boolean,
) {
  const original = customFieldSchema.parse(previous)
  const next = customFieldSchema.parse(definition)
  if (next.id !== original.id || next.entity !== original.entity) {
    throw new DomainError("validation_error", "Feltets id og objekttype kan ikke ændres.")
  }
  const rows = records.map((record) => {
    try {
      if (record.value != null && original.type === "currency" && next.type === "currency"
        && original.currency !== next.currency) invalid(next.name, "en særskilt dokumenteret valutaomregning")
      if (record.value != null && original.type === "currency" && next.type !== "currency") {
        invalid(next.name, "en værditype der kan bevare den eksisterende valuta")
      }
      const migrated = fieldValue(next, migratedValue(next, record.value), relationExists)
      return { id: record.id, before: record.value, after: migrated, error: null }
    } catch (error) {
      return { id: record.id, before: record.value, after: null,
        error: error instanceof DomainError ? error.message : "Værdien kunne ikke konverteres." }
    }
  })
  return { fieldId: next.id, rows, valid: rows.every((row) => row.error === null), failures: rows.filter((row) => row.error).length }
}

export function customFieldDependencies(fieldId: string, rules: { id: string; active: boolean; fields: string[]; name: string }[]) {
  return rules.filter((rule) => rule.fields.includes(fieldId)).map(({ id, name, active }) => ({ id, name, active }))
}

export const layoutSchema = z.object({
  name: z.string().trim().min(1).max(100),
  density: z.enum(["comfortable", "compact"]).optional(),
  theme: z.enum(["light", "dark", "system"]).optional(),
  widgets: z.array(z.object({
    id: stableId,
    size: z.enum(["small", "medium", "wide"]),
    hidden: z.boolean(),
  })).max(30),
}).refine((layout) => new Set(layout.widgets.map((widget) => widget.id)).size === layout.widgets.length, {
  path: ["widgets"],
  message: "Widgets skal have entydige id'er.",
})

const routes = [
  "/overview", "/actions", "/budget", "/audiences", "/campaigns", "/funnel", "/seo", "/keywords", "/journeys",
  "/assistant", "/reports", "/connections", "/settings",
] as const
export const savedViewSchema = z.object({
  name: z.string().trim().min(1).max(120),
  route: z.enum(routes),
  filters: z.object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    comparison: z.enum(["previous", "last_year", "manual"]).optional(),
    comparisonFrom: dateSchema.optional(),
    comparisonTo: dateSchema.optional(),
    product: z.string().max(100).optional(),
    market: z.string().max(100).optional(),
    channel: z.string().max(100).optional(),
  }),
  columns: z.array(stableId).max(60).optional(),
  sort: z.array(z.object({ id: stableId, desc: z.boolean() })).max(10).optional(),
  layoutId: stableId.optional(),
}).superRefine(({ filters }, ctx) => {
  if (filters.from && filters.to && filters.from > filters.to) {
    ctx.addIssue({ code: "custom", path: ["filters", "to"], message: "Slutdato skal ligge efter startdato." })
  }
  if (filters.comparison === "manual" && (!filters.comparisonFrom || !filters.comparisonTo || filters.comparisonFrom > filters.comparisonTo)) {
    ctx.addIssue({ code: "custom", path: ["filters", "comparisonTo"], message: "Sammenligningsperioden skal angives med gyldig start- og slutdato." })
  }
})
