import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { connection } from './client'
import { readMode } from './config'
import { AppError } from './errors'
import { fingerprint } from './hash'
import { idempotency, records, versions, type Data } from './schema'

export type RecordData<T extends Data = Data> = Omit<typeof records.$inferSelect, 'data'> & { data: T }
type Database = Awaited<ReturnType<typeof connection>>['db']
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type RecordQuery = Database | Transaction

type MutationOptions = { key?: string; actor?: string; allowArchived?: boolean; replaceData?: boolean }
export type CreateOptions = MutationOptions & { id?: string }
export type ListOptions = {
  includeArchived?: boolean
  archived?: boolean
  offset?: number
  limit?: number
  search?: string
  filters?: Record<string, string | number | boolean | null>
  sort?: { field: string; direction?: 'asc' | 'desc' }
}

const uuid = z.uuid()
const recordKind = z.string().regex(/^[a-z][a-z0-9_-]{0,59}$/)
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_:-]{0,79}$/)
const objectData = z.record(z.string(), z.json())

function verifyKind(kind: string) {
  if (!recordKind.safeParse(kind).success) throw new AppError('validation_error', 'Registreringstypen er ugyldig.')
}

function verifyRecordId(id: string) {
  if (!uuid.safeParse(id).success) throw new AppError('not_found', 'Registreringen findes ikke.', 404)
}

function verifyVersion(version: number) {
  if (!Number.isSafeInteger(version) || version < 1) throw new AppError('validation_error', 'Et gyldigt versionsnummer er påkrævet.')
}

function omitUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefined)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => [key, omitUndefined(child)]))
  }
  return value
}

function validate(value: Data): Data {
  const parsed = objectData.safeParse(omitUndefined(value))
  if (!parsed.success) throw new AppError('validation_error', 'Registreringen indeholder ugyldige værdier.')
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > 4_000_000) throw new AppError('payload_too_large', 'Registreringen overskrider størrelsesgrænsen.', 413)
  return parsed.data
}

export { fingerprint, stableJson } from './hash'

export async function withIdempotency<T>(tx: Transaction, namespace: string, key: string | undefined, input: unknown, run: () => Promise<T>): Promise<T> {
  if (key === undefined) return run()
  if (key.length === 0 || key.length > 250 || !/^[\x21-\x7E]+$/.test(key)) {
    throw new AppError('validation_error', 'Genforsøgsnøglen er ugyldig.')
  }
  const identity = `${readMode()}:${namespace}:${key}`
  const hash = fingerprint(input)
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`)
  const [present] = await tx.select().from(idempotency).where(eq(idempotency.key, identity))
  if (present) {
    if (present.fingerprint !== hash) throw new AppError('idempotency_conflict', 'Genforsøgsnøglen er allerede brugt til et andet input.', 409)
    return present.response as T
  }
  const result = await run()
  await tx.insert(idempotency).values({ key: identity, fingerprint: hash, response: result })
  return result
}

function scope(kind: string, id?: string) {
  return and(eq(records.kind, kind), eq(records.dataMode, readMode()), id ? eq(records.id, id) : undefined)
}

export async function list<T extends Data = Data>(kind: string, opts: ListOptions = {}): Promise<RecordData<T>[]> {
  verifyKind(kind)
  const { db } = await connection()
  const conditions: (SQL | undefined)[] = [scope(kind)]
  if (opts.archived === true) conditions.push(isNotNull(records.archivedAt))
  else if (!opts.includeArchived || opts.archived === false) conditions.push(isNull(records.archivedAt))
  const search = opts.search?.trim()
  if (search) {
    const escaped = search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
    conditions.push(or(ilike(sql`${records.data}->>'name'`, `%${escaped}%`), ilike(sql`${records.data}->>'title'`, `%${escaped}%`)))
  }
  for (const [key, value] of Object.entries(opts.filters ?? {})) {
    const field = fieldName.parse(key)
    conditions.push(sql`${records.data} -> ${field} = ${JSON.stringify(value)}::jsonb`)
  }
  const field = opts.sort?.field
  const sort = field === 'createdAt' ? records.createdAt : field === 'version' ? records.version
    : field && field !== 'updatedAt' ? sql`${records.data} -> ${fieldName.parse(field)}` : records.updatedAt
  const direction = opts.sort?.direction === 'asc' ? asc : desc
  const limit = Number.isSafeInteger(opts.limit) ? Math.max(1, Math.min(5000, opts.limit as number)) : 500
  const offset = Number.isSafeInteger(opts.offset) ? Math.max(0, opts.offset as number) : 0
  return await db.select().from(records).where(and(...conditions)).orderBy(direction(sort), asc(records.id)).limit(limit).offset(offset) as RecordData<T>[]
}

async function fetch<T extends Data>(db: RecordQuery, kind: string, id: string): Promise<RecordData<T> | null> {
  const [row] = await db.select().from(records).where(scope(kind, id)).limit(1)
  return (row ?? null) as RecordData<T> | null
}

export async function get<T extends Data = Data>(kind: string, id: string): Promise<RecordData<T> | null> {
  verifyKind(kind)
  verifyRecordId(id)
  const { db } = await connection()
  return fetch<T>(db, kind, id)
}

async function saveHistory(tx: Transaction, row: RecordData, action: 'created' | 'edited' | 'archived' | 'restored', actor: string = 'owner') {
  await tx.insert(versions).values({ recordId: row.id, version: row.version, data: row.data, archivedAt: row.archivedAt, action, actor })
}

export async function createInTransaction<T extends Data = Data>(tx: Transaction, kind: string, data: T, opts: CreateOptions = {}): Promise<RecordData<T>> {
  verifyKind(kind)
  if (opts.id) verifyRecordId(opts.id)
  const value = validate(data)
  return withIdempotency(tx, `create:${kind}`, opts.key, { id: opts.id, value }, async () => {
    const [created] = await tx.insert(records).values({ id: opts.id, kind, data: value, dataMode: readMode() }).onConflictDoNothing().returning()
    if (!created) throw new AppError('record_conflict', 'Registreringen findes allerede.', 409)
    await saveHistory(tx, created, 'created', opts.actor)
    return created as RecordData<T>
  })
}

export async function create<T extends Data = Data>(kind: string, data: T, opts: CreateOptions = {}): Promise<RecordData<T>> {
  const { db } = await connection()
  return db.transaction(tx => createInTransaction(tx, kind, data, opts))
}

async function editInTransaction<T extends Data>(tx: Transaction, kind: string, id: string, version: number, action: 'edited' | 'archived' | 'restored', fields: Data, opts: MutationOptions, restoredVersion?: number): Promise<RecordData<T>> {
  verifyKind(kind)
  verifyRecordId(id)
  verifyVersion(version)
  return withIdempotency(tx, `${action}:${kind}:${id}`, opts.key, { version, fields, restoredVersion, replaceData: opts.replaceData ?? false }, async () => {
    const current = await fetch<T>(tx, kind, id)
    if (!current) throw new AppError('not_found', 'Registreringen findes ikke.', 404)
    if (current.version !== version) throw new AppError('version_conflict', 'En nyere version er gemt. Hent registreringen igen, før du gemmer.', 409, false, { version: [String(current.version)] })
    if (current.archivedAt && action === 'edited' && !opts.allowArchived) throw new AppError('record_archived', 'Gendan registreringen, før den redigeres.', 409)
    let data = action === 'edited' ? validate(opts.replaceData ? fields : { ...current.data, ...fields }) : current.data
    if (restoredVersion !== undefined) {
      verifyVersion(restoredVersion)
      const [selected] = await tx.select().from(versions).where(and(eq(versions.recordId, id), eq(versions.version, restoredVersion)))
      if (!selected) throw new AppError('not_found', 'Den valgte version findes ikke.', 404)
      data = selected.data
    }
    const updatedAt = new Date().toISOString()
    const archivedAt = action === 'archived' ? updatedAt : action === 'restored' ? null : current.archivedAt
    const [saved] = await tx.update(records).set({ data, version: version + 1, archivedAt, updatedAt })
      .where(and(scope(kind, id), eq(records.version, version))).returning()
    if (!saved) throw new AppError('version_conflict', 'En nyere version er gemt. Hent registreringen igen, før du gemmer.', 409)
    await saveHistory(tx, saved, action, opts.actor)
    return saved as RecordData<T>
  })
}

export async function patchInTransaction<T extends Data = Data>(tx: Transaction, kind: string, id: string, version: number, fields: Data, opts: MutationOptions = {}): Promise<RecordData<T>> {
  return editInTransaction<T>(tx, kind, id, version, 'edited', fields, opts)
}

export async function patch<T extends Data = Data>(kind: string, id: string, version: number, fields: Data, opts: MutationOptions = {}): Promise<RecordData<T>> {
  const { db } = await connection()
  return db.transaction(tx => patchInTransaction<T>(tx, kind, id, version, fields, opts))
}

export function archiveInTransaction(tx: Transaction, kind: string, id: string, version: number, opts: MutationOptions = {}): Promise<RecordData> {
  return editInTransaction(tx, kind, id, version, 'archived', {}, opts)
}

export async function archive(kind: string, id: string, version: number, opts: MutationOptions = {}): Promise<RecordData> {
  const { db } = await connection()
  return db.transaction(tx => archiveInTransaction(tx, kind, id, version, opts))
}

export function restoreInTransaction(tx: Transaction, kind: string, id: string, version: number, restoreVersion?: number, opts: MutationOptions = {}): Promise<RecordData> {
  return editInTransaction(tx, kind, id, version, 'restored', {}, opts, restoreVersion)
}

export async function restore(kind: string, id: string, version: number, restoreVersion?: number, opts: MutationOptions = {}): Promise<RecordData> {
  const { db } = await connection()
  return db.transaction(tx => restoreInTransaction(tx, kind, id, version, restoreVersion, opts))
}

export async function history(kind: string, id: string) {
  const current = await get(kind, id)
  if (!current) throw new AppError('not_found', 'Registreringen findes ikke.', 404)
  const { db } = await connection()
  return db.select().from(versions).where(eq(versions.recordId, id)).orderBy(desc(versions.version))
}

export async function duplicate(kind: string, id: string, key?: string): Promise<RecordData> {
  verifyKind(kind)
  verifyRecordId(id)
  const { db } = await connection()
  return db.transaction(tx => withIdempotency(tx, `duplicate:${kind}:${id}`, key, id, async () => {
    const original = await fetch(tx, kind, id)
    if (!original) throw new AppError('not_found', 'Registreringen findes ikke.', 404)
    const data = { ...original.data }
    for (const field of ['name', 'title']) {
      if (typeof data[field] === 'string') data[field] = `${data[field]} (kopi)`
    }
    return createInTransaction(tx, kind, data)
  }))
}

export async function getInTransaction<T extends Data = Data>(tx: Transaction, kind: string, id: string, options: { lock?: boolean } = {}): Promise<RecordData<T> | null> {
  verifyKind(kind)
  verifyRecordId(id)
  if (!options.lock) return fetch<T>(tx, kind, id)
  const [row] = await tx.select().from(records).where(scope(kind, id)).limit(1).for('update')
  return (row ?? null) as RecordData<T> | null
}

export async function pruneExpiredImports(asOf = new Date().toISOString()) {
  const now = z.iso.datetime({ offset: true }).parse(asOf)
  const { db } = await connection()
  return db.transaction(async tx => {
    const expired = await tx.select({ id: records.id }).from(records).where(and(
      scope('import_preview'), sql`${records.createdAt} + interval '24 hours' <= ${now}::timestamptz`,
    )).limit(5_000).for('update', { skipLocked: true })
    const ids = expired.map(row => row.id)
    if (!ids.length) return { pruned: 0 }
    await tx.delete(idempotency).where(and(ilike(idempotency.key, `${readMode()}:import-preview:%`),
      inArray(sql<string>`${idempotency.response} ->> 'id'`, ids)))
    await tx.delete(versions).where(inArray(versions.recordId, ids))
    await tx.delete(records).where(inArray(records.id, ids))
    return { pruned: ids.length }
  })
}

export { exportData } from './export'
