import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { NextRequest } from 'next/server'
import { Pool } from 'pg'
import { afterAll, afterEach, expect, test, vi } from 'vitest'
import manifest from '../../package.json'
import { closeDatabase } from '../../src/db/client'
import { readMedia } from '../../src/db/facts'
import { get, list } from '../../src/db/store'
import { authenticationConfigured, owner, startLogin } from '../../src/server/auth'
import { apiRequest } from '../../src/server/api'
import { stopBoss } from '../../src/server/queue'
import { runSourceSync } from '../../src/server/sources-service'
import { workspaceSyncRange } from '../../src/server/workspace-live'

const base = 'http://127.0.0.1:47321'
const token = randomBytes(32).toString('base64url')
const cookie = `growth-desktop=${token}`
const installedInstance = 'desktop-auth-integration'

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
afterAll(closeDatabase)

function desktop(profile: 'workspace' | 'demo' = 'workspace') {
  vi.stubEnv('APP_MODE', profile === 'workspace' ? 'development' : 'demo')
  vi.stubEnv('APP_BASE_URL', base)
  vi.stubEnv('GROWTH_DESKTOP_PROFILE', profile)
  vi.stubEnv('GROWTH_DESKTOP_TOKEN', token)
  vi.stubEnv('APP_DEMO_INSTANCE', installedInstance)
}

function localRequest(headers: HeadersInit = {}, origin = base) {
  return new Request(`${origin}/api/v1/system`, { headers })
}

function call(path: string, json?: unknown) {
  const headers = new Headers({ Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' })
  if (json !== undefined) {
    headers.set('Origin', base)
    headers.set('Content-Type', 'application/json')
  }
  return apiRequest(new Request(`${base}/api/v1/${path}`, {
    method: json === undefined ? 'GET' : 'POST',
    headers,
    body: json === undefined ? undefined : JSON.stringify(json),
  }), path.split('/'))
}

async function isolatedDatabase(run: () => Promise<void>) {
  const name = `growth_desktop_auth_${randomUUID().replaceAll('-', '')}`
  const database = new URL(process.env.DATABASE_URL!)
  const admin = new Pool({ connectionString: database.href })
  database.pathname = `/${name}`
  try {
    await admin.query(`create database "${name}"`)
    vi.stubEnv('DATABASE_URL', database.href)
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'])
    await run()
  } finally {
    try {
      await stopBoss()
      await closeDatabase()
      await admin.query(`drop database if exists "${name}"`)
    } finally {
      await admin.end()
    }
  }
}

test('G03 installed access requires one valid desktop cookie before API reads and downloads', async () => {
  desktop()
  const invalidCookies = [undefined, 'growth-desktop=short', `growth-desktop=${randomBytes(32).toString('base64url')}`, `${cookie}; ${cookie}`]
  for (const value of invalidCookies) {
    const headers = new Headers({ 'X-Growth-Desktop-Token': token })
    if (value) headers.set('Cookie', value)
    const response = await apiRequest(new Request(`${base}/api/v1/imports/template?kind=budget&token=${token}`, { headers }), ['imports', 'template'])
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'desktop_session_required' } })
    expect(response.headers.get('Content-Disposition')).toBeNull()
  }
})

test('G03 a desktop cookie authorizes only the exact loopback origin', async () => {
  desktop()
  for (const [name, value] of [
    ['Host', '127.0.0.1:47322'],
    ['X-Forwarded-Host', 'localhost:47321'],
    ['X-Forwarded-Proto', 'https'],
    ['X-Forwarded-Port', '47322'],
    ['Origin', 'https://example.test'],
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Site', 'same-site'],
  ]) {
    await expect(owner(localRequest({ Cookie: cookie, [name]: value }))).rejects.toMatchObject({ code: 'local_access_required', status: 403 })
  }
  await expect(owner(localRequest({ Cookie: cookie }, 'http://localhost:47321'))).rejects.toMatchObject({ code: 'local_access_required', status: 403 })
  await expect(owner(new Request(`${base}/api/v1/actions`, { method: 'POST', headers: { Cookie: cookie } })))
    .rejects.toMatchObject({ code: 'invalid_origin', status: 403 })
})

test('G03 an incomplete or invalid desktop configuration fails closed before portable fallback', async () => {
  desktop('demo')
  for (const tokenValue of [undefined, '', 'too-short', `${token}\n`]) {
    vi.stubEnv('GROWTH_DESKTOP_TOKEN', tokenValue)
    expect(authenticationConfigured()).toBe(false)
    await expect(owner(localRequest())).rejects.toMatchObject({ code: 'setup_required', status: 503 })
  }
  vi.stubEnv('GROWTH_DESKTOP_TOKEN', token)
  vi.stubEnv('GROWTH_DESKTOP_PROFILE', undefined)
  await expect(owner(localRequest({ Cookie: cookie }))).rejects.toMatchObject({ code: 'setup_required', status: 503 })
  vi.stubEnv('GROWTH_DESKTOP_PROFILE', 'workspace')
  await expect(owner(localRequest({ Cookie: cookie }))).rejects.toMatchObject({ code: 'setup_required', status: 503 })
  vi.stubEnv('APP_MODE', 'development')
  vi.stubEnv('APP_BASE_URL', 'http://localhost:47321')
  await expect(owner(localRequest({ Cookie: cookie }))).rejects.toMatchObject({ code: 'setup_required', status: 503 })
})

test('G03/G04 a valid desktop cookie cannot read a database with another mode identity', async () => {
  desktop()
  await expect(owner(localRequest({ Cookie: cookie }))).rejects.toMatchObject({ code: 'database_mode_mismatch', status: 503 })
})

test('G03 production still requires OIDC with desktop settings and cookie present', async () => {
  desktop()
  const production = 'https://growth.example.test'
  vi.stubEnv('APP_MODE', 'production')
  vi.stubEnv('APP_BASE_URL', production)
  vi.stubEnv('AUTH_ISSUER', 'https://login.example.test')
  vi.stubEnv('AUTH_CLIENT_ID', 'ordinary-client')
  vi.stubEnv('AUTH_CLIENT_SECRET', 'test-canary')
  vi.stubEnv('OWNER_SUBJECT', 'configured-owner')
  vi.stubEnv('APP_ENCRYPTION_KEY', randomBytes(32).toString('base64'))
  expect(authenticationConfigured()).toBe(true)
  await expect(owner(localRequest({ Cookie: cookie }, production))).rejects.toMatchObject({ code: 'authentication_required', status: 401 })
})

test('G03/G04/G08 the installed workspace exposes its identity and accepts explicit local imports', async () => {
  desktop()
  await isolatedDatabase(async () => {
    const response = await call('system')
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const result = await response.json()
    expect(result).toMatchObject({ data: {
      desktopProfile: 'workspace', demoInstance: installedInstance,
      appVersion: manifest.version, authenticationConfigured: true, web: 'working',
    }, meta: { data_mode: 'development' } })
    expect(Math.abs(Date.now() - Date.parse(result.data.asOf))).toBeLessThan(10_000)
    expect(JSON.stringify(result)).not.toContain(token)
    const authority = new URL(base).host
    const nextRequest = new NextRequest(`${base}/api/v1/system`, { headers: {
      Cookie: cookie, Host: authority, 'X-Forwarded-Host': authority, 'X-Forwarded-Proto': 'http', 'X-Forwarded-Port': new URL(base).port,
    } })
    await expect(owner(nextRequest)).resolves.toEqual({ id: 'development-mikkel', mode: 'development' })
    await expect(startLogin(new Request(`${base}/auth/login`))).rejects.toMatchObject({ code: 'not_found', status: 404 })
    expect(await list('budget')).toEqual([])

    const preview = await call('imports/preview', {
      kind: 'budget', defaultCurrency: 'DKK', filename: 'budget.csv',
      text: 'id;navn;beløb;fra;til\ndesktop-budget;Lokal medieplan;1.234,50;01-12-2026;31-12-2026',
    })
    expect(preview.status).toBe(201)
    const receipt = await preview.json()
    expect(receipt).toMatchObject({ data: { new: 1, rejected: 0 } })
    const commit = await call(`imports/${receipt.data.id}/commit`, {})
    expect(commit.status).toBe(200)
    expect(await list('budget')).toMatchObject([{ data: { name: 'Lokal medieplan', budget: '1234.50', currency: 'DKK' } }])
  })
})

test('G04 installed and portable demo remain demo, with an explicit realtime option', async () => {
  desktop('demo')
  vi.stubEnv('DEMO_USE_REAL_TIME', 'true')
  vi.stubEnv('GROWTH_WORKSPACE_LIVE_SOURCES', 'true')
  await isolatedDatabase(async () => {
    await expect(owner(localRequest())).rejects.toMatchObject({ code: 'desktop_session_required', status: 401 })
    const result = await (await call('system')).json()
    expect(result).toMatchObject({ data: { desktopProfile: 'demo', demoInstance: installedInstance }, meta: { data_mode: 'demo' } })
    expect((await call('connections/workspace')).status).toBe(404)
    expect(Math.abs(Date.now() - Date.parse(result.data.asOf))).toBeLessThan(10_000)

    vi.stubEnv('GROWTH_DESKTOP_PROFILE', undefined)
    vi.stubEnv('GROWTH_DESKTOP_TOKEN', undefined)
    await expect(owner(localRequest())).resolves.toEqual({ id: 'demo-mikkel', mode: 'demo' })
    const portable = await (await apiRequest(localRequest(), ['system'])).json()
    expect(portable).toMatchObject({ data: { demoInstance: installedInstance }, meta: { data_mode: 'demo' } })
    expect(portable.data.desktopProfile).toBeUndefined()
  })
})

test('G03/G12 the Windows live flow requires credentials and preserves a published partition across denial and retry', async () => {
  desktop()
  vi.stubEnv('GROWTH_WORKSPACE_LIVE_SOURCES', 'true')
  vi.stubEnv('LOCALAPPDATA', undefined)
  vi.stubEnv('OPENAI_ADS_API_KEY', undefined)
  await isolatedDatabase(async () => {
    const options = await (await call('connections/workspace')).json()
    expect(options.data.items).toContainEqual(expect.objectContaining({ provider: 'bigquery', active: false, live: false, missing: expect.any(Array) }))
    expect((await call('connections/workspace', { provider: 'bigquery', action: 'sync' })).status).toBe(409)
    expect(await list('connection')).toEqual([])

    const secret = 'fixture-connector-key-never-in-api'
    vi.stubEnv('OPENAI_ADS_API_KEY', secret)
    const day = workspaceSyncRange(new Date().toISOString()).to
    const range = { from: day, to: day }
    const response = await call('connections/workspace', { provider: 'openai_ads', action: 'sync', range })
    expect(response.status).toBe(202)
    const [row] = await list('connection')
    const account = { id: 'adacct_fixture', timezone: 'Europe/Copenhagen', currency_code: 'DKK' }
    const insight = { readable_time: day, timezone: account.timezone, campaign_id: 'campaign_fixture', campaign_name: 'Fixture',
      ad_account_id: account.id, impressions: 20, clicks: 3, spend: '9.25', conversions: 0,
      order_created_attributed_sales: 0, order_created_attributed_sales_currency: 'DKK' }
    const fetcher = vi.fn<typeof fetch>()
    const successful = () => fetcher.mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(Response.json({ data: [insight], has_more: false }))
    vi.stubGlobal('fetch', fetcher)
    successful()
    await expect(runSourceSync(row, range, 'development')).resolves.toMatchObject({ coveredTo: day, media: 1, source: 'provider' })
    const stored = await readMedia({ source: 'openai_ads' })
    expect(stored).toMatchObject([{ spend: '9.25000000', currency: 'DKK', accountId: account.id }])

    fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }))
    await expect(runSourceSync((await get('connection', row.id))!, range, 'development')).rejects.toMatchObject({ code: 'missing_scope' })
    expect(await readMedia({ source: 'openai_ads' })).toStrictEqual(stored)
    expect(await get('connection', row.id)).toMatchObject({ data: { status: 'missing_permission', nextScheduledAt: null } })
    successful()
    await runSourceSync((await get('connection', row.id))!, range, 'development')
    expect(await readMedia({ source: 'openai_ads' })).toHaveLength(1)
    const status = await (await call('connections/workspace')).json()
    expect(status.data.items).toContainEqual(expect.objectContaining({ provider: 'openai_ads', active: true, live: true, coveredTo: day }))
    expect(JSON.stringify(status)).not.toContain(secret)
    expect((await call('connections/workspace', { provider: 'openai_ads', action: 'pause' })).status).toBe(200)
    expect(await get('connection', row.id)).toMatchObject({ data: { status: 'paused' } })
  })
})
