import { asc, eq, ne } from 'drizzle-orm'
import { connection } from './client'
import { readMode } from './config'
import { fingerprint } from './hash'
import * as schema from './schema'

const sensitiveKeys = new Set([
  'email', 'emailaddress', 'rawemail', 'phone', 'phonenumber', 'rawphone', 'password', 'secret',
  'apikey', 'privateapikey', 'privatekey', 'accesstoken', 'refreshtoken', 'clientsecret',
  'authorization', 'session', 'sessiontoken', 'cookie', 'tokenhash', 'databaseurl', 'identityhmackey',
  'appencryptionkey', 'backupencryptionkey', 'googleapplicationcredentials',
])
const rawContact = (value: string) => value
  .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[udeladt email]')
  .replace(/(?<!\w)\+\d{1,3}([ \-]?\d){8,12}(?!\d)/g, '[udeladt telefon]')

export function redactPrivate(value: unknown): unknown {
  if (typeof value === 'string') return rawContact(value)
  if (Array.isArray(value)) return value.map(redactPrivate)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) =>
    sensitiveKeys.has(key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()) ? [] : [[key, redactPrivate(entry)]],
  ))
  return value
}

export async function exportData() {
  const { db } = await connection()
  const tables = await db.transaction(async tx => ({
    owners: await tx.select({ id: schema.owners.id, displayName: schema.owners.displayName, timezone: schema.owners.timezone, locale: schema.owners.locale, createdAt: schema.owners.createdAt }).from(schema.owners),
    records: await tx.select().from(schema.records).where(ne(schema.records.kind, 'import_preview')).orderBy(asc(schema.records.id)),
    record_versions: await tx.select({ recordId: schema.versions.recordId, version: schema.versions.version, data: schema.versions.data, archivedAt: schema.versions.archivedAt, action: schema.versions.action, actor: schema.versions.actor, createdAt: schema.versions.createdAt }).from(schema.versions).innerJoin(schema.records, eq(schema.records.id, schema.versions.recordId)).where(ne(schema.records.kind, 'import_preview')).orderBy(asc(schema.versions.recordId), asc(schema.versions.version)),
    dataset_snapshots: await tx.select().from(schema.snapshots).orderBy(asc(schema.snapshots.id)),
    dataset_partitions: await tx.select().from(schema.currentPartitions).orderBy(asc(schema.currentPartitions.source), asc(schema.currentPartitions.account), asc(schema.currentPartitions.kind), asc(schema.currentPartitions.date)),
    sync_runs: await tx.select().from(schema.sourceRuns).orderBy(asc(schema.sourceRuns.id)),
    media_facts: await tx.select().from(schema.mediaFacts).orderBy(asc(schema.mediaFacts.id)),
    business_facts: await tx.select().from(schema.businessFacts).orderBy(asc(schema.businessFacts.id)),
    search_facts: await tx.select().from(schema.searchFacts).orderBy(asc(schema.searchFacts.id)),
    attributed_facts: await tx.select().from(schema.attributedFacts).orderBy(asc(schema.attributedFacts.id)),
    web_campaign_facts: await tx.select().from(schema.webCampaignFacts).orderBy(asc(schema.webCampaignFacts.id)),
    orders: await tx.select().from(schema.orders).orderBy(asc(schema.orders.id)),
    order_lines: await tx.select().from(schema.orderLines).orderBy(asc(schema.orderLines.orderId), asc(schema.orderLines.sourceLineId)),
    refunds: await tx.select().from(schema.refunds).orderBy(asc(schema.refunds.orderId), asc(schema.refunds.sourceRefundId)),
    visits: await tx.select().from(schema.visits).orderBy(asc(schema.visits.source), asc(schema.visits.sourceScanId)),
    memberships: await tx.select().from(schema.memberships).orderBy(asc(schema.memberships.source), asc(schema.memberships.sourceId)),
    consent_facts: await tx.select().from(schema.consents).orderBy(asc(schema.consents.source), asc(schema.consents.sourceId)),
    guest_events: await tx.select().from(schema.events).orderBy(asc(schema.events.id)),
    job_results: await tx.select({ id: schema.jobs.id, kind: schema.jobs.kind, state: schema.jobs.state, result: schema.jobs.result, errorCode: schema.jobs.errorCode, dueAt: schema.jobs.dueAt, createdAt: schema.jobs.createdAt, updatedAt: schema.jobs.updatedAt }).from(schema.jobs).orderBy(asc(schema.jobs.id)),
  }), { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const exported = Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.map(redactPrivate)]))
  return {
    schema_version: '1.0', data_mode: readMode(), created_at: new Date().toISOString(),
    files: Object.entries(exported).map(([table, rows]) => ({ name: `data.json#${table}`, row_count: rows.length, checksum: `sha256:${fingerprint(rows)}` })),
    tables: exported,
  }
}
