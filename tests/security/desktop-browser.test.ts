import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openBrowserWorkspace, redeemBrowserWorkspace } from '../../src/server/auth'

const host = '127.0.0.1:8757'
const base = `http://${host}`
const url = `${base}/auth/desktop-browser`

function localSession() {
  const code = randomBytes(32).toString('base64url')
  const token = randomBytes(32).toString('base64url')
  vi.stubEnv('APP_MODE', 'development')
  vi.stubEnv('APP_BASE_URL', base)
  vi.stubEnv('GROWTH_DESKTOP_PROFILE', 'workspace')
  vi.stubEnv('GROWTH_DESKTOP_TOKEN', token)
  vi.stubEnv('GROWTH_DESKTOP_BROWSER', 'true')
  vi.stubEnv('GROWTH_DESKTOP_BROWSER_DIGEST', createHash('sha256').update(code).digest('hex'))
  vi.stubEnv('GROWTH_DESKTOP_BROWSER_EXPIRES', String(Date.now() + 60000))
  return { code, token }
}

function claim(body: string, overrides: Record<string, string> = {}) {
  return redeemBrowserWorkspace(new Request(url, { method: 'POST', body, headers: {
    host, origin: base, 'content-length': String(Buffer.byteLength(body)), ...overrides,
  } }))
}

afterEach(() => vi.unstubAllEnvs())

describe('Standalone Windows workspace browser login', () => {
  it('only serves bootstrap HTML to the explicit loopback workspace', async () => {
    const { code, token } = localSession()
    const response = openBrowserWorkspace(new Request(url, { headers: { host, 'sec-fetch-site': 'none' } }))
    const page = await response.text()
    expect(page).toContain('history.replaceState')
    expect(page).not.toContain(code)
    expect(page).not.toContain(token)
    expect(response.headers.get('Content-Security-Policy')).toMatch(/script-src 'nonce-/)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(() => openBrowserWorkspace(new Request(url, { headers: { host: 'external.example' } })))
      .toThrow(expect.objectContaining({ status: 403 }))
    for (const mode of ['production', 'demo', 'test']) {
      vi.stubEnv('APP_MODE', mode)
      await expect(claim(code)).rejects.toMatchObject({ status: 404 })
    }
    vi.stubEnv('APP_MODE', 'development')
    vi.stubEnv('GROWTH_DESKTOP_BROWSER', undefined)
    await expect(claim(code)).rejects.toMatchObject({ status: 404 })
  })

  it('rejects other origins, credentials of the wrong size and expired one-time codes', async () => {
    const { code } = localSession()
    await expect(claim(code, { origin: 'http://127.0.0.1:4444', 'sec-fetch-site': 'same-site' })).rejects.toMatchObject({ status: 403 })
    await expect(claim(code, { 'x-forwarded-host': 'external.example' })).rejects.toMatchObject({ status: 403 })
    await expect(claim('x'.repeat(44))).rejects.toMatchObject({ status: 401 })
    await expect(claim('x'.repeat(43))).rejects.toMatchObject({ status: 401 })
    vi.stubEnv('GROWTH_DESKTOP_BROWSER_EXPIRES', String(Date.now() - 1))
    await expect(claim(code)).rejects.toMatchObject({ status: 401 })
  })

  it('redeems exactly once even when two requests present the same code', async () => {
    const { code, token } = localSession()
    const [a, b] = await Promise.allSettled([claim(code), claim(code)])
    const success = [a, b].find(result => result.status === 'fulfilled')
    const denied = [a, b].find(result => result.status === 'rejected')
    expect(success?.value.status).toBe(204)
    expect(success?.value.headers.get('Set-Cookie')).toBe(`growth-desktop=${token}; Path=/api/v1; HttpOnly; SameSite=Strict`)
    expect(success?.value.headers.get('Cache-Control')).toBe('no-store')
    expect(denied?.reason).toMatchObject({ status: 401 })
    expect(process.env.GROWTH_DESKTOP_BROWSER_DIGEST).toBeUndefined()
  })
})
