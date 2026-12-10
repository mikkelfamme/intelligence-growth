import { createHmac } from 'node:crypto'
import { and, asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { profileSchema, type Profile } from '../domain/audiences'
import { connection } from './client'
import { AppError } from './errors'
import { consents, memberships, orderLines, orders, refunds, visits } from './schema'
import { type Transaction } from './store'

const text = z.string().min(1).max(300)
const currency = z.string().regex(/^[A-Z]{3}$/)
const money = z.string().regex(/^\d{1,16}(?:\.\d{1,8})?$/)
const day = z.iso.date()
const timestamp = z.iso.datetime({ offset: true })
const orderState = z.enum(['paid', 'partial_refund', 'refunded', 'cancelled', 'pending'])
const membershipState = z.enum(['active', 'expired', 'cancelled', 'pending'])
const consentState = z.enum(['granted', 'withdrawn', 'denied', 'unknown'])
const subject = {
  buyerExternalId: text.optional(), buyerKey: z.string().regex(/^[A-Za-z0-9._-]{1,32}:[A-Za-z0-9_-]{43}$/).optional(),
  identityNamespace: text.optional(),
}

export const ticketOrderSchema = z.object({
  ...subject, source: text, sourceOrderId: text, orderAt: timestamp, currency, amount: money, state: orderState,
  market: text.nullish(), geography: text.nullish(), contribution: z.string().regex(/^-?\d{1,16}(?:\.\d{1,8})?$/).nullish(), completeHistory: z.boolean().optional(),
  lines: z.array(z.object({
    sourceLineId: text, product: text.nullish(), quantity: z.number().int().positive(), price: money,
    taxBasis: text.default('unknown'), bookedFor: day.nullish(), ticketRef: text.nullish(),
  })).max(300).optional(),
  refunds: z.array(z.object({
    sourceRefundId: text, sourceLineId: text.nullish(), amount: money, occurredAt: timestamp,
    state: z.enum(['processed','pending','failed']).default('processed'), quantity: z.number().int().nonnegative().nullish(),
  })).max(300).optional(),
}).refine(row => Boolean(row.buyerKey) !== Boolean(row.buyerExternalId), 'Angiv én køberreference.')

export const ticketFactsSchema = z.object({
  orders: z.array(ticketOrderSchema).max(20_000).default([]),
  visits: z.array(z.object({ source: text, sourceScanId: text, ticketRef: text, occurredAt: timestamp, definition: z.enum(['entry', 'reentry', 'unknown']) })).max(20_000).default([]),
  memberships: z.array(z.object({ ...subject, source: text, sourceId: text, product: text, from: day, to: day, status: membershipState })
    .refine(row => row.from <= row.to && Boolean(row.buyerKey) !== Boolean(row.buyerExternalId))).max(20_000).default([]),
  consents: z.array(z.object({ ...subject, source: text, sourceId: text, channel: text, purpose: text, status: consentState, effectiveAt: timestamp })
    .refine(row => Boolean(row.buyerKey) !== Boolean(row.buyerExternalId))).max(20_000).default([]),
})

type IdentityInput = { source: string; buyerKey?: string; buyerExternalId?: string; identityNamespace?: string }
function identity(row: IdentityInput) {
  const version = process.env.IDENTITY_HMAC_KEY_VERSION ?? '1'
  if (!/^[a-zA-Z0-9._-]{1,32}$/.test(version)) throw new AppError('setup_required', 'Nøgleversionen til pseudonymisering er ugyldig.', 503)
  if (row.buyerKey) return { buyerId: row.buyerKey, keyVersion: row.buyerKey.split(':')[0] ?? version }
  const encoded = process.env.IDENTITY_HMAC_KEY ?? ''
  const key = /^[a-zA-Z0-9+/_-]{43}=?$/.test(encoded) ? Buffer.from(encoded, 'base64') : Buffer.alloc(0)
  if (key.length !== 32) throw new AppError('setup_required', 'Ordreimport kræver en særskilt HMAC-nøgle.', 503)
  const keyHash = createHmac('sha256', key).update(JSON.stringify([version, row.identityNamespace ?? row.source, 'subject', row.buyerExternalId])).digest('base64url')
  return { buyerId: `${version}:${keyHash}`, keyVersion: version }
}

export async function putTicketData(input: z.input<typeof ticketFactsSchema>, transaction?: Transaction) {
  const value = ticketFactsSchema.safeParse(input)
  if (!value.success) throw new AppError('validation_error', 'Ordre- eller billetdata matcher ikke kontrakten.', 422, false,
    Object.fromEntries(value.error.issues.map(issue => [issue.path.join('.'), [issue.message]])))
  const { data } = value
  async function put(tx: Transaction) {
    const ids: Array<{ id: string; sourceOrderId: string }> = []
    for (const { lines, refunds: credit, identityNamespace, buyerExternalId, buyerKey, ...row } of data.orders) {
      const calculated = identity({ source: row.source, identityNamespace, buyerExternalId, buyerKey })
      const fields = { ...row, ...calculated }
      const [saved] = await tx.insert(orders).values(fields).onConflictDoUpdate({
        target: [orders.source, orders.sourceOrderId], set: fields,
        setWhere: and(eq(orders.buyerId, calculated.buyerId), eq(orders.currency, row.currency)),
      }).returning({ id: orders.id })
      if (!saved) throw new AppError('order_identity_conflict', 'En eksisterende ordre har en anden køber eller valuta.', 409)
      ids.push({ id: saved.id, sourceOrderId: row.sourceOrderId })
      for (const line of lines ?? []) {
        await tx.insert(orderLines).values({ orderId: saved.id, ...line }).onConflictDoUpdate({ target: [orderLines.orderId, orderLines.sourceLineId], set: line })
      }
      for (const refund of credit ?? []) {
        await tx.insert(refunds).values({ orderId: saved.id, ...refund }).onConflictDoUpdate({ target: [refunds.orderId, refunds.sourceRefundId], set: refund })
      }
    }
    for (const entry of data.visits) await tx.insert(visits).values(entry).onConflictDoUpdate({ target: [visits.source, visits.sourceScanId], set: entry })
    for (const { identityNamespace, buyerExternalId, buyerKey, ...entry } of data.memberships) {
      const { buyerId } = identity({ source: entry.source, identityNamespace, buyerExternalId, buyerKey })
      await tx.insert(memberships).values({ ...entry, buyerId }).onConflictDoUpdate({ target: [memberships.source, memberships.sourceId], set: { ...entry, buyerId } })
    }
    for (const { identityNamespace, buyerExternalId, buyerKey, ...entry } of data.consents) {
      const { buyerId: profile } = identity({ source: entry.source, identityNamespace, buyerExternalId, buyerKey })
      await tx.insert(consents).values({ ...entry, profile }).onConflictDoNothing({ target: [consents.source, consents.sourceId] })
    }
    return { orders: ids, scans: data.visits.length, memberships: data.memberships.length, consents: data.consents.length }
  }
  if (transaction) return put(transaction)
  const { db } = await connection()
  return db.transaction(put)
}

const iso = (text: string) => new Date(text).toISOString()

function groupBy<T>(rows: T[], group: (row: T) => string) {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    const key = group(row)
    const earlier = result.get(key) ?? []
    earlier.push(row)
    result.set(key, earlier)
  }
  return result
}

export async function readProfiles(): Promise<Profile[]> {
  const { db } = await connection()
  const rows = await db.transaction(async tx => {
    const buyers = await tx.select().from(orders).orderBy(asc(orders.orderAt))
    const lines = await tx.select({ buyerId: orders.buyerId, source: orders.source, ...orderLineColumns }).from(orderLines).innerJoin(orders, eq(orders.id, orderLines.orderId))
    const credit = await tx.select().from(refunds).where(eq(refunds.state, 'processed'))
    const scans = await tx.select({ buyerId: orders.buyerId, occurredAt: visits.occurredAt }).from(visits)
      .innerJoin(orderLines, eq(visits.ticketRef, orderLines.ticketRef))
      .innerJoin(orders, and(eq(orders.id, orderLines.orderId), eq(orders.source, visits.source))).where(eq(visits.definition, 'entry'))
    const card = await tx.select().from(memberships)
    const permission = await tx.select().from(consents).orderBy(asc(consents.effectiveAt), asc(consents.observedAt))
    return { buyers, lines, credit, scans, card, permission }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const byBuyer = groupBy(rows.buyers, row => row.buyerId)
  const byOrder = groupBy(rows.lines, row => row.orderId)
  const byRefundOrder = groupBy(rows.credit, row => row.orderId)
  const byVisit = groupBy(rows.scans, row => row.buyerId)
  const byMembership = groupBy(rows.card, row => row.buyerId)
  const byConsent = groupBy(rows.permission, row => row.profile)
  const identifiers = new Set([...byBuyer.keys(), ...byMembership.keys(), ...byConsent.keys()])
  return [...identifiers].map(id => {
    const recordedOrders = byBuyer.get(id)
    const latest = recordedOrders?.at(-1)
    const observedVisits = byVisit.get(id)
    return profileSchema.parse({
      id, market: latest?.market, geography: latest?.geography,
      completeOrderHistory: Boolean(recordedOrders?.length && recordedOrders.every(row => row.completeHistory)),
      orders: recordedOrders?.map(row => {
        const orderRefunds = byRefundOrder.get(row.id) ?? []
        return {
          id: row.id, at: iso(row.orderAt), status: row.state, amount: row.amount, contribution: row.contribution,
          currency: row.currency, market: row.market,
          lines: byOrder.get(row.id)?.map(line => {
            const relevant = orderRefunds.filter(credit => credit.sourceLineId === line.sourceLineId)
            const refundedQuantity = relevant.length && relevant.every(credit => credit.quantity !== null)
              ? Math.min(line.quantity, relevant.reduce((total, credit) => total + (credit.quantity ?? 0), 0)) : orderRefunds.length ? null : 0
            return { product: line.product, quantity: line.quantity, refundedQuantity, visitDate: line.bookedFor }
          }),
          refunds: orderRefunds.map(item => ({ id: item.sourceRefundId, amount: item.amount, at: iso(item.occurredAt) })),
        }
      }),
      visits: observedVisits ? [...new Set(observedVisits.map(row => iso(row.occurredAt)))].map(at => ({ at, verified: true })) : undefined,
      memberships: byMembership.get(id)?.map(row => ({ product: row.product, validFrom: row.from, validTo: row.to, status: row.status })),
      consents: byConsent.get(id)?.map(row => ({ channel: row.channel, purpose: row.purpose, status: row.status, at: iso(row.effectiveAt) })),
    })
  })
}

const orderLineColumns = { orderId: orderLines.orderId, sourceLineId: orderLines.sourceLineId, product: orderLines.product, quantity: orderLines.quantity, bookedFor: orderLines.bookedFor }

export async function retentionCandidates(before: string) {
  const upper = timestamp.parse(before)
  const { db } = await connection()
  const [candidate] = await db.select({ orders: sql<string>`count(*)` }).from(orders).where(sql`${orders.orderAt} < ${upper}::timestamptz`)
  return { orders: Number(candidate?.orders ?? 0), before: upper }
}
