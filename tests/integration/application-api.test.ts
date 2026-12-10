import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, expect, test, vi } from 'vitest'
import { closeDatabase, connection } from '../../src/db/client'
import { list } from '../../src/db/store'
import { apiRequest } from '../../src/server/api'
import { generateExport } from '../../src/server/exports'
import { stopBoss } from '../../src/server/queue'
import { localQuotaDates, reserveQuota } from '../../src/server/quota'
import { openUpload } from '../../src/server/upload-security'

const local = process.env.APP_BASE_URL ?? 'http://127.0.0.1:3000'

type ApiCall = { method?: 'GET' | 'POST' | 'PATCH'; json?: unknown; headers?: HeadersInit; base?: string }
async function call(path: string, options: ApiCall = {}) {
  const { method = 'GET', json, headers, base = local } = options
  const target = new URL(`/api/v1/${path}`, base)
  const requestHeaders = new Headers(headers)
  if (json !== undefined) requestHeaders.set('Content-Type', 'application/json')
  if (method !== 'GET' && !requestHeaders.has('Origin')) requestHeaders.set('Origin', new URL(base).origin)
  return apiRequest(new Request(target, { method, headers: requestHeaders, body: json === undefined ? undefined : JSON.stringify(json) }), target.pathname.split('/').slice(3))
}

const body = async <T = unknown>(response: Response) => await response.json() as { data: T; meta: { data_mode: string }; error?: { code: string } }

afterEach(() => vi.unstubAllEnvs())
afterAll(async () => { await stopBoss(); await closeDatabase() })

test('G08 API imports Danish CSV and replays exactly one receipt after a response is lost', async () => {
  const key = randomUUID()
  const name = `Julens medieplan – ${key}`
  const upload = { kind: 'budget', defaultCurrency: 'DKK', filename: 'plan.csv', text: `id;navn;beløb;fra;til\n${key};${name};1.234,50;01-12-2026;31-12-2026\nproblem-${key};Ugyldig række;100;31-15-2026;31-12-2026` }
  const previewResponse = await call('imports/preview', { method: 'POST', json: upload, headers: { 'Idempotency-Key': key } })
  expect(previewResponse.status).toBe(201)
  const preview = await body<{ id: string; new: number; rejected: number; rows: unknown[] }>(previewResponse)
  expect(preview.meta.data_mode).toBe('test')
  expect(preview.data).toMatchObject({ new: 1, rejected: 1, rows: [
    { index: 2, state: 'new', data: { name, budget: '1234.50', currency: 'DKK', from: '2026-12-01', to: '2026-12-31' } },
    { index: 3, state: 'rejected' },
  ] })
  expect((await body<{ id: string }>(await call('imports/preview', { method: 'POST', json: upload, headers: { 'Idempotency-Key': key } }))).data.id).toBe(preview.data.id)
  const wrongRetry = await call('imports/preview', { method: 'POST', json: { ...upload, text: `${upload.text}\nnew;Row;10;01-12-2026;31-12-2026` }, headers: { 'Idempotency-Key': key } })
  expect(wrongRetry.status).toBe(409)
  const endpoint = `imports/${preview.data.id}/commit`
  const refused = await call(endpoint, { method: 'POST', json: {} })
  expect(refused.status).toBe(422)
  expect((await body(refused)).error?.code).toBe('partial_import_requires_confirmation')
  expect(await list('budget', { search: key })).toHaveLength(0)
  const commit = () => call(endpoint, { method: 'POST', json: { allowPartial: true, rows: [2] }, headers: { 'Idempotency-Key': `${key}-commit` } })
  const first = await commit()
  expect(first.status).toBe(200)
  await first.body?.cancel() // The database committed before the client received its receipt.
  const receipt = await body<{ committedAt: string }>(await commit())
  expect(receipt.data).toMatchObject({ id: preview.data.id, imported: 1, unchanged: 0, rejected: [3] })
  expect((await body(await commit())).data).toEqual(receipt.data)
  expect(await list('budget', { search: key })).toMatchObject([{ version: 1, data: { name, budget: '1234.50' } }])
})

test('G03/G04 access checks run before private API reads or downloads, and downloads enforce checksums', async () => {
  const directory = await mkdtemp(resolve('work', 'api-export-test-'))
  vi.stubEnv('APP_EXPORT_DIR', directory)
  const id = randomUUID()
  try {
    await generateExport(id)
    const path = `exports/${id}/download`
    const result = await call(path)
    expect(result.status).toBe(200)
    expect(result.headers.get('Cache-Control')).toBe('no-store')
    expect(result.headers.get('X-Robots-Tag')).toContain('noindex')
    expect(result.headers.get('Content-Disposition')).toMatch(/attachment/)
    expect(await result.json()).toMatchObject({ data_mode: 'test', schema_version: '1.0' })
    const denied = await call(path, { headers: { 'X-Forwarded-Host': 'untrusted.example.test' } })
    expect(denied.status).toBe(403)
    expect((await body(denied)).error?.code).toBe('local_access_required')
    await writeFile(join(directory, `${id}.json`), 'altered output')
    const tampered = await call(path)
    expect(tampered.status).toBe(410)
    expect((await body(tampered)).error?.code).toBe('export_unavailable')

    const prod = 'https://product.example.test'
    const forged = { base: prod, headers: { 'X-Owner-Id': 'test-mikkel', 'X-App-Mode': 'demo' } }
    vi.stubEnv('APP_MODE', 'production')
    vi.stubEnv('APP_BASE_URL', prod)
    vi.stubEnv('AUTH_ISSUER', '')
    const setup = await call(`${path}?demo=true`, forged)
    expect(setup.status).toBe(503)
    expect((await body(setup)).error?.code).toBe('setup_required')
    vi.stubEnv('AUTH_ISSUER', 'https://idp.example.test')
    vi.stubEnv('AUTH_CLIENT_ID', 'fixture')
    vi.stubEnv('AUTH_CLIENT_SECRET', 'fixture-only')
    vi.stubEnv('OWNER_SUBJECT', 'owner-fixture')
    vi.stubEnv('APP_ENCRYPTION_KEY', randomBytes(32).toString('base64'))
    for (const privatePath of [`${path}?demo=true`, 'overview?fixture=true']) {
      const unauthorized = await call(privatePath, forged)
      expect(unauthorized.status).toBe(401)
      expect((await body(unauthorized)).error?.code).toBe('authentication_required')
      expect(unauthorized.headers.get('Content-Disposition')).toBeNull()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('local mutation guard checks the configured port and never accepts a cross-site origin', async () => {
  const incorrect = new URL(local)
  incorrect.port = incorrect.port === '65534' ? '65533' : '65534'
  const action = { title: `Bevarer handlingen ${randomUUID()}`, status: 'new' }
  const cases: HeadersInit[] = [{ Origin: incorrect.origin }, { Origin: new URL(local).origin, 'Sec-Fetch-Site': 'cross-site' }]
  for (const headers of cases) {
    const refused = await call('actions', { method: 'POST', json: action, headers })
    expect(refused.status).toBe(403)
    expect((await body(refused)).error?.code).toBe('invalid_origin')
  }
  const success = await call('actions', { method: 'POST', json: action })
  expect(success.status).toBe(201)
  expect((await body(success)).data).toMatchObject({ version: 1, data: action })
})

test('G46 concurrent quota reservations are atomic and the Copenhagen window crosses midnight', async () => {
  const tag = randomUUID()
  const day = localQuotaDates(new Date('2027-03-27T23:30:00.000Z')).day
  expect(day).toBe('2027-03-28')
  const daily = `quota-${tag}-daily`
  const monthly = `quota-${tag}-monthly`
  const proposals = await Promise.allSettled(Array.from({ length: 8 }, () => reserveQuota([
    { resource: monthly, window: '2027-03', amount: 2, limit: 10 },
    { resource: daily, window: day, amount: 6, limit: 10 },
  ])))
  expect(proposals.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(proposals.filter(item => item.status === 'rejected')).toHaveLength(7)
  for (const item of proposals) if (item.status === 'rejected') expect(item.reason).toMatchObject({ code: 'cost_limit', status: 429 })
  const { pool } = await connection()
  const reads = await pool.query<{ bucket: string; used: string }>('select bucket, used from growth_limit_lease where bucket in ($1,$2) order by bucket', [daily, monthly])
  expect(reads.rows).toEqual([{ bucket: daily, used: '6.00000000' }, { bucket: monthly, used: '2.00000000' }])
  const earlier = `aa-${tag}-rollback`
  await expect(reserveQuota([{ resource: earlier, window: day, amount: 1, limit: 2 }, { resource: daily, window: day, amount: 5, limit: 10 }])).rejects.toMatchObject({ code: 'cost_limit' })
  expect((await pool.query('select used from growth_limit_lease where bucket=$1', [earlier])).rows).toHaveLength(0)
})

test('G51 a queued JSON upload persists only ciphertext and a whitelist of intended import options', async () => {
  const key = randomUUID()
  const canary = `upload-plaintext-${randomUUID()}`
  const text = `id;navn;dato;note\n1;Prøve;2026-11-24;${canary}${'u'.repeat(260_000)}`
  const input = { kind: 'context', text, filename: 'stor-upload.csv', ignored: 'not-runtime-options' }
  const proposal = () => call('imports/preview', { method: 'POST', json: input, headers: { 'Idempotency-Key': key } })
  const accepted = await proposal()
  expect(accepted.status).toBe(202)
  const first = await body<{ job_id: string }>(accepted)
  expect((await body<{ job_id: string }>(await proposal())).data.job_id).toBe(first.data.job_id)
  const { pool } = await connection()
  const result = await pool.query<{ payload: { bytes: string; options: unknown; filename: string } }>('select payload from growth_job where id=$1', [first.data.job_id])
  const persisted = result.rows[0]?.payload
  expect(persisted).toMatchObject({ filename: 'stor-upload.csv', options: { kind: 'context' } })
  expect(JSON.stringify(persisted).includes(canary)).toBe(false)
  expect(persisted?.options).toEqual({ kind: 'context' })
  expect(openUpload(persisted.bytes).toString('utf8') === text).toBe(true)
})
