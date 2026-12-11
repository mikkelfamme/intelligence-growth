import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { databaseUrl, readMode } from '../src/db/config'
import { AppError } from '../src/db/errors'

const directory = resolve(process.cwd(), 'src/db/migrations')

// Migrationer, hvis indhold er rettet efter udgivelse uden at ændre det skema, de skaber.
// Databaser, der har kørt den tidligere udgave (LF eller CRLF), godkendes stadig.
// 0001_initial.sql: standardværdien for growth_owner.display_name blev neutraliseret i 2.0.9;
// eksisterende databaser får samme standardværdi via 0004_neutral_owner.sql.
const previousChecksums: Record<string, string[]> = {
  '0001_initial.sql': [
    '481b458370a71c87ba8b558a497635824af96d689e2ef9984cd0f6149dd8db66',
    'ab5af0c9472151ffad7203c1a75254332b91fafbb954451b211bb585e3fe0723',
  ],
}

async function run() {
  const mode = readMode()
  const pool = new Pool({ connectionString: databaseUrl(), max: 1, connectionTimeoutMillis: 5000 })
  try {
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query("select pg_advisory_xact_lock(hashtextextended('growth-schema-migration', 0))")
      const state = await client.query<{ present: string | null }>("select to_regclass('public.growth_database_identity') as present")
      const existing = state.rows[0]?.present
      if (existing) {
        const current = await client.query<{ mode: string }>('select mode from public.growth_database_identity where singleton')
        if (current.rows[0]?.mode !== mode) throw new AppError('database_mode_mismatch', 'APP_MODE stemmer ikke med databasens identitet.')
      } else {
        const objects = await client.query<{ count: string }>(`select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not like 'pg_%' and n.nspname <> 'information_schema' and c.relkind in ('r','p','v','m','f')`)
        if (objects.rows[0]?.count !== '0') throw new AppError('database_not_empty', 'En ny installation kræver en særskilt tom database.')
      }
      await client.query(`create table if not exists public.growth_schema_migration (
        filename text primary key, checksum text not null, applied_at timestamptz not null default now())`)
      const files = (await readdir(directory)).filter(file => /^\d{4}_[a-z_]+\.sql$/.test(file)).sort()
      const recorded = await client.query<{ filename: string; checksum: string }>('select filename, checksum from public.growth_schema_migration')
      const checksums = new Map(recorded.rows.map(row => [row.filename, row.checksum]))
      if (recorded.rows.some(row => !files.includes(row.filename))) throw new AppError('migration_unknown', 'Databasen bruger en migration, som mangler i koden.')
      for (const file of files) {
        const sql = await readFile(resolve(directory, file), 'utf8')
        const checksum = createHash('sha256').update(sql).digest('hex')
        if (checksums.has(file)) {
          const recordedChecksum = checksums.get(file)!
          if (recordedChecksum !== checksum && !previousChecksums[file]?.includes(recordedChecksum)) throw new AppError('migration_changed', `Anvendt migration er blevet ændret (${file}).`)
          continue
        }
        await client.query(sql)
        if (file === '0001_initial.sql') await client.query('insert into public.growth_database_identity (mode) values ($1)', [mode])
        await client.query('insert into public.growth_schema_migration(filename, checksum) values($1, $2)', [file, checksum])
        console.log(`Anvendt migration ${file}`)
      }
      await client.query('commit')
      console.log(`Databaseskema ${files.at(-1)} (${mode})`)
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
}

run().catch(error => {
  console.error(error instanceof AppError ? error.message : `Databasemigration mislykkedes (${typeof error?.code === 'string' ? error.code : 'unknown'}).`)
  process.exitCode = 1
})
