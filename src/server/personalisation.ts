import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { connection } from "../db/client"
import { readMode } from "../db/config"
import { records, versions } from "../db/schema"
import {
  archiveInTransaction,
  createInTransaction,
  fingerprint,
  getInTransaction,
  patchInTransaction,
  restoreInTransaction,
  stableJson,
  withIdempotency,
  type CreateOptions,
  type RecordData,
  type Transaction,
} from "../db/store"
import { budgetForecastSchema, budgetScopeSchema, validateBudgetHierarchy } from "../domain/budget"
import { campaignDefaultsSchema } from "../domain/campaigns"
import { actionSettingsSchema } from "../domain/actions"
import { parseFormula } from "../domain/formula"
import { overviewMetricKeys } from "../domain/overview"
import { funnelRoleSchema, readClassification } from "../domain/funnel"
import { Amount, amountSchema } from "../domain/metrics"
import { customFieldSchema, previewFieldMigration, validateCustomValues, type CustomField } from "../domain/personal"
import { publicationChannelSchema, publicationPolicies, publicationPolicySchema, seoDeadlineSchema } from "../domain/seo"
import { AppError, checkedObject, isoDay, scopeSchema, type Fields } from "./contracts"

const id = z.uuid()
const name = z.string().trim().min(1).max(160)
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/)
const preferenceName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
const route = z.enum(["overview", "actions", "budget", "audiences", "campaigns", "funnel", "seo", "keywords", "journeys",
  "assistant", "reports", "connections", "settings"])
const categories = z.enum(["product", "market", "channel", "funnel"])
const customKinds = {
  action: "actions", campaign: "campaigns", audience: "audiences", seo_plan: "seo", experiment: "experiments", journey: "journeys",
} as const
type CustomKind = keyof typeof customKinds

const kindAliases: Record<string, CustomKind> = {
  action: "action", actions: "action", campaign: "campaign", campaigns: "campaign",
  audience: "audience", audiences: "audience", seo: "seo_plan", seo_plan: "seo_plan", publication_plan: "seo_plan",
  experiment: "experiment", experiments: "experiment", journey: "journey", journeys: "journey",
}
const fieldAliases: Record<string, string> = { textarea: "long_text", choice: "select", multiselect: "multi_select" }
const recordKinds = ["action", "campaign", "audience", "seo_plan", "experiment", "journey", "budget", "scenario", "model", "report", "setting", "connection"] as const
const recordKindSchema = z.enum(recordKinds)
const actionRules = z.enum(["budget_overrun", "unclassified_spend", "seo_deadline", "source_quality", "audience_unknown",
  "journey_delivery"])
const target = z.object({ minimum: z.number().min(0).max(100), maximum: z.number().min(0).max(100) })
  .refine((range) => range.minimum <= range.maximum, "Maksimum skal mindst svare til minimum.")
const thresholds = z.object({
  absoluteBudgetOverrun: amountSchema.refine((value) => new Amount(value).gte(0)).optional(), relativeBudgetOverrun: z.number().min(0).max(50).optional(),
  unknownAudienceFraction: z.number().min(0).max(1).optional(),
})
const orderedColumns = (columns: readonly [string, ...string[]]) => z.object({
  columns: z.array(z.enum(columns)).min(1).max(columns.length)
    .refine((items) => new Set(items).size === items.length, "En kolonne må kun placeres én gang."),
})
const settingShapes = {
  layout: z.object({
    route,
    active: z.boolean().optional(),
    widgets: z.array(z.object({
      id: identifier, label: name.optional(), visible: z.boolean(),
      size: z.enum(["narrow", "half", "wide", "full", "small", "medium"]),
    })).max(30).refine((widgets) => new Set(widgets.map((widget) => widget.id)).size === widgets.length, "Hvert kort må kun vælges én gang."),
    metrics: z.array(z.enum(overviewMetricKeys)).min(1).max(overviewMetricKeys.length)
      .refine((items) => new Set(items).size === items.length, "Hver måling må kun vælges én gang."),
  }),
  table_view: z.object({
    route,
    columns: z.record(identifier, z.boolean()),
    columnOrder: z.array(identifier).max(50).refine((items) => new Set(items).size === items.length, "En kolonne må kun placeres én gang.").optional(),
    sorting: z.array(z.object({ id: identifier, desc: z.boolean() })).max(20),
    filters: scopeSchema.optional(),
  }),
  campaign_view: orderedColumns(["results", "roas", "purchases", "webRevenue", "clicks", "impressions", "spend", "status", "purpose", "location", "follow"]),
  economy_view: orderedColumns(["roas", "conversions", "spend", "attribution", "clicks", "impressions", "ctr", "cpc"]),
  view: z.object({
    route,
    filters: scopeSchema,
    layoutId: id.nullish(),
  }),
  comparison_period: z.object({
    filters: z.object({ from: isoDay, to: isoDay }),
  }),
  daily_note: z.object({
    date: isoDay,
    note: z.string().trim().min(1).max(10000),
    relatedId: id.nullish(),
  }),
  category: z.object({
    dimension: categories,
    value: z.string().trim().min(1).max(100),
    description: z.string().max(500).optional(),
  }),
  rule: z.object({
    rule: actionRules,
    active: z.boolean().default(true),
    severity: z.enum(["attention", "critical", "info"]).default("attention"),
    thresholds: thresholds.optional(),
    fieldIds: z.array(identifier).max(30).optional(),
    description: z.string().max(2000).optional(),
  }),
  alert: z.object({
    metric: z.enum(["revenue", "orders", "spend", "clicks", "impressions", "cpa", "mer", "ctr"]),
    basis: z.enum(["normal", "last_week", "today_so_far", "value"]),
    condition: z.enum(["above", "below"]),
    threshold: z.number().min(0).max(1_000_000_000),
    severity: z.enum(["attention", "critical", "info"]).default("attention"),
    active: z.boolean().default(true),
    description: z.string().max(2000).optional(),
  }),
  action_policy: actionSettingsSchema,
  campaign_template: z.object({ defaults: campaignDefaultsSchema }),
  campaign_account: z.object({ accountKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), accountId: z.string().trim().min(1).max(80) }),
  budget_policy: z.object({ minCompleteDays: z.number().int().min(0).max(3660) }),
  funnel_targets: z.object({ targets: z.partialRecord(funnelRoleSchema, target), market: name.optional() }),
  seo_policy: z.object({ channel: publicationChannelSchema, policy: publicationPolicySchema }),
  ai: z.object({
    provider: z.enum(["none", "openai", "anthropic"]),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,150}$/).nullish(),
    instructions: z.string().max(1500).optional(),
    responseLength: z.enum(["short", "long", "kort", "uddybende"]).optional(),
    maxInputTokens: z.number().int().min(1000).max(40000).optional(),
    maxOutputTokens: z.number().int().min(100).max(4000).optional(),
    timeoutMs: z.number().int().min(1000).max(60000).optional(),
    dailyTokenLimit: z.number().int().positive().max(50_000_000).optional(),
    monthlyTokenLimit: z.number().int().positive().max(500_000_000).optional(),
    dailyUsdLimit: z.number().min(0).max(10000).optional(),
    monthlyUsdLimit: z.number().min(0).max(100000).optional(),
    storeConversations: z.boolean().optional(),
  }),
  preferences: z.object({ theme: z.enum(["light", "dark", "system"]).optional(), density: z.enum(["comfortable", "compact"]).optional() }),
  formula: z.object({ expression: z.string().max(2000).min(1) }),
} satisfies Record<string, z.ZodType>

function object(input: unknown): Fields {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Fields : {}
}

function customKind(value: unknown): CustomKind | undefined {
  return typeof value === "string" && Object.hasOwn(kindAliases, value) ? kindAliases[value] : undefined
}

function take(value: unknown) {
  return Object.fromEntries(Object.entries(object(value)).filter(([, entry]) => entry !== "" && entry !== undefined))
}

function knownRoute(value: unknown) {
  return typeof value === "string" ? value.replace(/^\//, "") : value
}

function scopeInvariant(value: unknown) {
  const filters = take(value)
  const from = filters.from
  const to = filters.to
  const compareFrom = filters.compareFrom
  const compareTo = filters.compareTo
  if (typeof from === "string" && typeof to === "string" && from > to) {
    throw new AppError("validation_error", "Slutdato skal være på eller efter startdatoen.")
  }
  if (Boolean(compareTo) !== Boolean(compareFrom) || typeof compareFrom === "string" && typeof compareTo === "string" && compareFrom > compareTo) {
    throw new AppError("validation_error", "Sammenligningen kræver gyldige start- og slutdatoer.")
  }
  return filters
}

function slug(value: string) {
  return value.toLocaleLowerCase("da-DK").replaceAll("æ", "ae").replaceAll("ø", "oe").replaceAll("å", "aa")
    .normalize("NFKD").replace(/[^a-z0-9 _-]/g, "").trim().replace(/ +/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 70)
}

function definition(input: Fields, previous?: Fields, archivedAt?: string | null): { record: Fields; field: CustomField; entityType: CustomKind } {
  const entityType = customKind(input.entityType ?? input.entity)
  if (!entityType) throw new AppError("validation_error", "Vælg en kendt objekttype for det brugerdefinerede felt.")
  const declaredType = typeof (input.type ?? input.dataType) === "string" ? String(input.type ?? input.dataType) : ""
  const type = Object.hasOwn(fieldAliases, declaredType) ? fieldAliases[declaredType] : declaredType
  const provided = take(input)
  const fieldId = identifier.parse(provided.fieldId ?? provided.key ?? previous?.fieldId ?? slug(name.parse(input.name)))
  if (/^(?:constructor|prototype|password|secret|apikey|authorization|phone_number|raw_email)$/i.test(fieldId)) {
    throw new AppError("validation_error", "Vælg et andet stabilt id.")
  }
  if (previous && (fieldId !== previous.fieldId || entityType !== customKind(previous.entityType ?? previous.entity))) {
    throw new AppError("validation_error", "Feltets stabile id og objekttype kan ikke ændres.")
  }

  const entries = typeof input.options === "string" ? input.options.split(/[,\n]/).filter((item) => item.trim()) : input.options
  const options = Array.isArray(entries) ? entries.map((entry) => {
    const item = object(entry)
    const label = name.parse(typeof entry === "string" ? entry : item.label ?? item.value ?? item.id)
    const choice = identifier.parse(typeof entry === "string" ? slug(entry) : item.id ?? item.value ?? slug(label))
    return { id: choice, label }
  }) : undefined
  const validators = ["min", "max", "maxLength", "currency", "relationKind"]
  const raw = provided.validation === undefined ? provided : checkedObject(provided.validation)
  const validation = Object.fromEntries(validators.map((key) => [key, raw[key]]))
  const relationalKind = validation.relationKind ? customKind(validation.relationKind) ?? recordKindSchema.parse(validation.relationKind) : undefined
  const field = customFieldSchema.parse({
    ...provided, ...validation, id: fieldId, entity: customKinds[entityType], type, options,
    archivedAt: archivedAt ? new Date(archivedAt).toISOString() : null, relationKind: relationalKind,
  })
  const data: Fields = { ...field }
  for (const key of ["id", "entity", "archivedAt", "options"]) delete data[key]
  return {
    field,
    entityType,
    record: {
      ...data,
      kind: "custom_field",
      entityType,
      fieldId,
      ...(validators.some((key) => Object.hasOwn(data, key) && data[key] !== undefined)
        ? { validation: Object.fromEntries(validators.filter((key) => data[key] !== undefined).map((key) => [key, data[key]])) } : {}),
      ...(field.options ? { options: field.options.map(({ id, label }) => ({ value: id, label })) } : {}),
    },
  }
}

async function settings(tx: Transaction, kind: string) {
  return tx.select().from(records).where(and(eq(records.kind, "setting"), eq(records.dataMode, readMode()),
    sql`${records.data}->>'kind' = ${kind}`)).orderBy(asc(records.id))
}

async function referenceExists(tx: Transaction, key: string, kind?: string, includeArchived = false) {
  if (!id.safeParse(key).success) return false
  const [row] = await tx.select({ id: records.id }).from(records).where(and(
    eq(records.id, key),
    eq(records.dataMode, readMode()),
    kind ? eq(records.kind, kind) : undefined,
    includeArchived ? undefined : isNull(records.archivedAt),
  )).limit(1)
  return Boolean(row)
}

function updatesValueContract(before: CustomField, after: CustomField) {
  const contract = (field: CustomField) => ({
    type: field.type, currency: field.currency, relationKind: field.relationKind, required: field.required, min: field.min,
    max: field.max, maxLength: field.maxLength, options: field.options?.map((option) => option.id).sort(),
  })
  return stableJson(contract(before)) !== stableJson(contract(after))
}

async function forKind(tx: Transaction, kind: string) {
  return tx.select().from(records)
    .where(and(eq(records.dataMode, readMode()), eq(records.kind, kind)))
    .orderBy(asc(records.id))
}

async function availableRelations(
  tx: Transaction, definitions: CustomField[], current: Fields, previous: Fields = {},
): Promise<(kind: string, id: string) => boolean> {
  const values = definitions.filter((field) => field.type === "relation").map((field) => {
    const raw = current[field.id] ?? field.defaultValue
    const key = typeof raw === "string" ? raw : object(raw).id
    return { field, key }
  }).filter((item): item is { field: CustomField; key: string } => typeof item.key === "string" && id.safeParse(item.key).success)
  if (!values.length) return () => false
  const refs = await tx.select({ id: records.id, kind: records.kind, archivedAt: records.archivedAt }).from(records).where(and(
    eq(records.dataMode, readMode()),
    inArray(records.id, [...new Set(values.map(({ key }) => key))]),
  ))
  const allowed = new Set<string>()
  for (const { field, key } of values) {
    const existing = refs.find((row) => row.id === key && row.kind === field.relationKind)
    const previousKey = object(previous[field.id]).id
    if (existing && (!existing.archivedAt || key === previousKey)) allowed.add(`${existing.kind}:${key}`)
  }
  return (kind, key) => allowed.has(`${kind}:${key}`)
}

async function validateBudget(tx: Transaction, data: Fields, recordId?: string) {
  const commitments = Array.isArray(data.commitments) ? data.commitments.map((item) => ({
    ...checkedObject(item),
    includedInSpend: object(item).includedInSpend ?? false,
  })) : data.commitments
  const forecast = budgetForecastSchema.parse({ ...data, commitments, spend: null, completeThrough: data.from })
  const scope = budgetScopeSchema.parse(Object.fromEntries(Object.entries(data).filter(([, value]) => value != null)))
  if (forecast.from > forecast.to || Object.keys(forecast.weights ?? {}).some((date) => date < forecast.from || date > forecast.to)) {
    throw new AppError("validation_error", "Dagsvægte skal ligge inden for den valgte budgetperiode.")
  }
  const rows = (await forKind(tx, "budget")).filter((row) => !row.archivedAt && row.id !== recordId)
  validateBudgetHierarchy([
    ...rows.map((row) => ({
      id: row.id, from: String(row.data.from), to: String(row.data.to), amount: String(row.data.budget),
      parentId: typeof row.data.parentId === "string" ? row.data.parentId : null,
      scope: budgetScopeSchema.parse(Object.fromEntries(Object.entries(row.data).filter(([, value]) => value != null))),
    })),
    {
      id: recordId ?? "new-budget", from: forecast.from, to: forecast.to, amount: forecast.budget,
      parentId: typeof data.parentId === "string" ? id.parse(data.parentId) : null, scope,
    },
  ])
  return { ...data, budget: new Amount(forecast.budget).toString(), ...(forecast.commitments ? { commitments: forecast.commitments } : {}) }
}

async function lockPublicationPolicy(tx: Transaction, data: Fields, previous?: Fields) {
  const selected = z.array(publicationChannelSchema).min(1).max(5).parse(data.channels)
  const policySettings = (await settings(tx, "seo_policy")).filter((row) => !row.archivedAt)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const useLatest = data.useLatestPolicies === true
  const previousPolicies = object(previous?.policies)
  const previousChannels = new Set(Array.isArray(previous?.channels) ? previous.channels : [])
  const pinned = Object.fromEntries(selected.map((channel) => {
    if (!useLatest && previousChannels.has(channel)) {
      return [channel, previousPolicies[channel] ?? publicationPolicies[channel]]
    }
    const rule = policySettings.find((row) => row.data.channel === channel)
    return [channel, rule?.data.policy ?? publicationPolicies[channel]]
  }))
  const preview = seoDeadlineSchema.parse({ ...data, channels: selected, policies: pinned })
  const prepared: Fields = { ...data, channels: preview.channels, policies: preview.policies }
  delete prepared.useLatestPolicies
  return prepared
}

async function validateIn(tx: Transaction, kind: string, data: Fields, previous?: Fields, recordId?: string): Promise<Fields> {
  if (kind !== "setting") {
    if (kind === "budget") return validateBudget(tx, data, recordId)
    if (kind === "campaign") readClassification(data, String(data.externalId ?? recordId ?? "new-campaign"))
    if (kind === "seo_plan") data = await lockPublicationPolicy(tx, data, previous)
    const entityType = customKind(kind)
    const supplied = object(data.customFields)
    if (!entityType) {
      if (Object.keys(supplied).length) throw new AppError("validation_error", "Denne registreringstype understøtter ingen brugerdefinerede felter.")
      return data
    }
    const definitions = (await settings(tx, "custom_field")).filter((setting) => customKind(setting.data.entityType ?? setting.data.entity) === entityType)
      .map((entry) => definition(entry.data, undefined, entry.archivedAt).field)
    const existing = object(previous?.customFields)
    const relations = await availableRelations(tx, definitions, { ...existing, ...supplied }, existing)
    const validation = validateCustomValues(definitions, supplied, { existing, relationExists: relations })
    if (!validation.valid) throw new AppError("validation_error", "Kontrollér de brugerdefinerede felter.", 422, false,
      Object.fromEntries(Object.entries(validation.errors).map(([key, message]) => [`customFields.${key}`, [message]])))
    return { ...data, customFields: validation.values }
  }

  const settingKind = preferenceName.parse(data.kind === "custom-field" ? "custom_field" : data.kind)
  const label = name.parse(data.name)
  if (previous && previous.kind !== settingKind) throw new AppError("validation_error", "Indstillingens type kan ikke ændres.")
  if (settingKind === "custom_field") {
    const parsed = definition({ ...data, fieldId: data.fieldId ?? previous?.fieldId }, previous)
    const collision = (await settings(tx, settingKind)).find((entry) => entry.id !== recordId && entry.data.fieldId === parsed.field.id
      && customKind(entry.data.entityType ?? entry.data.entity) === parsed.entityType)
    if (collision) throw new AppError("record_conflict", "Objekttypen har allerede et felt med dette id.", 409)
    if (parsed.field.defaultValue !== undefined) {
      const refs = await availableRelations(tx, [parsed.field], {})
      const result = validateCustomValues([parsed.field], {}, { relationExists: refs })
      if (!result.valid) throw new AppError("validation_error", result.errors[parsed.field.id])
    }
    if (previous && updatesValueContract(definition(previous).field, parsed.field)) {
      const affected = (await forKind(tx, parsed.entityType)).some((row) => Object.hasOwn(object(row.data.customFields), parsed.field.id))
      if (affected) throw new AppError("field_migration_required", "Forhåndsvis værdierne, før du ændrer feltets datatype eller validering.", 409)
    }
    return parsed.record
  }

  if (!Object.hasOwn(settingShapes, settingKind)) throw new AppError("validation_error", "Indstillingstypen er ikke understøttet.")
  const shape = settingShapes[settingKind as keyof typeof settingShapes]
  const prepared = { ...take(data) }
  if (["layout", "table_view", "view"].includes(settingKind)) {
    prepared.route = knownRoute(data.route)
    if (data.filters !== undefined || data.scope !== undefined) prepared.filters = scopeInvariant(data.filters ?? data.scope)
  }
  if (settingKind === "comparison_period") prepared.filters = scopeInvariant(data.filters ?? data.scope ?? data)
  if (settingKind === "daily_note") prepared.note = data.note ?? data.text
  if (settingKind === "category") prepared.value = data.value ?? previous?.value ?? slug(label)
  if (settingKind === "rule") {
    prepared.rule = data.rule ?? data.ruleId ?? data.key
    if (data.fieldIds === undefined && Array.isArray(data.fields)) prepared.fieldIds = data.fields
  }
  if (settingKind === "ai") {
    if (data.responseLength === "kort") prepared.responseLength = "short"
    if (data.responseLength === "uddybende") prepared.responseLength = "long"
  }
  const validated = checkedObject(shape.parse(prepared))
  if (settingKind === "seo_policy") {
    const policy = publicationPolicySchema.parse(validated.policy)
    const last = (await settings(tx, settingKind)).filter((entry) => entry.data.channel === validated.channel)
      .map((entry) => publicationPolicySchema.safeParse(entry.data.policy))
      .flatMap((result) => result.success ? [result.data.version] : [])
    const current = previous ? publicationPolicySchema.safeParse(previous.policy) : null
    const previousVersion = Math.max(1, ...last)
    const isEdited = !(current?.success && stableJson({ ...current.data, version: 0 }) === stableJson({ ...policy, version: 0 }))
    validated.policy = { ...policy, version: isEdited ? previousVersion + 1 : current?.data?.version ?? previousVersion }
  }
  if (settingKind === "formula") {
    parseFormula(String(validated.expression))
    validated.formulaVersion = 1
  }
  if (settingKind === "daily_note" && typeof validated.relatedId === "string" && !await referenceExists(tx, validated.relatedId, undefined, true)) {
    throw new AppError("not_found", "Den relaterede registrering findes ikke.", 404)
  }
  if (settingKind === "view" && typeof validated.layoutId === "string") {
    const layout = await getInTransaction(tx, "setting", validated.layoutId)
    if (!layout || layout.archivedAt || layout.data.kind !== "layout") throw new AppError("not_found", "Det valgte layout findes ikke.", 404)
  }
  if (settingKind === "category") {
    if (previous && (previous.value !== validated.value || previous.dimension !== validated.dimension)) {
      throw new AppError("validation_error", "Kategoriens stabile værdi og dimension kan ikke ændres. Redigér navnet for at omdøbe den.")
    }
    const collision = (await settings(tx, settingKind)).find((entry) => entry.id !== recordId
      && entry.data.dimension === validated.dimension && entry.data.value === validated.value)
    if (collision) throw new AppError("record_conflict", "Dimensionen har allerede en kategori med denne værdi.", 409)
  }
  if (settingKind === "campaign_account") {
    const collision = (await settings(tx, settingKind)).find(entry=>entry.id!==recordId
      && (entry.data.accountKey===validated.accountKey || entry.data.accountId===validated.accountId))
    if (collision) throw new AppError("record_conflict","Google-kontoen er allerede opsat. Redigér den eksisterende konto.",409)
  }
  if (settingKind === "rule" && validated.active !== false && Array.isArray(validated.fieldIds)) {
    const fields = await settings(tx, "custom_field")
    if (validated.fieldIds.some((key) => !fields.some((field) => field.data.fieldId === key && !field.archivedAt))) {
      throw new AppError("validation_error", "Reglen refererer til et ukendt eller arkiveret felt.")
    }
  }
  return { ...validated, name: label, kind: settingKind }
}

async function lockPersonalisation(tx: Transaction) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`growth:personalisation:${readMode()}`}, 0))`)
}

export async function validatePersonalRecord(kind: string, data: Fields, previous?: Fields): Promise<Fields> {
  const { db } = await connection()
  return db.transaction((tx) => validateIn(tx, kind, data, previous))
}

export async function createPersonalRecord(kind: string, data: Fields, options: CreateOptions = {}) {
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await lockPersonalisation(tx)
    return withIdempotency(tx, `personal:create:${kind}`, options.key, { id: options.id, data }, async () => {
      const valid = await validateIn(tx, kind, data)
      return createInTransaction(tx, kind, valid, { id: options.id, actor: options.actor })
    })
  })
}

export async function patchPersonalRecord(
  kind: string, recordId: string, version: number, data: Fields, options: { key?: string; actor?: string } = {},
) {
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await lockPersonalisation(tx)
    return withIdempotency(tx, `personal:patch:${kind}:${recordId}`, options.key, { version, data }, async () => {
      const current = await getInTransaction(tx, kind, recordId, { lock: true })
      if (!current) throw new AppError("not_found", "Registreringen findes ikke.", 404)
      if (current.version !== version) throw new AppError("version_conflict", "En nyere version er gemt.", 409, false,
        { version: [String(current.version)] })
      const valid = await validateIn(tx, kind, { ...current.data, ...data }, current.data, recordId)
      return patchInTransaction(tx, kind, recordId, version, valid, { actor: options.actor, replaceData: true })
    })
  })
}

function migrateShape(input: Fields, setting: RecordData) {
  const body = z.object({
    version: z.number().int().positive().default(setting.version), target: z.record(z.string(), z.unknown()),
    previewToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    token: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).parse(input)
  if (setting.kind !== "setting" || setting.data.kind !== "custom_field" || setting.archivedAt) {
    throw new AppError("validation_error", "Vælg et aktivt brugerdefineret felt.")
  }
  return body
}

async function migrationState(tx: Transaction, setting: RecordData, input: ReturnType<typeof migrateShape>) {
  if (input.version !== setting.version) throw new AppError("version_conflict", "Feltets version er ændret. Hent en ny forhåndsvisning.", 409)
  const initial = definition(setting.data)
  const candidate = { ...setting.data, ...input.target }
  if (candidate.type !== initial.field.type) {
    for (const key of ["options", "currency", "relationKind", "defaultValue", "min", "max", "maxLength", "validation"]) {
      if (!Object.hasOwn(input.target, key)) delete candidate[key]
    }
  }
  const next = definition(candidate, setting.data)
  if (next.field.defaultValue !== undefined) {
    const reference = await availableRelations(tx, [next.field], {})
    const check = validateCustomValues([next.field], {}, { relationExists: reference })
    if (!check.valid) throw new AppError("validation_error", check.errors[next.field.id])
  }
  const rows = (await forKind(tx, initial.entityType)).filter((entry) => {
    return Object.hasOwn(object(entry.data.customFields), initial.field.id) || next.field.required
  })
  const current = rows.map((entry) => ({
    id: entry.id,
    value: object(entry.data.customFields)[initial.field.id] ?? next.field.defaultValue ?? null,
  }))
  const acceptable = new Set<string>()
  if (next.field.relationKind) {
    const relationKind = next.field.relationKind
    const keys = [...new Set(current.map(({ value }) => typeof value === "string" ? value : object(value).id)
      .filter((key): key is string => typeof key === "string" && id.safeParse(key).success))]
    if (keys.length) {
      const refs = await tx.select({ id: records.id }).from(records).where(and(eq(records.dataMode, readMode()),
        eq(records.kind, relationKind), isNull(records.archivedAt), inArray(records.id, keys)))
      for (const ref of refs) acceptable.add(ref.id)
    }
  }
  const preview = previewFieldMigration(initial.field, next.field, current,
    (kind, id) => kind === next.field.relationKind && acceptable.has(id))
  const token = fingerprint({ setting: setting.id, version: setting.version, candidate: next.record,
    rows: rows.map((row) => [row.id, row.version]) })
  return { before: initial, next, currentRows: rows, preview, token }
}

export async function previewCustomFieldMigration(setting: RecordData, input: Fields) {
  const parsed = migrateShape(input, setting)
  const { db } = await connection()
  return db.transaction(async (tx) => {
    const current = await getInTransaction(tx, "setting", setting.id)
    if (!current) throw new AppError("not_found", "Feltet findes ikke.", 404)
    const state = await migrationState(tx, current, parsed)
    return { ...state.preview, token: state.token, previewToken: state.token, version: current.version,
      target: state.next.record, archivedRows: state.currentRows.filter((row) => row.archivedAt).length }
  })
}

export async function commitCustomFieldMigration(setting: RecordData, input: Fields, key?: string) {
  const parsed = migrateShape(input, setting)
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await lockPersonalisation(tx)
    return withIdempotency(tx, `custom-field-migration:${setting.id}`, key, input, async () => {
      const current = await getInTransaction(tx, "setting", setting.id, { lock: true })
      if (!current) throw new AppError("not_found", "Feltet findes ikke.", 404)
      const state = await migrationState(tx, current, parsed)
      if ((parsed.previewToken ?? parsed.token) !== state.token) {
        throw new AppError("preview_conflict", "Forhåndsvisningen mangler eller datagrundlaget er ændret. Generér en ny forhåndsvisning.", 409)
      }
      if (!state.preview.valid) throw new AppError("migration_blocked", "Ret de viste værdier før migrering. Alle oprindelige værdier er bevaret.", 409)
      for (const [index, row] of state.currentRows.entries()) {
        const value = state.preview.rows[index]
        const customFields = { ...object(row.data.customFields), [state.before.field.id]: value.after }
        await patchInTransaction(tx, row.kind, row.id, row.version, { customFields }, { actor: "owner:field-migration", allowArchived: true })
      }
      const updated = await patchInTransaction(tx, "setting", current.id, current.version, state.next.record, { actor: "owner:field-migration", replaceData: true })
      return { setting: updated, record: updated, updatedRows: state.currentRows.length, previewToken: state.token }
    })
  })
}

async function checkArchive(tx: Transaction, kind: string, record: RecordData) {
  if (kind === "budget") {
    const children = (await forKind(tx, "budget")).filter((row) => !row.archivedAt && row.data.parentId === record.id)
    if (children.length) throw new AppError("referenced_budget", "Flyt eller arkivér de aktive underbudgetter før hovedbudgettet.",
      409, false, { children: children.map((row) => ({ id: row.id, name: row.data.name })) })
  }
  if (kind !== "setting" || record.data.kind !== "custom_field") return
  const fieldId = record.data.fieldId
  const rules = await settings(tx, "rule")
  const referenced = rules.filter((rule) => !rule.archivedAt && rule.data.active !== false
    && Array.isArray(rule.data.fieldIds) && rule.data.fieldIds.includes(fieldId))
  if (referenced.length) {
    throw new AppError("referenced_field", "Feltet bruges i aktive regler. Deaktivér reglerne, eller fjern deres reference, før du arkiverer feltet.",
      409, false, { rules: referenced.map((item) => ({ id: item.id, name: item.data.name })) })
  }
}

export async function guardArchive(kind: string, record: RecordData) {
  const { db } = await connection()
  return db.transaction((tx) => checkArchive(tx, kind, record))
}

export async function archivePersonalRecord(
  kind: string, recordId: string, version: number, options: { key?: string; actor?: string } = {},
) {
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await lockPersonalisation(tx)
    return withIdempotency(tx, `personal:archive:${kind}:${recordId}`, options.key, version, async () => {
      const current = await getInTransaction(tx, kind, recordId, { lock: true })
      if (!current) throw new AppError("not_found", "Registreringen findes ikke.", 404)
      await checkArchive(tx, kind, current)
      return archiveInTransaction(tx, kind, recordId, version, { actor: options.actor })
    })
  })
}

export async function restorePersonalRecord(
  kind: string, recordId: string, version: number, restoreVersion?: number, options: { key?: string; actor?: string } = {},
) {
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await lockPersonalisation(tx)
    return withIdempotency(tx, `personal:restore:${kind}:${recordId}`, options.key, { version, restoreVersion }, async () => {
      const current = await getInTransaction(tx, kind, recordId, { lock: true })
      if (!current) throw new AppError("not_found", "Registreringen findes ikke.", 404)
      if (current.version !== version) throw new AppError("version_conflict", "En nyere version er gemt.", 409)
      let value = current.data
      if (restoreVersion !== undefined) {
        const [old] = await tx.select({ data: versions.data }).from(versions)
          .where(and(eq(versions.recordId, recordId), eq(versions.version, restoreVersion))).limit(1)
        if (!old) throw new AppError("not_found", "Den valgte version findes ikke.", 404)
        value = old.data
      }
      await validateIn(tx, kind, value, kind === "setting" ? current.data : value, recordId)
      return restoreInTransaction(tx, kind, recordId, version, restoreVersion, { actor: options.actor })
    })
  })
}

export function readActionSettings(settingRecords: RecordData[]) {
  const base = actionSettingsSchema.parse(settingRecords.find((row) => row.data.kind === "action_policy" && !row.archivedAt)?.data ?? {})
  const overrides = { ...base.rules }
  const effective = new Set<string>()
  for (const row of settingRecords) {
    if (row.archivedAt || row.data.kind !== "rule") continue
    const parsed = settingShapes.rule.safeParse(row.data)
    if (!parsed.success || effective.has(parsed.data.rule)) continue
    const { rule, active, severity, thresholds } = parsed.data
    effective.add(rule)
    overrides[rule] = { active, severity, version: row.version }
    if (active && rule === "budget_overrun") {
      if (thresholds?.absoluteBudgetOverrun !== undefined) base.absoluteBudgetOverrun = thresholds.absoluteBudgetOverrun
      if (thresholds?.relativeBudgetOverrun !== undefined) base.relativeBudgetOverrun = thresholds.relativeBudgetOverrun
    }
    if (active && rule === "audience_unknown" && thresholds?.unknownAudienceFraction !== undefined) {
      base.unknownAudienceFraction = thresholds.unknownAudienceFraction
    }
  }
  return { ...base, rules: overrides }
}
