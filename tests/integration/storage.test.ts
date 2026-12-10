import { randomUUID } from 'node:crypto'
import { count, eq } from 'drizzle-orm'
import { afterAll, describe, expect, test } from 'vitest'
import { closeDatabase, connection } from '../../src/db/client'
import { publishSnapshot, readBusiness, readCoverage, readEvents, readMedia, recordSourceFailure } from '../../src/db/facts'
import { archive, create, createInTransaction, duplicate, exportData, get, history, list, patch, pruneExpiredImports, restore, withIdempotency } from '../../src/db/store'
import { records, searchFacts, versions, idempotency } from '../../src/db/schema'
import { putTicketData, readProfiles } from '../../src/db/tickets'
import { keywordResearch } from '../../src/server/keywords'

const date = '2026-11-25'
const now = '2026-11-25T15:00:00.000Z'

afterAll(closeDatabase)

describe('isolated PostgreSQL storage', () => {
  test('G05/G06/G07 optimistic edit, persist, archive, duplicate, restore and audit', async () => {
    const key = randomUUID()
    const original = await create('storage_test_action', { title: `Håndtering af måler dækning ${key}`, amount: '15.02', status: 'new' }, { key })
    const retry = await create('storage_test_action', { status: 'new', amount: '15.02', title: original.data.title }, { key })
    expect(retry.id).toBe(original.id)
    const different = await create('storage_test_action', { title: 'Andet input' }, { key }).catch(error => error)
    expect(different).toMatchObject({ code: 'idempotency_conflict', status: 409 })
    const edits = await Promise.allSettled([
      patch('storage_test_action', original.id, 1, { status: 'done' }, { actor: 'mikkel' }),
      patch('storage_test_action', original.id, 1, { status: 'closed' }, { actor: 'mikkel' }),
    ])
    expect(edits.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(edits.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'version_conflict', status: 409 } })
    const persisted = await get('storage_test_action', original.id)
    expect(persisted?.version).toBe(2)
    const archived = await archive('storage_test_action', original.id, 2)
    expect(archived.archivedAt).toBeTruthy()
    expect(await list('storage_test_action', { search: key })).toHaveLength(0)
    expect(await list('storage_test_action', { search: key, archived: true })).toHaveLength(1)
    const reverted = await restore('storage_test_action', original.id, 3, 1)
    expect(reverted).toMatchObject({ version: 4, data: { status: 'new' }, archivedAt: null })
    const copy = await duplicate('storage_test_action', original.id, key)
    expect(copy.id).not.toBe(original.id)
    expect(copy.data.title).toBe(`${original.data.title} (kopi)`)
    expect((await history('storage_test_action', original.id)).map(row => row.action)).toEqual(['restored', 'archived', 'edited', 'created'])
  })

  test('G08 receipt replay and rollback of multirecord operation', async () => {
    const { db } = await connection()
    const key = randomUUID()
    const id = randomUUID()
    const batch = (fail: boolean) => db.transaction(tx => withIdempotency(tx, 'example-import', key, { id }, async () => {
      const first = await createInTransaction(tx, 'storage_import_row', { name: 'Første række', amount: '12.53' }, { id })
      if (fail) throw new Error('timeout before commit')
      return { applied: [first.id] }
    }))
    await expect(batch(true)).rejects.toThrow('timeout before commit')
    expect(await get('storage_import_row', id)).toBeNull()
    const receipt = await batch(false)
    expect(receipt.applied).toEqual([id])
    expect(await batch(true)).toEqual(receipt)
    expect((await history('storage_import_row', id)).length).toBe(1)
  })

  test('import staging expires with history and preview receipt while commit receipts remain', async () => {
    const { db } = await connection()
    const version = randomUUID()
    const preview = await db.transaction(tx => withIdempotency(tx, 'import-preview', version, {}, () => createInTransaction(tx, 'import_preview', { rows: ['staging-contents'] })))
    await db.update(records).set({ createdAt: '2026-11-20T01:00:00.000Z' }).where(eq(records.id, preview.id))
    const ownExport = await exportData()
    expect(JSON.stringify(ownExport)).not.toContain('staging-contents')
    expect((await pruneExpiredImports('2026-11-22T01:00:00.000Z')).pruned).toBeGreaterThanOrEqual(1)
    expect(await get('import_preview', preview.id)).toBeNull()
    expect(await db.select().from(versions).where(eq(versions.recordId, preview.id))).toHaveLength(0)
    expect(await db.select().from(idempotency).where(eq(idempotency.key, `test:import-preview:${version}`))).toHaveLength(0)
  })

  test('G15 invalid source batches preserve the serving and locked snapshots', async () => {
    const source = `fixture-${randomUUID()}`
    const range = { start: date, end: date }
    const row = { source, accountId: 'account', date, externalId: 'campaign-a', funding: 'cash' as const, channel: 'search', spend: '1000.005001', currency: 'DKK', impressions: 187500, clicks: 1000 }
    const initial = await publishSnapshot(source, range, { media: [row] }, { observedAt: now })
    const repeated = await publishSnapshot(source, range, { media: [{ ...row, observedAt: '2026-11-25T15:01:00.000Z' }] }, { observedAt: '2026-11-25T15:01:00.000Z' })
    expect(repeated.snapshotId).toBe(initial.snapshotId)
    await expect(publishSnapshot(source, range, { media: [row, { ...row, spend: '1' }] })).rejects.toMatchObject({ code: 'invalid_grain' })
    await expect(publishSnapshot(source, range, { media: [{ ...row, date: 'bogus' }] })).rejects.toMatchObject({ code: 'schema_changed' })
    await recordSourceFailure(source, range, 'incomplete_pagination', '2026-11-25T15:02:00.000Z')
    expect(await readMedia({ source })).toMatchObject([{ spend: '1000.00500100', snapshotId: initial.snapshotId, quality: 'ok' }])
    expect((await readCoverage({ source }))[0]).toMatchObject({ rowCount: 1, lastErrorCode: 'incomplete_pagination', coverage: 'complete' })
    const revised = await publishSnapshot(source, range, { media: [{ ...row, spend: '1400' }] }, { observedAt: '2026-11-25T16:00:00.000Z' })
    expect((await readMedia({ source }))[0]).toMatchObject({ spend: '1400.00000000', snapshotId: revised.snapshotId })
    expect((await readMedia({ snapshotId: initial.snapshotId }))[0]).toMatchObject({ spend: '1000.00500100' })
  })

  test('BigQuery search uses the complete snapshot across a period containing over 100,000 rows', async () => {
    const property = 'https://www.akvarium.example/bulk-test-fixture/'
    const range = { start: '2025-12-01', end: '2026-03-05' }
    const finalRow = 100_001
    const search = Array.from({ length: finalRow + 1 }, (_, index) => ({
      source: 'search_console_bulk_fixture', accountId: property, property, grain: 'query' as const,
      date: index === finalRow ? range.end : range.start,
      query: index === 0 || index === finalRow ? 'History marker' : `Test search ${index}`,
      clicks: 1, impressions: index === finalRow ? 10 : 5, position: index === finalRow ? '10' : '7',
    }))
    await expect(publishSnapshot('bigquery', range, { search })).rejects.toMatchObject({ code: 'schema_changed' })
    const published = await publishSnapshot('bigquery', range, { search }, { fields: { source: 'provider' } })
    const { db } = await connection()
    const [stored] = await db.select({ rows: count() }).from(searchFacts).where(eq(searchFacts.snapshotId, published.snapshotId))
    expect(published.rowCount).toBe(finalRow + 1)
    expect(stored.rows).toBe(published.rowCount)
    const research = await keywordResearch({ property, from: range.start, to: range.end, q: 'history marker' }, 'test')
    expect(research).toMatchObject({ limited: false, totalObserved: 1, observed: [{
      query: 'History marker', impressions: 15, clicks: 2, position: 9,
      dataRange: { from: range.start, to: range.end }, snapshots: [published.snapshotId],
    }] })
  }, 90_000)

  test('søgeord sorteres på tværs af hele perioden, før visningen begrænses', async () => {
    const property = 'https://www.akvarium.example/sorteringsproeve/'
    const source = 'search_console'
    const range = { start: '2026-03-01', end: '2026-03-02' }
    const base = { source, accountId: property, property, grain: 'query' as const, date: range.start }
    const search = [
      ...Array.from({ length: 60 }, (_, index) => ({
        ...base, query: `Test ${index}`, impressions: 100 + index, clicks: 20, position: '7',
      })),
      { ...base, query: 'Åbningsdag', impressions: 10, clicks: 0, position: '3' },
      { ...base, query: 'Åbningsdag', date: range.end, impressions: 10, clicks: 0, position: '5' },
      { ...base, query: 'Billetguide', impressions: 20, clicks: 0, position: '4' },
      { ...base, query: 'Tallene mangler', impressions: null, clicks: null, position: null },
    ]
    await publishSnapshot(source, range, { search })
    const filters = { property, from: range.start, to: range.end }
    const original = await keywordResearch(filters, 'test')
    expect(original).toMatchObject({ totalObserved: 63, sort: null })
    expect(original.observed).toHaveLength(60)
    expect(original.observed.map(item => item.query)).not.toContain('Billetguide')

    for (const keywordSort of ['impressions', 'clicks', 'ctr', 'position']) {
      const sorted = await keywordResearch({ ...filters, keywordSort, keywordDirection: 'asc' }, 'test')
      expect(sorted).toMatchObject({ totalObserved: 63, sort: { field: keywordSort, direction: 'asc' } })
      expect(sorted.observed.slice(0, 2)).toMatchObject([
        { query: 'Billetguide', impressions: 20, clicks: 0, ctr: 0, position: 4 },
        { query: 'Åbningsdag', impressions: 20, clicks: 0, ctr: 0, position: 4 },
      ])
    }

    for (const keywordDirection of ['asc', 'desc']) {
      const sorted = await keywordResearch({ ...filters, exclude: 'Test', keywordSort: 'clicks', keywordDirection }, 'test')
      expect(sorted.observed.map(item => item.query)).toEqual(['Billetguide', 'Åbningsdag', 'Tallene mangler'])
    }
  })

  test('web behaviour, business outcomes and canonical event retries remain distinct', async () => {
    const source = `fixture-${randomUUID()}`
    const event = { source, sourceEventId: 'e1', type: 'order_paid' as const, occurredAt: now, subjectKey: 'test-key', properties: { product: 'day-ticket' } }
    const common = { source, accountId: 'a', date, orders: null, revenue: null, scans: null, currency: 'DKK' }
    const facts = { business: [
      { ...common, outcomeType: 'business_actual' as const, orders: 1, revenue: '250' },
      { ...common, outcomeType: 'observed_web' as const, sessions: 4, observedTransactions: 2 },
    ], events: [event] }
    await publishSnapshot(source, { start: date, end: date }, facts, { observedAt: now })
    await publishSnapshot(source, { start: date, end: date }, facts, { observedAt: now })
    const business = await readBusiness({ source })
    expect(business).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcomeType: 'business_actual', orders: 1, revenue: '250.00000000', observedTransactions: null }),
      expect.objectContaining({ outcomeType: 'observed_web', orders: null, revenue: null, observedTransactions: 2 }),
    ]))
    expect(await readEvents({ source })).toMatchObject([{ occurredAt: now, sourceEventId: 'e1' }])
  })

  test('N11/N12 persistence retains original purchase, line-specific refund, visit and grant', async () => {
    const source = `tickets-${randomUUID()}`
    const buyerExternalId = randomUUID()
    const order = {
      source, buyerExternalId, sourceOrderId: 'order-a', orderAt: now, currency: 'DKK', amount: '500', state: 'partial_refund' as const,
      lines: [{ sourceLineId: 'day', product: 'day_ticket', quantity: 2, price: '250.00', ticketRef: 'scoped-ticket' }],
      refunds: [{ sourceRefundId: 'refund', sourceLineId: 'day', amount: '200.00', occurredAt: '2026-11-26T14:00:00.000Z', quantity: 1 }],
    }
    const input = { orders: [order], visits: [{ source, sourceScanId: 'scan-a', ticketRef: 'scoped-ticket', definition: 'entry' as const, occurredAt: now }],
      memberships: [{ source, buyerExternalId, sourceId: 'card-a', from: date, to: '2027-11-24', product: 'aarskort', status: 'active' as const }],
      consents: [{ source, buyerExternalId, sourceId: 'grant-a', channel: 'email', purpose: 'marketing', status: 'granted' as const, effectiveAt: now }],
    }
    const first = await putTicketData(input)
    expect((await putTicketData(input)).orders[0]?.id).toBe(first.orders[0]?.id)
    const profile = (await readProfiles()).find(person => person.orders?.some(item => item.id === first.orders[0]?.id))
    expect(profile).toMatchObject({
      orders: [{ amount: '500.00000000', lines: [{ product: 'day_ticket', quantity: 2, refundedQuantity: 1 }], refunds: [{ amount: '200.00000000' }] }],
      visits: [{ at: now, verified: true }], memberships: [{ product: 'aarskort', status: 'active' }],
      consents: [{ channel: 'email', status: 'granted' }],
    })
    expect(profile?.id).not.toContain(buyerExternalId)
    await putTicketData({ orders: [{ ...order, state: 'refunded', refunds: [{ sourceRefundId: 'remainder', sourceLineId: 'day', amount: '300', occurredAt: now, quantity: 1 }] }] })
    const updated = (await readProfiles()).find(item => item.id === profile?.id)
    expect(updated?.orders?.[0]).toMatchObject({ amount: '500.00000000', status: 'refunded', lines: [{ refundedQuantity: 2 }] })
    expect(updated?.orders?.[0]?.refunds).toHaveLength(2)
  })

  test('G51 export removes contact and credential canaries and keeps checksums', async () => {
    const secret = `secret-canary-${randomUUID()}`
    const email = `${randomUUID()}@example.test`
    await create('storage_export_row', { name: 'Sikker eksport', privateApiKey: secret, text: `Kontakt: ${email}` })
    const data = await exportData()
    expect(data.files.find(item => item.name === 'data.json#records')?.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(JSON.stringify(data)).not.toContain(secret)
    expect(JSON.stringify(data)).not.toContain(email)
    expect(data.tables).not.toHaveProperty('sessions')
  })
})
