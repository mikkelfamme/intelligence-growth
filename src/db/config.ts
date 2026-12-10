import { AppError } from './errors'

export const dataModes = ['development', 'test', 'demo', 'production'] as const
export type DataMode = (typeof dataModes)[number]

export function readMode(env: NodeJS.ProcessEnv = process.env): DataMode {
  const mode = env.APP_MODE ?? 'development'
  if (!dataModes.includes(mode as DataMode)) {
    throw new AppError('setup_required', 'APP_MODE skal angive et gyldigt dataområde.', 503)
  }
  return mode as DataMode
}

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.DATABASE_URL
  if (!value) throw new AppError('setup_required', 'Appens database er ikke konfigureret.', 503)
  try {
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.pathname.slice(1) || url.searchParams.has('options')) throw new Error()
    return url.toString()
  } catch {
    throw new AppError('setup_required', 'DATABASE_URL skal pege på appens egen PostgreSQL-database.', 503)
  }
}

export function loopback(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname.toLowerCase())
}
