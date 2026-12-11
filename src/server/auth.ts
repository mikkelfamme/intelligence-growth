import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, gt, lte, sql } from 'drizzle-orm'
import * as oidc from 'openid-client'
import { z } from 'zod'
import { connection } from '../db/client'
import { loopback, readMode, type DataMode } from '../db/config'
import { AppError } from '../db/errors'
import { owners, sessions } from '../db/schema'
import { iapEnabled, iapSettings, iapUser } from './iap'

const TTL_SECONDS = 8 * 60 * 60
const STATE_SECONDS = 10 * 60
const tokenPattern = /^[a-zA-Z0-9_-]{43}$/
const stateShape = z.object({ verifier: z.string(), nonce: z.string(), state: z.string(), next: z.string(), expires: z.number().int() })

/** email er kun sat under IAP, hvor den er verificeret via IAP's signerede JWT. */
export interface Owner { id: string; mode: DataMode; email?: string }
type DesktopProfile = 'workspace' | 'demo'
interface DesktopSettings { profile: DesktopProfile; base: URL; token: string }
interface Settings {
  base: URL
  issuer: string
  clientId: string
  clientSecret: string
  subject?: string
  email?: string
  key: Buffer
  basic: boolean
}

function configuredBase(env: NodeJS.ProcessEnv = process.env): URL {
  try {
    const base = new URL(env.APP_BASE_URL ?? '')
    if (!['http:', 'https:'].includes(base.protocol) || base.pathname !== '/' || base.username || base.password || base.hash || base.search) throw new Error()
    return base
  } catch {
    throw new AppError('setup_required', 'Opsætning kræves. Angiv appens adresse i APP_BASE_URL.', 503)
  }
}

function desktopSettings(mode: DataMode): DesktopSettings | undefined {
  const { GROWTH_DESKTOP_PROFILE: profile, GROWTH_DESKTOP_TOKEN: token, APP_BASE_URL: address } = process.env
  if (mode === 'production' || (profile === undefined && token === undefined)) return
  const profileMatchesMode = (profile === 'workspace' && mode === 'development') || (profile === 'demo' && mode === 'demo')
  if (!profileMatchesMode || token?.length !== 43 || !tokenPattern.test(token)
    || !address || address !== address.trim() || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(address)) {
    throw new AppError('setup_required', 'Opsætning kræves. Åbn programmet fra Windows for at få adgang til det lokale arbejdsrum.', 503)
  }
  return { profile, base: configuredBase(), token }
}

export function desktopProfile(): DesktopProfile | undefined {
  return desktopSettings(readMode())?.profile
}

function authSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const base = configuredBase(env)
  const issuer = env.AUTH_ISSUER?.trim()
  const clientId = env.AUTH_CLIENT_ID?.trim()
  const clientSecret = env.AUTH_CLIENT_SECRET
  const subject = env.OWNER_SUBJECT?.trim() || undefined
  const email = env.OWNER_EMAIL?.trim().toLowerCase() || undefined
  const rawKey = env.APP_ENCRYPTION_KEY ?? ''
  const key = /^[A-Za-z0-9+/_-]{43}=?$/.test(rawKey) ? Buffer.from(rawKey, 'base64') : Buffer.alloc(0)
  try {
    if (!issuer || !clientId || !clientSecret || (!subject && !email) || key.length !== 32) throw new Error()
    const provider = new URL(issuer)
    if (provider.protocol !== 'https:' || provider.username || provider.password || provider.hash || provider.search) throw new Error()
    if (readMode(env) === 'production' && base.protocol !== 'https:') throw new Error()
    if (base.protocol === 'http:' && !loopback(base.hostname)) throw new Error()
  } catch {
    throw new AppError('setup_required', 'Opsætning kræves. Angiv OIDC-udsteder, klient, ejeridentitet, servernøgle og appadresse.', 503)
  }
  return { base, issuer, clientId, clientSecret, subject, email, key, basic: env.AUTH_CLIENT_AUTH_METHOD === 'client_secret_basic' }
}

export function authenticationConfigured(): boolean {
  try {
    const mode = readMode()
    if (desktopSettings(mode)) return true
    if (mode === 'demo' || mode === 'test') return loopback(configuredBase().hostname)
    if (iapEnabled()) { iapSettings(); configuredBase(); return true }
    authSettings()
    return true
  } catch {
    return false
  }
}

function hostOf(value: string): string | undefined {
  try { return new URL(`http://${value}`).hostname } catch { return undefined }
}

function requireLoopbackRequest(request: Request) {
  const base = configuredBase()
  const target = new URL(request.url)
  const host = request.headers.get('host')
  const forwardedHost = request.headers.get('x-forwarded-host')
  if (!loopback(base.hostname) || !loopback(target.hostname)
    || (host && !loopback(hostOf(host) ?? '')) || (forwardedHost && !loopback(hostOf(forwardedHost) ?? ''))) {
    throw new AppError('local_access_required', 'Demonstration og test kræver lokal adgang.', 403)
  }
}

export function guardOrigin(request: Request): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
  if (request.headers.get('origin') !== configuredBase().origin || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new AppError('invalid_origin', 'Forespørgslen kommer fra en anden adresse.', 403)
  }
}

function cookieName(base: URL, purpose: 'session' | 'oidc'): string {
  return `${base.protocol === 'https:' ? '__Host-' : ''}growth-${purpose}`
}

function cookie(request: Request, name: string): string | undefined {
  const matching = (request.headers.get('cookie') ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`))
  return matching.length === 1 ? matching[0].slice(name.length + 1) : undefined
}

function requireDesktopOrigin(request: Request, base: URL): void {
  const target = new URL(request.url)
  const port = base.port || '80'
  const host = request.headers.get('host')
  const forwardedHost = request.headers.get('x-forwarded-host')
  const forwardedProto = request.headers.get('x-forwarded-proto')
  const forwardedPort = request.headers.get('x-forwarded-port')
  const origin = request.headers.get('origin')
  const fetchSite = request.headers.get('sec-fetch-site')
  // Next.js normalizes loopback request URLs to localhost. Require the exact HTTP authority in that case.
  const normalizedLoopback = target.hostname === 'localhost' && target.protocol === base.protocol && target.port === base.port
    && host === base.host && forwardedHost === base.host && forwardedProto === 'http' && forwardedPort === port
  if ((target.origin !== base.origin && !normalizedLoopback)
    || (host !== null && host !== base.host)
    || (forwardedHost !== null && forwardedHost !== base.host)
    || (forwardedProto !== null && forwardedProto !== 'http')
    || (forwardedPort !== null && forwardedPort !== port)
    || (origin !== null && origin !== base.origin)
    || (fetchSite !== null && !['same-origin', 'none'].includes(fetchSite))) {
    throw new AppError('local_access_required', 'Forespørgslen skal komme fra det åbne Windows-program.', 403)
  }
}

function requireDesktopRequest(request: Request, { base, token }: DesktopSettings): void {
  requireDesktopOrigin(request, base)
  const supplied = cookie(request, 'growth-desktop')
  if (supplied?.length !== 43 || !tokenPattern.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
    throw new AppError('desktop_session_required', 'Åbn programmet fra Windows igen for at få adgang.', 401)
  }
}

function setCookie(headers: Headers, settings: Settings, purpose: 'session' | 'oidc', value: string, seconds: number) {
  headers.append('Set-Cookie', `${cookieName(settings.base, purpose)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${settings.base.protocol === 'https:' ? '; Secure' : ''}`)
}

function tokenDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function browserWorkspace(request: Request): DesktopSettings {
  if (readMode() !== 'development' || process.env.GROWTH_DESKTOP_BROWSER !== 'true') {
    throw new AppError('not_found', 'Lokal browserstart bruges til Windows-arbejdsrummet.', 404)
  }
  const settings = desktopSettings('development')
  if (!settings || settings.profile !== 'workspace' || request.headers.get('host') !== settings.base.host) {
    throw new AppError('local_access_required', 'Åbn arbejdsrummet fra Start-Arbejdsrum.cmd.', 403)
  }
  requireDesktopOrigin(request, settings.base)
  return settings
}

export function openBrowserWorkspace(request: Request): Response {
  browserWorkspace(request)
  const nonce = randomBytes(16).toString('base64')
  const html = `<!doctype html><html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Åbner dit arbejdsrum</title></head>
<body><main><h1>Intelligence &amp; Growth</h1><p id="status" role="status">Åbner dit lokale arbejdsrum …</p></main>
<script nonce="${nonce}">
  const code = location.hash.slice(1)
  history.replaceState(null, '', location.pathname)
  const failed = () => { document.getElementById('status').textContent = 'Start arbejdsrummet igen fra Start-Arbejdsrum.cmd.' }
  if (/^[A-Za-z0-9_-]{43}$/.test(code)) {
    fetch(location.pathname, { method: 'POST', body: code, credentials: 'same-origin' })
      .then(result => result.ok ? location.replace('/overview') : failed(), failed)
  } else { failed() }
</script></body></html>`
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  } })
}

export async function redeemBrowserWorkspace(request: Request): Promise<Response> {
  const settings = browserWorkspace(request)
  guardOrigin(request)
  const invalid = () => new AppError('desktop_session_required', 'Åbn arbejdsrummet igen fra Start-Arbejdsrum.cmd.', 401)
  if (request.headers.get('content-length') !== '43') throw invalid()
  const code = await request.text()
  const expected = process.env.GROWTH_DESKTOP_BROWSER_DIGEST ?? ''
  const expires = Number(process.env.GROWTH_DESKTOP_BROWSER_EXPIRES)
  if (code.length !== 43 || !tokenPattern.test(code) || !/^[a-f0-9]{64}$/.test(expected)
    || !Number.isSafeInteger(expires) || expires <= Date.now()
    || !timingSafeEqual(Buffer.from(tokenDigest(code), 'hex'), Buffer.from(expected, 'hex'))) throw invalid()
  // Check and consume after reading the request with no await between them.
  delete process.env.GROWTH_DESKTOP_BROWSER_DIGEST
  delete process.env.GROWTH_DESKTOP_BROWSER_EXPIRES
  return new Response(null, { status: 204, headers: {
    'Set-Cookie': `growth-desktop=${settings.token}; Path=/api/v1; HttpOnly; SameSite=Strict`,
    'Cache-Control': 'no-store',
  } })
}

export async function owner(request: Request): Promise<Owner> {
  const mode = readMode()
  const desktop = desktopSettings(mode)
  guardOrigin(request)
  if (desktop || mode === 'demo' || mode === 'test') {
    if (desktop) requireDesktopRequest(request, desktop)
    else requireLoopbackRequest(request)
    await connection()
    return { id: `${mode}-owner`, mode }
  }
  if (iapEnabled()) {
    // Cloud Run bag IAP: Google har logget brugeren ind; appen verificerer IAP's signerede JWT.
    const user = await iapUser(request)
    return { id: user.id, mode, email: user.email }
  }
  const settings = authSettings()
  const token = cookie(request, cookieName(settings.base, 'session'))
  if (!token || !tokenPattern.test(token)) throw new AppError('authentication_required', 'Log ind som appens ejer.', 401)
  const { db } = await connection()
  const [person] = await db.select({ id: owners.id, subject: owners.subject }).from(sessions)
    .innerJoin(owners, eq(owners.id, sessions.ownerId))
    .where(and(eq(sessions.tokenHash, tokenDigest(token)), gt(sessions.expiresAt, new Date().toISOString()), eq(owners.issuer, settings.issuer)))
  if (!person || (settings.subject && person.subject !== settings.subject)) throw new AppError('authentication_required', 'Login er udløbet. Log ind igen.', 401)
  return { id: person.id, mode }
}

export interface VerifiedClaims { iss?: unknown; sub?: unknown; email?: unknown; email_verified?: unknown }

/** Called only after the configured OIDC client has validated the ID token. */
export async function bindVerifiedOwner(claims: VerifiedClaims, settings: Pick<Settings, 'issuer' | 'subject' | 'email'>) {
  if (claims.iss !== settings.issuer || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 400) {
    throw new AppError('owner_forbidden', 'Login matcher ikke appens ejer.', 403)
  }
  const subject = claims.sub
  if (settings.subject && subject !== settings.subject) throw new AppError('owner_forbidden', 'Login matcher ikke appens ejer.', 403)
  const { db } = await connection()
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('growth-single-owner', 0))`)
    const [current] = await tx.select().from(owners).where(eq(owners.singleton, true))
    if (current) {
      if (current.issuer !== settings.issuer || current.subject !== subject) throw new AppError('owner_forbidden', 'Login matcher ikke appens ejer.', 403)
      return current
    }
    if (!settings.subject && (!settings.email || claims.email_verified !== true || typeof claims.email !== 'string' || claims.email.trim().toLowerCase() !== settings.email)) {
      throw new AppError('owner_forbidden', 'Login matcher ikke appens verificerede ejeradresse.', 403)
    }
    const [created] = await tx.insert(owners).values({ issuer: settings.issuer, subject }).returning()
    return created
  })
}

function encodeState(state: z.infer<typeof stateShape>, settings: Settings): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', settings.key, iv)
  cipher.setAAD(Buffer.from(`growth-oidc:${settings.base.origin}`))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')
}

function decodeState(value: string | undefined, settings: Settings) {
  try {
    if (!value || value.length > 4096 || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error()
    const encrypted = Buffer.from(value, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', settings.key, encrypted.subarray(0, 12))
    decipher.setAAD(Buffer.from(`growth-oidc:${settings.base.origin}`))
    decipher.setAuthTag(encrypted.subarray(12, 28))
    const state = stateShape.parse(JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8')))
    if (state.expires <= Date.now()) throw new Error()
    return state
  } catch {
    throw new AppError('login_expired', 'Loginforsøget er udløbet. Start login igen.', 401)
  }
}

let provider: { key: string; discovered: Promise<oidc.Configuration> } | undefined
function oidcConfig(settings: Settings): Promise<oidc.Configuration> {
  const key = tokenDigest(JSON.stringify([settings.issuer, settings.clientId, settings.clientSecret, settings.basic]))
  if (provider?.key !== key) {
    const discovered = oidc.discovery(new URL(settings.issuer), settings.clientId, settings.clientSecret,
      settings.basic ? oidc.ClientSecretBasic(settings.clientSecret) : oidc.ClientSecretPost(settings.clientSecret),
      { execute: [oidc.enableNonRepudiationChecks], timeout: 10 })
    provider = { key, discovered }
    discovered.catch(() => {
      if (provider?.discovered === discovered) provider = undefined
    })
  }
  return provider.discovered
}

const redirectHeaders = (location: string) => new Headers({ Location: location, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' })
const callback = (settings: Settings) => new URL('/auth/callback', settings.base)

function internalPath(value: string | null, base: URL) {
  if (!value?.startsWith('/') || value.length > 1000 || value.startsWith('//') || value.includes('\\')) return '/overview'
  const target = new URL(value, base)
  if (target.origin !== base.origin || target.pathname.startsWith('/auth/')) return '/overview'
  return `${target.pathname}${target.search}${target.hash}`
}

function externalLoginSettings(): Settings {
  const mode = readMode()
  if (mode === 'demo' || mode === 'test' || desktopSettings(mode)) throw new AppError('not_found', 'Eksternt login bruges i det private miljø.', 404)
  return authSettings()
}

export async function startLogin(request: Request): Promise<Response> {
  // Bag IAP er brugeren allerede logget ind af Google, når forespørgslen når appen.
  if (iapEnabled()) return Response.redirect(new URL('/overview', request.url), 303)
  const settings = externalLoginSettings()
  const config = await oidcConfig(settings)
  const verifier = oidc.randomPKCECodeVerifier()
  const state = oidc.randomState()
  const nonce = oidc.randomNonce()
  const next = internalPath(new URL(request.url).searchParams.get('next'), settings.base)
  const authorization = oidc.buildAuthorizationUrl(config, {
    scope: 'openid email', code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
    redirect_uri: callback(settings).href, state, nonce,
  })
  const headers = redirectHeaders(authorization.href)
  setCookie(headers, settings, 'oidc', encodeState({ verifier, nonce, state, next, expires: Date.now() + STATE_SECONDS * 1000 }, settings), STATE_SECONDS)
  return new Response(null, { status: 303, headers })
}

export async function finishLogin(request: Request): Promise<Response> {
  const settings = externalLoginSettings()
  const state = decodeState(cookie(request, cookieName(settings.base, 'oidc')), settings)
  const config = await oidcConfig(settings)
  const url = callback(settings)
  url.search = new URL(request.url).search
  const tokens = await oidc.authorizationCodeGrant(config, url, {
    pkceCodeVerifier: state.verifier, expectedState: state.state, expectedNonce: state.nonce, idTokenExpected: true,
  })
  const claims = tokens.claims()
  if (!claims) throw new AppError('owner_forbidden', 'Login matcher ikke appens ejer.', 403)
  const person = await bindVerifiedOwner(claims, settings)
  const token = randomBytes(32).toString('base64url')
  const { db } = await connection()
  await db.transaction(async tx => {
    await tx.delete(sessions).where(lte(sessions.expiresAt, new Date().toISOString()))
    await tx.insert(sessions).values({ tokenHash: tokenDigest(token), ownerId: person.id, expiresAt: new Date(Date.now() + TTL_SECONDS * 1000).toISOString() })
  })
  const headers = redirectHeaders(internalPath(state.next, settings.base))
  setCookie(headers, settings, 'oidc', '', 0)
  setCookie(headers, settings, 'session', token, TTL_SECONDS)
  return new Response(null, { status: 303, headers })
}

export async function logout(request: Request): Promise<Response> {
  guardOrigin(request)
  // IAP's eget log-ud-endpoint rydder IAP-cookien.
  if (iapEnabled()) return Response.redirect(new URL('/_gcp_iap/clear_login_cookie', request.url), 303)
  const settings = externalLoginSettings()
  const token = cookie(request, cookieName(settings.base, 'session'))
  if (token && tokenPattern.test(token)) {
    const { db } = await connection()
    await db.delete(sessions).where(eq(sessions.tokenHash, tokenDigest(token)))
  }
  const headers = redirectHeaders('/overview')
  setCookie(headers, settings, 'session', '', 0)
  return new Response(null, { status: 303, headers })
}

export function loginFailure(error: unknown): Response {
  const known = error instanceof AppError
  const message = known ? error.message : 'Login kunne ikke gennemføres hos identitetsudbyderen. Prøv igen.'
  return new Response(message, {
    status: known ? error.status : 502,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  })
}
