import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { databaseUrl, readMode, type DataMode } from './config'
import { AppError } from './errors'
import * as schema from './schema'

interface Connection {
  pool: Pool
  db: NodePgDatabase<typeof schema>
  verified?: Promise<void>
}

const connections = new Map<string, Connection>()

async function verifyMode(pool: Pool, mode: DataMode): Promise<void> {
  const result = await pool.query<{ mode: string }>('select mode from public.growth_database_identity where singleton = true')
    .catch((error: { code?: string }) => {
      if (error.code === '42P01') throw new AppError('setup_required', 'Databasen mangler appens migrationer.', 503)
      throw error
    })
  if (result.rows.length !== 1 || result.rows[0]?.mode !== mode) {
    throw new AppError('database_mode_mismatch', 'APP_MODE stemmer ikke med databasens identitet.', 503)
  }
}

export async function connection(): Promise<Connection> {
  const url = databaseUrl()
  const mode = readMode()
  const key = `${mode}\n${url}`
  let entry = connections.get(key)
  if (!entry) {
    const pool = new Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 3500, idleTimeoutMillis: 10000, application_name: 'intelligence-growth' })
    const created: Connection = { pool, db: drizzle(pool, { schema }) }
    pool.on('error', error => {
      created.verified = undefined
      // node-postgres attaches the entire client, including its password, to idle errors.
      const code = (error as { code?: string }).code
      if (/^[A-Z0-9_]{3,24}$/.test(code ?? '')) console.error(`PostgreSQL idle connection closed (${code}).`)
      else console.error('PostgreSQL idle connection closed.')
    })
    entry = created
    connections.set(key, entry)
  }
  const active = entry
  active.verified ??= verifyMode(active.pool, mode).catch(error => {
    active.verified = undefined
    throw error
  })
  await active.verified
  return active
}

export async function closeDatabase(): Promise<void> {
  const entries = [...connections.values()]
  connections.clear()
  await Promise.all(entries.map(entry => entry.pool.end()))
}
