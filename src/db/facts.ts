import { and, asc, desc, eq, gte, lte, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { KeywordFact } from '../domain/keywords'
import { BIGQUERY_SEARCH_ROWS_PER_RUN } from '../integrations/source-contract'
import { connection } from './client'
import { readMode } from './config'
import { AppError } from './errors'
import { attributedFacts, businessFacts, currentPartitions, events, mediaFacts, searchFacts, snapshots, sourceRuns, webCampaignFacts } from './schema'
import { fingerprint, type Transaction } from './store'

const day = z.iso.date()
const instant = z.iso.datetime({ offset: true })
const short = z.string().min(1).max(400)
const code = z.string().regex(/^[A-Z]{3}$/)
const decimal = z.string().regex(/^-?\d{1,16}(?:\.\d{1,8})?$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const covered = z.enum(['complete', 'partial', 'missing', 'stale', 'unknown'])
const quality = z.enum(['ok', 'partial', 'missing', 'stale', 'not_applicable', 'withheld'])
const grain = z.enum(['account', 'campaign', 'campaign_segment', 'daily', 'product'])
const dimensions = { product: short.nullish(), market: short.nullish() }
const common = {
  source: short, accountId: short, externalId: z.string().min(1).max(1600).optional(),
  sourceTimezone: short.optional(), date: day, observedAt: instant.optional(), quality: quality.optional(),
  coverage: z.string().max(80).optional(),
}
export const mediaFactSchema = z.object({
  ...common, ...dimensions,
  campaignId: short.nullish(), campaign: short.nullish(), campaignName: short.nullish(), campaignType: short.nullish(),
  funnel: short.nullish(), channel: short.nullish(), funding: z.enum(['cash', 'grant']).optional(), grain: grain.optional(),
  spend: decimal.nullable(), currency: code.nullish(), taxBasis: short.optional(),
  impressions: count.nullish(), clicks: count.nullish(), conversionAction: short.nullish(), clickKind: short.nullish(),
  device: short.nullish(), network: short.nullish(),
})
export const businessFactSchema = z.object({
  ...common, ...dimensions,
  orders: count.nullable(), revenue: decimal.nullable(), scans: count.nullable(),
  currency: code, taxBasis: short.optional(), margin: decimal.nullish(), grain: grain.optional(),
  outcomeType: z.enum(['business_actual', 'observed_web', 'actual', 'observed']).optional(),
  sessions: count.nullish(), users: count.nullish(), observedTransactions: count.nullish(), observedRevenue: decimal.nullish(),
})
export const searchFactSchema = z.object({
  ...common,
  property: z.string().min(1).max(2000), page: z.string().max(2000).nullish(), query: z.string().max(2000).nullish(),
  searchType: short.optional(), grain: z.enum(['site', 'page', 'query']),
  clicks: count.nullish(), impressions: count.nullish(), position: decimal.nullish(),
})
export const attributionFactSchema = z.object({
  ...common,
  campaignId: short.nullish(), metric: short.optional(), grain: grain.optional(), conversionAction: short,
  attributionWindow: short, dateBasis: short, value: decimal.nullish(), count: decimal.nullish(), currency: code.nullish(),
})
const utm = z.string().trim().min(1).max(250)
export const webCampaignFactSchema = z.object({
  ...common, ...dimensions, region: short.nullish(), currency: code,
  utmSource: utm, utmMedium: utm, utmCampaign: utm,
  sessions: count.nullish(), checkoutSessions: count.nullish(), purchaseSessions: count.nullish(),
  purchases: count.nullish(), webRevenue: decimal.nullish(),
}).superRefine((row, ctx) => {
  for (const field of ['checkoutSessions', 'purchaseSessions'] as const) {
    if (row[field] != null && (row.sessions == null || row[field] > row.sessions)) {
      ctx.addIssue({ code: 'custom', path: [field], message: 'Trinnet skal måles i de samme sessioner og kan højst være antal sessioner.' })
    }
  }
  if ([row.sessions, row.purchases, row.webRevenue].every(value => value == null)) {
    ctx.addIssue({ code: 'custom', path: ['sessions'], message: 'Angiv mindst sessioner, køb eller registreret omsætning.' })
  }
})
export function webCampaignGrain(row: Pick<z.input<typeof webCampaignFactSchema>, 'utmSource'|'utmMedium'|'utmCampaign'|'product'|'market'|'region'|'currency'>) {
  return [row.utmSource, row.utmMedium, row.utmCampaign, row.product ?? null, row.market ?? null, row.region ?? null, row.currency]
}

export const guestEventSchema = z.object({
  eventId: short.optional(), source: short, sourceEventId: short, schemaVersion: z.literal('1.0').optional(),
  type: z.enum(['order_paid', 'order_refunded', 'visit_date_changed', 'ticket_scanned', 'membership_started', 'membership_renewed', 'membership_expired', 'consent_changed']),
  occurredAt: instant, receivedAt: instant.optional(), subjectKey: short, orderKey: short.nullish(), ticketKey: short.nullish(),
  properties: z.record(z.string().max(100), z.union([z.string().max(3000), z.number(), z.boolean(), z.null()])).default({}),
})

const factBatchSchema = z.object({
  media: z.array(mediaFactSchema).max(75_000).default([]), business: z.array(businessFactSchema).max(75_000).default([]),
  search: z.array(searchFactSchema).max(75_000).default([]), attribution: z.array(attributionFactSchema).max(75_000).default([]),
  webCampaigns: z.array(webCampaignFactSchema).max(75_000).default([]),
  events: z.array(guestEventSchema).max(75_000).default([]),
})
const bigQueryFactBatchSchema = factBatchSchema.extend({
  search: z.array(searchFactSchema).max(BIGQUERY_SEARCH_ROWS_PER_RUN).default([]),
})
const rangeSchema = z.object({ start: day, end: day, accountId: short.optional() }).refine(({ start, end }) => start <= end && Date.parse(end) - Date.parse(start) <= 365 * 6 * 86_400_000)
const metaSchema = z.object({
  coverage: covered.optional(), coverageStatus: covered.optional(), observedAt: instant.optional(),
  missingDates: z.array(day).max(2300).default([]), fields: z.record(z.string(), z.json()).default({}),
  cursor: short.optional(), watermark: short.optional(),
  preserveCompletePartitions: z.boolean().optional(),
})
export type FactRange = z.input<typeof rangeSchema>
export type CanonicalFacts = z.input<typeof factBatchSchema>
export type SnapshotMeta = z.input<typeof metaSchema>
export type FactFilters = Partial<FactRange> & { source?: string; dateFrom?: string; dateTo?: string; from?: string; to?: string; product?: string; market?: string; channel?: string; campaignId?: string; snapshotId?: string; limit?: number }

type ObservedRow = { source: string; accountId: string; date: string; externalId?: string; sourceTimezone?: string; observedAt?: string; quality?: string; coverage?: string }
function identity(row: ObservedRow, parts: Array<string | null | undefined>) {
  return row.externalId ?? fingerprint(parts)
}

function provenance(row: ObservedRow, ids: { runId: string; snapshotId: string; observedAt: string }, components: Array<string | null | undefined>) {
  return {
    source: row.source, account: row.accountId, sourceId: identity(row, components), date: row.date,
    dataMode: readMode(), timezone: row.sourceTimezone ?? 'unknown', quality: row.quality ?? 'ok',
    coverage: row.coverage ?? (row.quality === 'partial' ? 'partial' : 'complete'),
    observedAt: row.observedAt ?? ids.observedAt, runId: ids.runId, snapshotId: ids.snapshotId,
  }
}

function checkUnique<T>(kind: string, rows: T[], keyOf: (row: T) => string) {
  const seen = new Set<string>()
  for (const row of rows) {
    const key = keyOf(row)
    if (seen.has(key)) throw new AppError('invalid_grain', `Dublet i synkronisering (${kind}). Gyldige tidligere data er bevaret.`, 422)
    seen.add(key)
  }
}

function slices<T>(rows: T[], size = 500): T[][] {
  const parts: T[][] = []
  for (let offset = 0; offset < rows.length; offset += size) parts.push(rows.slice(offset, offset + size))
  return parts
}

export async function publishSnapshot(source: string, inputRange: FactRange, inputFacts: CanonicalFacts, inputMeta: SnapshotMeta = {}, existingTransaction?: Transaction) {
  const factsSchema = source === 'bigquery' && inputMeta.fields?.source === 'provider' ? bigQueryFactBatchSchema : factBatchSchema
  const parsed = z.object({ source: short, range: rangeSchema, facts: factsSchema, meta: metaSchema }).safeParse({ source, range: inputRange, facts: inputFacts, meta: inputMeta })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new AppError('schema_changed', `Kildedata følger ikke den låste kontrakt (${issue?.path.join('.')}).`, 422)
  }
  const { range, facts, meta } = parsed.data
  const account = range.accountId ?? 'all'
  const observedAt = meta.observedAt ?? new Date().toISOString()
  const rowCount = facts.media.length + facts.business.length + facts.search.length + facts.attribution.length + facts.webCampaigns.length + facts.events.length
  const coverageStatus = meta.coverage ?? meta.coverageStatus ?? (rowCount === 0 ? 'missing' : meta.missingDates.length ? 'partial' : 'complete')
  for (const row of [...facts.media, ...facts.business, ...facts.search, ...facts.attribution, ...facts.webCampaigns]) {
    if (row.date < range.start || row.date > range.end) throw new AppError('invalid_grain', 'Kildedata indeholder en dato uden for synkroniseringsperioden.', 422)
  }
  const stableRows = <T extends object>(rows: T[], omit: string) => rows.map(row => {
    const value = Object.fromEntries(Object.entries(row).filter(([key]) => key !== omit))
    return { value, hash: fingerprint(value) }
  }).sort((left, right) => left.hash.localeCompare(right.hash)).map(row => row.value)
  const unchangedData = {
    media: stableRows(facts.media, 'observedAt'), business: stableRows(facts.business, 'observedAt'),
    search: stableRows(facts.search, 'observedAt'), attribution: stableRows(facts.attribution, 'observedAt'),
    events: stableRows(facts.events, 'receivedAt'),
    ...(facts.webCampaigns.length ? { webCampaigns: stableRows(facts.webCampaigns, 'observedAt') } : {}),
  }
  const checksum = fingerprint({ range, facts: unchangedData, fields: meta.fields, coverageStatus, missingDates: [...meta.missingDates].sort() })
  async function publish(tx: Transaction) {
    const scope = `snapshot:${source}:${account}`
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope}, 0))`)
    const [existing] = await tx.select().from(snapshots).where(and(eq(snapshots.source, source), eq(snapshots.account, account), eq(snapshots.checksum, checksum)))
    if (existing) {
      // A provider can revise its values back to an older snapshot's exact content.
      // Point the affected partitions at that immutable snapshot again.
      await tx.execute(sql`update growth_dataset_partition p set snapshot_id = ${existing.id}::uuid, observed_at = ${observedAt}::timestamptz
        where p.observed_at <= ${observedAt}::timestamptz
        ${meta.preserveCompletePartitions && existing.coverage !== 'complete' ? sql`and p.coverage <> 'complete'` : sql.empty()}
        and exists (
          select from growth_media_fact_daily f where p.kind = 'media' and f.snapshot_id = ${existing.id}::uuid and f.source = p.source and f.account = p.account and f.date = p.date
          union all select from growth_business_fact_daily f where p.kind = 'business' and f.snapshot_id = ${existing.id}::uuid and f.source = p.source and f.account = p.account and f.date = p.date
          union all select from growth_search_fact_daily f where p.kind = 'search' and f.snapshot_id = ${existing.id}::uuid and f.source = p.source and f.account = p.account and f.date = p.date
          union all select from growth_attributed_result_daily f where p.kind = 'attribution' and f.snapshot_id = ${existing.id}::uuid and f.source = p.source and f.account = p.account and f.date = p.date
          union all select from growth_web_campaign_daily f where p.kind = 'webCampaigns' and f.snapshot_id = ${existing.id}::uuid and f.source = p.source and f.account = p.account and f.date = p.date)`)
      const [run] = await tx.insert(sourceRuns).values({ source, account, snapshotId: existing.id, start: range.start, end: range.end, rowCount, status: 'unchanged', observedAt, cursor: meta.cursor, watermark: meta.watermark }).returning()
      return { ...existing, snapshotId: existing.id, runId: run.id, missingDates: meta.missingDates }
    }
    const [snapshot] = await tx.insert(snapshots).values({
      source, account, dataMode: readMode(), fields: { schemaVersion: '1.0', ...meta.fields, missingDates: meta.missingDates },
      rowCount, start: range.start, end: range.end, checksum, coverage: coverageStatus, observedAt,
    }).returning()
    const [run] = await tx.insert(sourceRuns).values({
      source, account, snapshotId: snapshot.id, status: 'published', start: range.start, end: range.end,
      cursor: meta.cursor, watermark: meta.watermark, rowCount, observedAt,
    }).returning()
    const ids = { snapshotId: snapshot.id, runId: run.id, observedAt }
    const media = facts.media.map(row => ({
      ...provenance(row, ids, [row.grain, row.campaignId, row.channel, row.product, row.market, row.device, row.network]),
      grain: row.grain ?? (row.campaignId ? 'campaign' : 'account'), campaignId: row.campaignId,
      campaign: row.campaignName ?? row.campaign, product: row.product, market: row.market,
      channel: row.channel ?? 'unknown', funnel: row.funnel, currency: row.currency ?? 'UNK',
      campaignType: row.campaignType, device: row.device, network: row.network,
      taxBasis: row.taxBasis ?? 'unknown', costType: row.funding ?? 'cash', spend: row.spend, impressions: row.impressions,
      clicks: row.clicks, clickKind: row.clickKind, conversionAction: row.conversionAction,
    }))
    const business = facts.business.map(row => ({
      ...provenance(row, ids, [row.grain, row.product, row.market, row.outcomeType]),
      grain: row.grain ?? (row.product ? 'product' : 'daily'), product: row.product, market: row.market,
      resultType: row.outcomeType === 'observed' ? 'observed_web' : row.outcomeType === 'actual' ? 'business_actual' : row.outcomeType ?? 'business_actual',
      currency: row.currency, taxBasis: row.taxBasis ?? 'unknown', revenue: row.revenue, margin: row.margin,
      orders: row.orders, visits: row.scans, sessions: row.sessions, users: row.users,
      observedTransactions: row.observedTransactions, observedRevenue: row.observedRevenue,
    }))
    const search = facts.search.map(row => ({
      ...provenance(row, ids, [row.property, row.grain, row.searchType, row.page, row.query]),
      property: row.property, searchType: row.searchType ?? 'web', grain: row.grain, page: row.page, query: row.query,
      clicks: row.clicks, impressions: row.impressions, position: row.position,
    }))
    const attribution = facts.attribution.map(row => ({
      ...provenance(row, ids, [row.grain, row.campaignId, row.conversionAction, row.attributionWindow, row.dateBasis]),
      campaignId: row.campaignId, grain: row.grain ?? (row.campaignId ? 'campaign' : 'account'), metric: row.metric ?? row.conversionAction,
      attributionWindow: row.attributionWindow, dateBasis: row.dateBasis, conversionAction: row.conversionAction,
      value: row.value, count: row.count, currency: row.currency,
    }))
    const webCampaigns = facts.webCampaigns.map(row => ({
      ...provenance({ ...row, externalId: undefined }, ids, webCampaignGrain(row)),
      utmSource: row.utmSource, utmMedium: row.utmMedium, utmCampaign: row.utmCampaign,
      product: row.product, market: row.market, region: row.region, currency: row.currency,
      sessions: row.sessions, checkoutSessions: row.checkoutSessions, purchaseSessions: row.purchaseSessions,
      purchases: row.purchases, webRevenue: row.webRevenue,
    }))
    const incoming = facts.events.map(row => ({
      eventId: row.eventId ?? fingerprint([row.source, row.sourceEventId]), source: row.source, sourceEventId: row.sourceEventId,
      schemaVersion: row.schemaVersion ?? '1.0', type: row.type, subjectKey: row.subjectKey,
      orderKey: row.orderKey, ticketKey: row.ticketKey, occurredAt: row.occurredAt, receivedAt: row.receivedAt ?? observedAt,
      properties: row.properties,
    }))
    const baseKey = (row: { source: string; account: string; sourceId: string; date: string }) => [row.source, row.account, row.sourceId, row.date]
    checkUnique('media', media, row => JSON.stringify(baseKey(row)))
    checkUnique('business', business, row => JSON.stringify([...baseKey(row), row.resultType]))
    checkUnique('search', search, row => JSON.stringify(baseKey(row)))
    checkUnique('attribution', attribution, row => JSON.stringify([...baseKey(row), row.metric, row.attributionWindow, row.dateBasis]))
    checkUnique('webCampaigns', webCampaigns, row => JSON.stringify(baseKey(row)))
    checkUnique('events', incoming, row => JSON.stringify([row.source, row.sourceEventId]))
    for (const batch of slices(media)) await tx.insert(mediaFacts).values(batch)
    for (const batch of slices(business)) await tx.insert(businessFacts).values(batch)
    for (const batch of slices(search)) await tx.insert(searchFacts).values(batch)
    for (const batch of slices(attribution)) await tx.insert(attributedFacts).values(batch)
    for (const batch of slices(webCampaigns)) await tx.insert(webCampaignFacts).values(batch)
    for (const batch of slices(incoming)) await tx.insert(events).values(batch).onConflictDoNothing({ target: [events.source, events.sourceEventId] })
    const partitions = new Map<string, typeof currentPartitions.$inferInsert>()
    for (const [kind, rows] of Object.entries({ media, business, search, attribution, webCampaigns })) {
      for (const row of rows) {
        const key = JSON.stringify([row.source, row.account, kind, row.date])
        const coverage = row.quality === 'ok' && row.coverage === 'complete' ? 'complete' : 'partial'
        const known = partitions.get(key)
        partitions.set(key, { source: row.source, account: row.account, kind, date: row.date, snapshotId: snapshot.id, coverage: known?.coverage === 'partial' ? 'partial' : coverage, observedAt })
      }
    }
    for (const batch of slices([...partitions.values()])) {
      await tx.insert(currentPartitions).values(batch).onConflictDoUpdate({
        target: [currentPartitions.source, currentPartitions.account, currentPartitions.kind, currentPartitions.date],
        set: { snapshotId: sql`excluded.snapshot_id`, coverage: sql`excluded.coverage`, observedAt: sql`excluded.observed_at` },
        setWhere: sql`${currentPartitions.observedAt} <= excluded.observed_at
          ${meta.preserveCompletePartitions ? sql`and (${currentPartitions.coverage} <> 'complete' or excluded.coverage = 'complete')` : sql.empty()}`,
      })
    }
    return { ...snapshot, snapshotId: snapshot.id, runId: run.id, missingDates: meta.missingDates }
  }
  if (existingTransaction) return publish(existingTransaction)
  const { db } = await connection()
  return db.transaction(publish)
}

export async function recordSourceFailure(source: string, range: FactRange, errorCode: string, observedAt?: string) {
  const parsed = rangeSchema.parse(range)
  const { db } = await connection()
  const [value] = await db.insert(sourceRuns).values({
    source, account: parsed.accountId ?? 'all', start: parsed.start, end: parsed.end, status: 'failed', errorCode, observedAt: observedAt ? instant.parse(observedAt) : undefined,
  }).returning()
  return value
}

const filterDates = (filters: FactFilters) => ({ start: filters.start ?? filters.from ?? filters.dateFrom, end: filters.end ?? filters.to ?? filters.dateTo })
const optional = <T>(value: T | null): T | undefined => value ?? undefined
const limit = (value: number | undefined) => value === undefined || !Number.isSafeInteger(value) ? 100_000 : Math.max(1, Math.min(value, 100_000))
const coverageValue = (value: string) => covered.parse(value)

export async function readCoverage(filters: FactFilters = {}) {
  const { db } = await connection()
  const { start, end } = filterDates(filters)
  const runs = await db.select().from(sourceRuns).where(and(
    start ? gte(sourceRuns.end, start) : undefined, end ? lte(sourceRuns.start, end) : undefined,
    filters.source ? eq(sourceRuns.source, filters.source) : undefined,
    filters.accountId ? eq(sourceRuns.account, filters.accountId) : undefined,
  )).orderBy(desc(sourceRuns.observedAt)).limit(limit(filters.limit ?? 500))
  const values = await db.select().from(snapshots).where(and(
    start ? gte(snapshots.end, start) : undefined, end ? lte(snapshots.start, end) : undefined,
    filters.source ? eq(snapshots.source, filters.source) : undefined,
    filters.accountId ? eq(snapshots.account, filters.accountId) : undefined,
    filters.snapshotId ? eq(snapshots.id, filters.snapshotId) : undefined,
  )).orderBy(desc(snapshots.observedAt)).limit(limit(filters.limit ?? 500))
  return values.map(row => {
    const recent = runs.find(run => run.source === row.source && run.account === row.account)
    return { ...row, accountId: row.account, snapshotId: row.id, coverage: coverageValue(row.coverage), missingDates: Array.isArray(row.fields.missingDates) ? row.fields.missingDates as string[] : [], observedAt: timestampText(row.observedAt), lastAttempt: timestampText(recent?.observedAt ?? row.observedAt), lastErrorCode: recent?.errorCode ?? undefined }
  })
}

type FactTable = typeof mediaFacts | typeof businessFacts | typeof searchFacts | typeof attributedFacts | typeof webCampaignFacts
const scopeFilters = (table: FactTable, filters: FactFilters) => {
  const { start, end } = filterDates(filters)
  return [
    eq(table.dataMode, readMode()), start ? gte(table.date, start) : undefined, end ? lte(table.date, end) : undefined,
    filters.source ? eq(table.source, filters.source) : undefined, filters.accountId ? eq(table.account, filters.accountId) : undefined,
    filters.snapshotId ? eq(table.snapshotId, filters.snapshotId) : undefined,
  ]
}

const partition = (table: FactTable, kind: string, filters: FactFilters) => filters.snapshotId
  ? undefined
  : sql`exists (select 1 from ${currentPartitions} p where p.snapshot_id = ${table.snapshotId} and p.account = ${table.account} and p.source = ${table.source} and p.date = ${table.date} and p.kind = ${kind})`

const timestampText = (value: string) => new Date(value).toISOString()

const publicFact = (row: FactTable['$inferSelect']) => ({
  source: row.source, accountId: row.account, date: row.date, externalId: row.sourceId, sourceTimezone: row.timezone,
  quality: quality.parse(row.quality), coverage: row.coverage, observedAt: timestampText(row.observedAt),
  snapshotId: optional(row.snapshotId), runId: optional(row.runId),
})

export async function readMedia(filters: FactFilters = {}, existingTransaction?: Transaction) {
  const db = existingTransaction ?? (await connection()).db
  const query = db.select().from(mediaFacts).where(and(
    ...scopeFilters(mediaFacts, filters), partition(mediaFacts, 'media', filters),
    filters.product ? eq(mediaFacts.product, filters.product) : undefined,
    filters.market ? eq(mediaFacts.market, filters.market) : undefined,
    filters.channel ? eq(mediaFacts.channel, filters.channel) : undefined,
    filters.campaignId ? eq(mediaFacts.campaignId, filters.campaignId) : undefined,
  )).orderBy(asc(mediaFacts.date), asc(mediaFacts.sourceId))
  const result = await (filters.limit === undefined ? query : query.limit(limit(filters.limit)))
  return result.map(row => ({
    ...publicFact(row), campaignId: optional(row.campaignId), campaignName: optional(row.campaign), campaign: optional(row.campaign),
    product: optional(row.product), market: optional(row.market), channel: row.channel, funnel: optional(row.funnel),
    grain: grain.parse(row.grain), spend: row.spend, currency: row.currency === 'UNK' ? undefined : row.currency,
    funding: row.costType === 'grant' ? 'grant' as const : 'cash' as const, taxBasis: row.taxBasis,
    impressions: row.impressions, clicks: row.clicks, clickKind: optional(row.clickKind), conversionAction: optional(row.conversionAction),
    device: optional(row.device), network: optional(row.network), campaignType: optional(row.campaignType),
  }))
}

export async function readBusiness(filters: FactFilters = {}) {
  const { db } = await connection()
  const query = db.select().from(businessFacts).where(and(
    ...scopeFilters(businessFacts, filters), partition(businessFacts, 'business', filters),
    filters.source ? undefined : ne(businessFacts.source, 'ga4_shop'),
    filters.product ? eq(businessFacts.product, filters.product) : undefined,
    filters.market ? eq(businessFacts.market, filters.market) : undefined,
  )).orderBy(asc(businessFacts.date), asc(businessFacts.sourceId))
  const result = await (filters.limit === undefined ? query : query.limit(limit(filters.limit)))
  return result.map(row => ({
    ...publicFact(row), product: optional(row.product), market: optional(row.market), grain: row.grain,
    currency: row.currency, taxBasis: row.taxBasis, revenue: row.revenue, margin: row.margin, orders: row.orders, scans: row.visits,
    outcomeType: row.resultType === 'observed_web' ? 'observed_web' as const : 'business_actual' as const,
    observedRevenue: row.observedRevenue, observedTransactions: row.observedTransactions, users: row.users, sessions: row.sessions,
  }))
}

export async function readWebCampaigns(filters: FactFilters = {}, existingTransaction?: Transaction) {
  const db = existingTransaction ?? (await connection()).db
  const query = db.select().from(webCampaignFacts).where(and(
    ...scopeFilters(webCampaignFacts, filters), partition(webCampaignFacts, 'webCampaigns', filters),
    filters.product ? eq(webCampaignFacts.product, filters.product) : undefined,
    filters.market ? eq(webCampaignFacts.market, filters.market) : undefined,
  )).orderBy(asc(webCampaignFacts.date), asc(webCampaignFacts.sourceId))
  const result = await (filters.limit === undefined ? query : query.limit(limit(filters.limit)))
  return result.map(row => ({
    ...publicFact(row), utmSource: row.utmSource, utmMedium: row.utmMedium, utmCampaign: row.utmCampaign,
    product: row.product, market: row.market, region: row.region, currency: row.currency,
    sessions: row.sessions, checkoutSessions: row.checkoutSessions, purchaseSessions: row.purchaseSessions,
    purchases: row.purchases, webRevenue: row.webRevenue,
  }))
}
export type WebCampaignFact = Awaited<ReturnType<typeof readWebCampaigns>>[number]

export type SearchFactFilters = FactFilters & { grain?: "site" | "page" | "query"; searchType?: string; property?: string; page?: string }

function searchConditions(filters: SearchFactFilters) {
  return [
    ...scopeFilters(searchFacts, filters), partition(searchFacts, 'search', filters),
    filters.grain ? eq(searchFacts.grain, filters.grain) : undefined,
    filters.searchType ? eq(searchFacts.searchType, filters.searchType) : undefined,
    filters.property ? eq(searchFacts.property, filters.property) : undefined,
    filters.page ? eq(searchFacts.page, filters.page) : undefined,
  ]
}

export async function readSearch(filters: SearchFactFilters = {}, options: { lookAhead?: boolean } = {}) {
  const { db } = await connection()
  const result = await db.select().from(searchFacts).where(and(...searchConditions(filters)))
    .orderBy(asc(searchFacts.date), asc(searchFacts.sourceId)).limit(limit(filters.limit) + (options.lookAhead ? 1 : 0))
  return result.map(row => ({
    ...publicFact(row), property: row.property, searchType: row.searchType, grain: row.grain, page: optional(row.page), query: optional(row.query),
    clicks: row.clicks, impressions: row.impressions, position: row.position,
  }))
}

const hasSearchPage = sql<boolean>`coalesce(${searchFacts.page}, '') <> ''`
const firstSearchRow = sql`min(${searchFacts.date}::text || ${searchFacts.sourceId})`

export async function readKeywordSources(filters: SearchFactFilters) {
  const { db } = await connection()
  return db.select({ property: searchFacts.property, source: searchFacts.source, hasPage: hasSearchPage }).from(searchFacts)
    .where(and(...searchConditions(filters))).groupBy(searchFacts.property, searchFacts.source, hasSearchPage).orderBy(firstSearchRow)
}

export async function readKeywordTotals(filters: SearchFactFilters, propertyOnly: boolean, visit: (fact: KeywordFact) => void) {
  const where = and(...searchConditions(filters), propertyOnly ? sql`not (${hasSearchPage})` : undefined)
  const placed = sql`${searchFacts.impressions} > 0 and ${searchFacts.position} >= 1`
  const impressions = sql`sum(${searchFacts.impressions})`
  const batchSize = 2048
  const { db } = await connection()
  await db.transaction(async tx => {
    // Aggregate the daily rows in PostgreSQL. Separate snapshots keep the evidence for each term.
    await tx.execute(sql`declare growth_keyword_totals no scroll cursor for
      select ${searchFacts.query}, ${searchFacts.page}, ${searchFacts.snapshotId},
        min(${searchFacts.date})::text as date, max(${searchFacts.date})::text as through,
        case when count(*) = count(${searchFacts.impressions}) then ${impressions}::text end as impressions,
        case when count(*) = count(${searchFacts.clicks}) then sum(${searchFacts.clicks})::text end as clicks,
        case when count(*) = count(${searchFacts.impressions}) and ${impressions} > 0
          and sum(${searchFacts.impressions}) filter (where ${placed}) = ${impressions}
        then (sum(${searchFacts.impressions} * ${searchFacts.position}) filter (where ${placed}) / ${impressions})::text end as position
      from ${searchFacts} where ${where}
      group by ${searchFacts.query}, ${searchFacts.page}, ${searchFacts.snapshotId}
      order by ${firstSearchRow}`)
    for (;;) {
      const { rows } = await tx.execute<{
        query: string | null, page: string | null, snapshot_id: string | null, date: string, through: string,
        impressions: string | null, clicks: string | null, position: string | null,
      }>(sql`fetch forward ${sql.raw(String(batchSize))} from growth_keyword_totals`)
      for (const row of rows) visit({
        query: optional(row.query), page: optional(row.page), snapshotId: optional(row.snapshot_id), date: row.date, through: row.through,
        impressions: row.impressions === null ? null : Number(row.impressions), clicks: row.clicks === null ? null : Number(row.clicks), position: row.position,
      })
      if (rows.length < batchSize) break
    }
  }, { accessMode: 'read only' })
}

export async function readAttribution(filters: FactFilters = {}) {
  const { db } = await connection()
  const query = db.select().from(attributedFacts).where(and(
    ...scopeFilters(attributedFacts, filters), partition(attributedFacts, 'attribution', filters),
    filters.campaignId ? eq(attributedFacts.campaignId, filters.campaignId) : undefined,
  )).orderBy(asc(attributedFacts.date), asc(attributedFacts.sourceId))
  const result = await (filters.limit === undefined ? query : query.limit(limit(filters.limit)))
  return result.map(row => ({
    ...publicFact(row), campaignId: optional(row.campaignId), grain: row.grain, conversionAction: optional(row.conversionAction),
    attributionWindow: row.attributionWindow, dateBasis: row.dateBasis, metric: row.metric, count: row.count, value: row.value, currency: optional(row.currency),
  }))
}

export async function readEvents(filters: { subjectKey?: string; source?: string; start?: string; end?: string; limit?: number } = {}) {
  const { db } = await connection()
  const rows = await db.select().from(events).where(and(
    filters.source ? eq(events.source, filters.source) : undefined,
    filters.subjectKey ? eq(events.subjectKey, filters.subjectKey) : undefined,
    filters.start ? gte(events.occurredAt, filters.start) : undefined,
    filters.end ? lte(events.occurredAt, filters.end) : undefined,
  )).orderBy(asc(events.occurredAt), asc(events.sourceEventId)).limit(limit(filters.limit))
  return rows.map(({ orderKey, ticketKey, ...row }) => ({ ...row, occurredAt: timestampText(row.occurredAt), receivedAt: timestampText(row.receivedAt), orderKey: optional(orderKey), ticketKey: optional(ticketKey) }))
}
