import { bigint, boolean, date, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid, index, uniqueIndex, check } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

export type Data = Record<string, unknown>
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })
const amount = (name: string) => numeric(name, { precision: 24, scale: 8 })
const details = (name: string) => jsonb(name).$type<Data>()

export const identity = pgTable('growth_database_identity', {
  singleton: boolean().primaryKey().default(true),
  mode: text().notNull(),
})

export const owners = pgTable('growth_owner', {
  id: uuid().primaryKey().defaultRandom(),
  singleton: boolean().notNull().default(true).unique(),
  issuer: text().notNull(),
  subject: text().notNull(),
  displayName: text('display_name').notNull().default('Mikkel'),
  timezone: text().notNull().default('Europe/Copenhagen'),
  locale: text().notNull().default('da-DK'),
  createdAt: instant('created_at').notNull().defaultNow(),
})

export const records = pgTable('growth_record', {
  id: uuid().primaryKey().defaultRandom(),
  kind: text().notNull(),
  version: integer().notNull().default(1),
  data: details('data').notNull(),
  dataMode: text('data_mode').notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
  archivedAt: instant('archived_at'),
}, table => [index('growth_record_kind_mode_idx').on(table.kind, table.dataMode, table.archivedAt, table.updatedAt)])

export const versions = pgTable('growth_record_version', {
  recordId: uuid('record_id').notNull().references(() => records.id, { onDelete: 'restrict' }),
  version: integer().notNull(),
  data: details('data').notNull(),
  archivedAt: instant('archived_at'),
  action: text().notNull(),
  actor: text().notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.recordId, table.version] })])

export const idempotency = pgTable('growth_idempotency', {
  key: text().primaryKey(),
  fingerprint: text().notNull(),
  response: jsonb().$type<unknown>().notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
})

export const snapshots = pgTable('growth_dataset_snapshot', {
  id: uuid().primaryKey().defaultRandom(),
  source: text().notNull(),
  account: text().notNull(),
  dataMode: text('data_mode').notNull(),
  fields: details('fields').notNull(),
  rowCount: integer('row_count').notNull(),
  start: date('start_date'),
  end: date('end_date'),
  checksum: text().notNull(),
  coverage: text().notNull(),
  observedAt: instant('observed_at').notNull().defaultNow(),
}, table => [index('growth_snapshot_scope_idx').on(table.source, table.account, table.observedAt)])

export const currentPartitions = pgTable('growth_dataset_partition', {
  source: text().notNull(),
  account: text().notNull(),
  kind: text().notNull(),
  date: date().notNull(),
  snapshotId: uuid('snapshot_id').notNull().references(() => snapshots.id, { onDelete: 'restrict' }),
  coverage: text().notNull(),
  observedAt: instant('observed_at').notNull(),
}, table => [primaryKey({ columns: [table.source, table.account, table.kind, table.date] }), index('growth_dataset_partition_date_idx').on(table.date, table.kind)])

export const sessions = pgTable('growth_session', {
  tokenHash: text('token_hash').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => owners.id, { onDelete: 'cascade' }),
  expiresAt: instant('expires_at').notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
}, table => [index('growth_session_expires_idx').on(table.expiresAt)])

export const sourceRuns = pgTable('growth_sync_run', {
  id: uuid().primaryKey().defaultRandom(),
  source: text().notNull(),
  account: text().notNull(),
  snapshotId: uuid('snapshot_id').references(() => snapshots.id, { onDelete: 'restrict' }),
  status: text().notNull(),
  start: date('start_date'),
  end: date('end_date'),
  cursor: text(),
  watermark: text(),
  rowCount: integer('row_count').notNull().default(0),
  errorCode: text('error_code'),
  observedAt: instant('observed_at').notNull().defaultNow(),
})

const fact = () => ({
  id: uuid().primaryKey().defaultRandom(),
  source: text().notNull(),
  account: text().notNull(),
  sourceId: text('source_id').notNull(),
  dataMode: text('data_mode').notNull(),
  date: date().notNull(),
  timezone: text().notNull(),
  quality: text().notNull(),
  coverage: text().notNull().default('complete'),
  observedAt: instant('observed_at').notNull().defaultNow(),
  runId: uuid('run_id').references(() => sourceRuns.id, { onDelete: 'restrict' }),
  snapshotId: uuid('snapshot_id').references(() => snapshots.id, { onDelete: 'restrict' }),
})

export const mediaFacts = pgTable('growth_media_fact_daily', {
  ...fact(),
  grain: text().notNull(),
  campaignId: text('campaign_id'),
  campaign: text(),
  campaignType: text('campaign_type'),
  device: text(),
  network: text(),
  product: text(),
  market: text(),
  channel: text().notNull(),
  funnel: text(),
  costType: text('cost_type').notNull().default('cash'),
  spend: amount('spend'),
  currency: text().notNull(),
  taxBasis: text('tax_basis').notNull().default('unknown'),
  impressions: bigint({ mode: 'number' }),
  clicks: bigint({ mode: 'number' }),
  clickKind: text('click_kind'),
  conversionAction: text('conversion_action'),
}, table => [uniqueIndex('growth_media_fact_grain_key').on(table.snapshotId, table.source, table.account, table.sourceId, table.date), index('growth_media_fact_daily_date_idx').on(table.date, table.channel)])

export const businessFacts = pgTable('growth_business_fact_daily', {
  ...fact(),
  grain: text().notNull(),
  product: text(),
  market: text(),
  resultType: text('result_type').notNull(),
  currency: text().notNull(),
  taxBasis: text('tax_basis').notNull().default('unknown'),
  revenue: amount('revenue'),
  margin: amount('margin'),
  orders: bigint({ mode: 'number' }),
  visits: bigint({ mode: 'number' }),
  sessions: bigint({ mode: 'number' }),
  users: bigint({ mode: 'number' }),
  observedTransactions: bigint('observed_transactions', { mode: 'number' }),
  observedRevenue: amount('observed_revenue'),
}, table => [uniqueIndex('growth_business_fact_grain_key').on(table.snapshotId, table.source, table.account, table.sourceId, table.date, table.resultType), index('growth_business_fact_daily_date_idx').on(table.date)])

export const searchFacts = pgTable('growth_search_fact_daily', {
  ...fact(),
  property: text().notNull(),
  searchType: text('search_type').notNull().default('web'),
  grain: text().notNull(),
  page: text(),
  query: text(),
  clicks: bigint({ mode: 'number' }),
  impressions: bigint({ mode: 'number' }),
  position: amount('position'),
}, table => [uniqueIndex('growth_search_fact_grain_key').on(table.snapshotId, table.source, table.account, table.sourceId, table.date), index('growth_search_fact_daily_date_idx').on(table.date)])

export const attributedFacts = pgTable('growth_attributed_result_daily', {
  ...fact(),
  campaignId: text('campaign_id'),
  metric: text().notNull(),
  grain: text().notNull(),
  count: amount('count'),
  attributionWindow: text('attribution_window').notNull(),
  dateBasis: text('date_basis').notNull(),
  value: amount('value'),
  currency: text(),
  conversionAction: text('conversion_action'),
}, table => [uniqueIndex('growth_attributed_grain_key').on(table.snapshotId, table.source, table.account, table.sourceId, table.date, table.metric, table.attributionWindow, table.dateBasis), index('growth_attributed_daily_date_idx').on(table.date)])

export const webCampaignFacts = pgTable('growth_web_campaign_daily', {
  ...fact(),
  utmSource: text('utm_source').notNull(),
  utmMedium: text('utm_medium').notNull(),
  utmCampaign: text('utm_campaign').notNull(),
  product: text(),
  market: text(),
  region: text(),
  currency: text().notNull(),
  sessions: bigint({ mode: 'number' }),
  checkoutSessions: bigint('checkout_sessions', { mode: 'number' }),
  purchaseSessions: bigint('purchase_sessions', { mode: 'number' }),
  purchases: bigint({ mode: 'number' }),
  webRevenue: amount('web_revenue'),
}, table => [
  uniqueIndex('growth_web_campaign_grain_key').on(table.snapshotId, table.source, table.account, table.sourceId, table.date),
  index('growth_web_campaign_date_idx').on(table.date, table.source, table.account),
])

export const orders = pgTable('growth_order', {
  id: uuid().primaryKey().defaultRandom(),
  source: text().notNull(),
  sourceOrderId: text('source_order_id').notNull(),
  buyerId: text('buyer_id').notNull(),
  keyVersion: text('key_version').notNull(),
  orderAt: instant('order_at').notNull(),
  currency: text().notNull(),
  amount: amount('amount').notNull(),
  state: text().notNull(),
  market: text(),
  geography: text(),
  contribution: amount('contribution'),
  completeHistory: boolean('complete_history').notNull().default(false),
}, table => [uniqueIndex('growth_order_external_key').on(table.source, table.sourceOrderId), index('growth_order_buyer_idx').on(table.buyerId, table.orderAt)])

export const orderLines = pgTable('growth_order_line', {
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  sourceLineId: text('source_line_id').notNull(),
  product: text(),
  quantity: integer().notNull(),
  price: amount('price').notNull(),
  taxBasis: text('tax_basis').notNull(),
  bookedFor: date('booked_for'),
  ticketRef: text('ticket_ref'),
}, table => [primaryKey({ columns: [table.orderId, table.sourceLineId] })])

export const refunds = pgTable('growth_refund', {
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  sourceRefundId: text('source_refund_id').notNull(),
  sourceLineId: text('source_line_id'),
  amount: amount('amount').notNull(),
  occurredAt: instant('occurred_at').notNull(),
  state: text().notNull(),
  quantity: integer(),
}, table => [primaryKey({ columns: [table.orderId, table.sourceRefundId] })])

export const visits = pgTable('growth_visit', {
  source: text().notNull(),
  sourceScanId: text('source_scan_id').notNull(),
  ticketRef: text('ticket_ref').notNull(),
  occurredAt: instant('occurred_at').notNull(),
  definition: text().notNull(),
}, table => [primaryKey({ columns: [table.source, table.sourceScanId] })])

export const memberships = pgTable('growth_membership', {
  source: text().notNull(),
  sourceId: text('source_id').notNull(),
  buyerId: text('buyer_id').notNull(),
  product: text().notNull(),
  from: date('valid_from').notNull(),
  to: date('valid_to').notNull(),
  status: text().notNull(),
}, table => [primaryKey({ columns: [table.source, table.sourceId] }), index('growth_membership_buyer_idx').on(table.buyerId)])

export const consents = pgTable('growth_consent_fact', {
  source: text().notNull(),
  sourceId: text('source_id').notNull(),
  profile: text().notNull(),
  channel: text().notNull(),
  purpose: text().notNull(),
  status: text().notNull(),
  effectiveAt: instant('effective_at').notNull(),
  observedAt: instant('observed_at').notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.source, table.sourceId] }), index('growth_consent_profile_idx').on(table.profile, table.effectiveAt)])

export const events = pgTable('growth_guest_event', {
  id: uuid().primaryKey().defaultRandom(),
  source: text().notNull(),
  sourceEventId: text('source_event_id').notNull(),
  schemaVersion: text('schema_version').notNull().default('1.0'),
  eventId: text('event_id').notNull(),
  type: text().notNull(),
  subjectKey: text('subject_key').notNull(),
  orderKey: text('order_key'),
  ticketKey: text('ticket_key'),
  occurredAt: instant('occurred_at').notNull(),
  receivedAt: instant('received_at').notNull().defaultNow(),
  properties: details('properties').notNull(),
}, table => [uniqueIndex('growth_guest_event_external_key').on(table.source, table.sourceEventId), index('growth_guest_event_subject_idx').on(table.subjectKey, table.occurredAt)])

export const jobs = pgTable('growth_job', {
  id: uuid().primaryKey().defaultRandom(),
  kind: text().notNull(),
  key: text().notNull().unique(),
  state: text().notNull(),
  payload: details('payload').notNull(),
  result: jsonb().$type<unknown>(),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  attempts: integer().notNull().default(0),
  queueId: uuid('queue_id'),
  leaseUntil: instant('lease_until'),
  heartbeatAt: instant('heartbeat_at'),
  dueAt: instant('due_at').notNull().defaultNow(),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
}, table => [index('growth_job_state_due_idx').on(table.state, table.dueAt)])

export const settingsLeases = pgTable('growth_limit_lease', {
  bucket: text().notNull(),
  period: text().notNull(),
  used: amount('used').notNull().default('0'),
}, table => [primaryKey({ columns: [table.bucket, table.period] }), check('growth_limit_nonnegative', sql`${table.used} >= 0`)])
