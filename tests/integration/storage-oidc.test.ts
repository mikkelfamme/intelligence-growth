import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { promisify } from 'node:util'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { closeDatabase } from '../../src/db/client'
import { finishLogin, logout, owner, startLogin } from '../../src/server/auth'

const run = promisify(execFile)
const app = 'https://growth.example.test'
const syntheticOwner = 'subject-fixture-mikkel'
const fixtureClient = 'client-fixture'
const fixtureSecret = 'oidc-local-fixture-secret'

function firstCookie(headers: Headers, name: string) {
  return headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0] ?? ''
}

function payload(value: unknown) { return Buffer.from(JSON.stringify(value)).toString('base64url') }

test('G03 authenticates a signed OIDC callback with PKCE, rejects a different subject, and revokes the session on logout', async () => {
  const scratch = await mkdtemp(resolve('work', 'oidc-test-'))
  const database = `intelligence_oidc_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const sourceUrl = new URL(process.env.DATABASE_URL!)
  const databaseUrl = new URL(sourceUrl)
  databaseUrl.pathname = `/${database}`
  const maintenance = new pg.Pool({ connectionString: sourceUrl.href })
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const trusted = getCACertificates('default')
  const records = new Map<string, { nonce: string; codeChallenge: string; subject: string }>()
  let issuer = ''
  let tokenRequests = 0
  let jwksRequests = 0
  const keyFile = join(scratch, 'key.pem')
  const certificateFile = join(scratch, 'certificate.pem')
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certificateFile])
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certificateFile)])
  const provider = createServer({ key, cert }, async (req, res) => {
    const path = new URL(req.url ?? '/', issuer).pathname
    res.setHeader('Content-Type', 'application/json')
    if (path === '/.well-known/openid-configuration') {
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'] }))
      return
    }
    if (path === '/jwks') {
      jwksRequests++
      res.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), use: 'sig', kid: 'fixture-1', alg: 'RS256' }] }))
      return
    }
    if (path !== '/token') { res.statusCode = 404; res.end('{}'); return }
    tokenRequests++
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
    const grantCode = form.get('code') ?? ''
    const pending = records.get(grantCode)
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
    const valid = pending && pending.codeChallenge === challenge && form.get('client_id') === fixtureClient
      && form.get('client_secret') === fixtureSecret && form.get('redirect_uri') === `${app}/auth/callback`
    if (!valid) { res.statusCode = 400; res.end(JSON.stringify({ error: 'invalid_grant' })); return }
    records.delete(grantCode)
    const iat = Math.floor(Date.now() / 1000)
    const unsigned = `${payload({ alg: 'RS256', kid: 'fixture-1' })}.${payload({ iss: issuer, aud: fixtureClient, sub: pending.subject, iat, exp: iat + 120, nonce: pending.nonce, email: 'demo-owner@example.test', email_verified: true })}`
    const token = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), keys.privateKey).toString('base64url')}`
    res.end(JSON.stringify({ id_token: token, token_type: 'Bearer', access_token: 'local-fixture-access', expires_in: 120 }))
  })
  try {
    await new Promise<void>(ready => { provider.listen(0, '127.0.0.1', ready) })
    issuer = `https://127.0.0.1:${(provider.address() as AddressInfo).port}`
    setDefaultCACertificates([...trusted, cert.toString('utf8')])
    await maintenance.query(`create database "${database}"`)
    vi.stubEnv('APP_MODE', 'production')
    vi.stubEnv('DATABASE_URL', databaseUrl.href)
    vi.stubEnv('APP_BASE_URL', app)
    vi.stubEnv('APP_ENCRYPTION_KEY', randomBytes(32).toString('base64'))
    vi.stubEnv('AUTH_ISSUER', issuer)
    vi.stubEnv('AUTH_CLIENT_ID', fixtureClient)
    vi.stubEnv('AUTH_CLIENT_SECRET', fixtureSecret)
    vi.stubEnv('AUTH_CLIENT_AUTH_METHOD', 'client_secret_post')
    vi.stubEnv('OWNER_SUBJECT', syntheticOwner)
    await run(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'])

    async function begin(subject: string) {
      const pending = await startLogin(new Request(`${app}/auth/login?next=%2Fbudget%3Ffrom%3D2026-11-01`))
      expect(pending.status).toBe(303)
      const authorization = new URL(pending.headers.get('location') ?? '')
      expect(authorization.pathname).toBe('/authorize')
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
      const stateCookie = firstCookie(pending.headers, '__Host-growth-oidc')
      expect(stateCookie).toMatch(/^__Host-growth-oidc=/)
      expect(pending.headers.getSetCookie()[0]).toContain('Secure')
      const code = randomUUID()
      records.set(code, { nonce: authorization.searchParams.get('nonce') ?? '', codeChallenge: authorization.searchParams.get('code_challenge') ?? '', subject })
      const callbackUrl = new URL('/auth/callback', app)
      callbackUrl.searchParams.set('code', code)
      callbackUrl.searchParams.set('state', authorization.searchParams.get('state') ?? '')
      return { stateCookie, callbackUrl }
    }

    const initial = await begin(syntheticOwner)
    const altered = new URL(initial.callbackUrl)
    altered.searchParams.set('state', 'cross-origin-forgery')
    await expect(finishLogin(new Request(altered, { headers: { Cookie: initial.stateCookie } }))).rejects.toThrow()
    expect(tokenRequests).toBe(0)
    const signed = await finishLogin(new Request(initial.callbackUrl, { headers: { Cookie: initial.stateCookie } }))
    expect(signed.status).toBe(303)
    expect(signed.headers.get('location')).toBe('/budget?from=2026-11-01')
    const cookie = firstCookie(signed.headers, '__Host-growth-session')
    expect(cookie).toMatch(/^__Host-growth-session=[\w-]{43}$/)
    expect(jwksRequests).toBeGreaterThan(0)
    const guarded = () => owner(new Request(`${app}/api/v1/exports`, { headers: { Cookie: cookie } }))
    expect(await guarded()).toMatchObject({ mode: 'production' })

    const wrong = await begin('another-verified-subject')
    await expect(finishLogin(new Request(wrong.callbackUrl, { headers: { Cookie: wrong.stateCookie } }))).rejects.toMatchObject({ code: 'owner_forbidden', status: 403 })
    expect((await logout(new Request(`${app}/auth/logout`, { method: 'POST', headers: { Origin: app, Cookie: cookie } }))).status).toBe(303)
    await expect(guarded()).rejects.toMatchObject({ code: 'authentication_required', status: 401 })
  } finally {
    setDefaultCACertificates(trusted)
    vi.unstubAllEnvs()
    await closeDatabase()
    provider.closeAllConnections()
    await new Promise<void>(done => { provider.close(() => done()) })
    await maintenance.query(`drop database if exists "${database}"`)
    await maintenance.end()
    await rm(scratch, { recursive: true, force: true })
  }
}, 20_000)
