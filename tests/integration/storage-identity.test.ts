import { randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, expect, test, vi } from 'vitest'
import { closeDatabase, connection } from '../../src/db/client'
import { owners } from '../../src/db/schema'
import { owner, bindVerifiedOwner, guardOrigin, finishLogin } from '../../src/server/auth'

const local = 'http://127.0.0.1:3000'
const request = (path: string, options?: RequestInit) => new Request(new URL(path, local), options)

afterAll(closeDatabase)
afterEach(() => vi.unstubAllEnvs())

test('G03/G04 production and demo access cannot be selected by query, header, or forged token', async () => {
  vi.stubEnv('APP_BASE_URL', local)
  expect(await owner(request('/api/v1/exports'))).toMatchObject({ id: 'test-mikkel', mode: 'test' })
  await expect(owner(new Request('https://unexpected.example/api/v1/exports'))).rejects.toMatchObject({ code: 'local_access_required', status: 403 })
  await expect(owner(request('/api/v1/exports', { headers: { 'X-Forwarded-Host': 'unexpected.example' } }))).rejects.toMatchObject({ code: 'local_access_required' })
  vi.stubEnv('APP_MODE', 'production')
  vi.stubEnv('APP_BASE_URL', 'https://growth.example.test')
  vi.stubEnv('AUTH_ISSUER', '')
  const forged = new Request('https://growth.example.test/api/v1/exports?demo=true', { headers: { 'X-Owner-Id': 'test-mikkel' } })
  await expect(owner(forged)).rejects.toMatchObject({ code: 'setup_required', status: 503 })
  vi.stubEnv('AUTH_ISSUER', 'https://login.example.test')
  vi.stubEnv('AUTH_CLIENT_ID', 'ordinary-client')
  vi.stubEnv('AUTH_CLIENT_SECRET', 'test-canary')
  vi.stubEnv('OWNER_SUBJECT', 'configured-owner')
  vi.stubEnv('APP_ENCRYPTION_KEY', randomBytes(32).toString('base64'))
  await expect(owner(forged)).rejects.toMatchObject({ code: 'authentication_required', status: 401 })
  await expect(finishLogin(new Request('https://growth.example.test/auth/callback?code=fake&state=invalid'))).rejects.toMatchObject({ code: 'login_expired', status: 401 })
  await expect(connection()).rejects.toMatchObject({ code: 'database_mode_mismatch' })
})

test('G03 clamps owner by issuer/subject and only provisions with verified configured email', async () => {
  const issuer = 'https://login.example.test'
  const email = 'owner@example.test'
  const subject = 'test-owner-subject'
  const { db } = await connection()
  const clearFixture = () => db.delete(owners).where(and(eq(owners.issuer, issuer), eq(owners.subject, subject)))
  await clearFixture()
  try {
    await expect(bindVerifiedOwner({ iss: issuer, sub: subject, email, email_verified: false }, { issuer, email })).rejects.toMatchObject({ code: 'owner_forbidden' })
    const result = await bindVerifiedOwner({ iss: issuer, sub: subject, email, email_verified: true }, { issuer, email })
    expect(result.subject).toBe(subject)
    const continued = await bindVerifiedOwner({ iss: issuer, sub: subject, email: 'new-address@example.test' }, { issuer, email })
    expect(continued.id).toBe(result.id)
    await expect(bindVerifiedOwner({ iss: issuer, sub: 'different', email, email_verified: true }, { issuer, email })).rejects.toMatchObject({ code: 'owner_forbidden' })
    await expect(bindVerifiedOwner({ iss: 'https://other.example.test', sub: subject, email, email_verified: true }, { issuer, email })).rejects.toMatchObject({ code: 'owner_forbidden' })
  } finally {
    await clearFixture()
  }
})

test('G03 local origin protected on mutations', () => {
  vi.stubEnv('APP_BASE_URL', local)
  expect(() => guardOrigin(request('/api/v1/actions', { method: 'POST' }))).toThrow()
  expect(() => guardOrigin(request('/api/v1/actions', { method: 'POST', headers: { Origin: 'https://wrong.example.test' } }))).toThrow()
  expect(() => guardOrigin(request('/api/v1/actions', { method: 'POST', headers: { Origin: local, 'Sec-Fetch-Site': 'cross-site' } }))).toThrow()
  expect(() => guardOrigin(request('/api/v1/actions', { method: 'POST', headers: { Origin: local } }))).not.toThrow()
})
