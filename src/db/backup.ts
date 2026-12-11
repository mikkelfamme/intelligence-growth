import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Pool, type PoolClient } from 'pg'
import { z } from 'zod'
import { connection } from './client'
import { databaseUrl, readMode } from './config'
import { AppError } from './errors'

const magic = Buffer.from('GROWTHB1')
const headerSize = magic.length + 12
const MAX_MANIFEST = 2_000_000
const allowedArtifactPath = /^artifacts\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const filePath = z.string().max(400).refine(path => path === 'database.dump' || allowedArtifactPath.test(path))
const manifestSchema = z.object({
  format: z.literal('growth.postgresql.encrypted'), schema_version: z.literal('1.0'),
  data_mode: z.enum(['development', 'demo', 'test', 'production']), created_at: z.iso.datetime(),
  files: z.array(z.object({ path: filePath, bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(10000),
})

type Manifest = z.infer<typeof manifestSchema>

function encryptionKey() {
  const encoded = process.env.BACKUP_ENCRYPTION_KEY ?? ''
  const raw = /^[a-zA-Z0-9+/_-]{43}=?$/.test(encoded) ? Buffer.from(encoded, 'base64') : Buffer.alloc(0)
  if (raw.length !== 32) throw new AppError('backup_not_configured', 'Angiv en særskilt backupnøgle på 32 bytes i base64.', 503)
  return raw
}

function backupLimit() {
  const limit = Number(process.env.BACKUP_MAX_BYTES ?? 25_000_000_000)
  if (!Number.isSafeInteger(limit) || limit < 100_000) throw new AppError('backup_not_configured', 'BACKUP_MAX_BYTES er ugyldig.', 503)
  return limit
}

function destination() {
  const raw = process.env.BACKUP_DESTINATION
  if (!raw || raw.includes('://')) throw new AppError('backup_not_configured', 'Angiv et backupkatalog på den valgte lagringsdestination.', 503)
  return resolve(raw)
}

function tempRoot() { return process.env.BACKUP_TEMP_DIR ?? tmpdir() }

function toolEnv() {
  const url = new URL(databaseUrl())
  const container = process.env.PGTOOLS_CONTAINER
  return {
    ...process.env, PGHOST: container ? (process.env.PGTOOLS_HOST ?? '127.0.0.1') : (url.searchParams.get('host') ?? url.hostname),
    PGPORT: container ? (process.env.PGTOOLS_PORT ?? '5432') : (url.port || '5432'),
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGCONNECT_TIMEOUT: '10',
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
  }
}

async function pgTool(command: 'pg_dump' | 'pg_restore', args: string[], file: string) {
  const container = process.env.PGTOOLS_CONTAINER
  const env = toolEnv()
  if (container && !/^[a-zA-Z0-9_.-]{1,150}$/.test(container)) throw new AppError('backup_not_configured', 'PGTOOLS_CONTAINER er ugyldig.')
  const flags = ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGCONNECT_TIMEOUT', 'PGSSLMODE'].flatMap(name => ['-e', name])
  const child = container
    ? spawn('docker', ['exec', '-i', ...flags, container, command, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  const completed = new Promise<void>((ok, reject) => {
    child.on('error', () => reject(new AppError('backup_tool_missing', `Installér PostgreSQL-værktøjet ${command}.`, 503)))
    child.on('close', code => code === 0 ? ok() : reject(new AppError('backup_command_failed', `${command} afsluttede med status ${code ?? 'ukendt'}.`, 500)))
  })
  const timeout = setTimeout(() => child.kill('SIGTERM'), 60 * 60 * 1000).unref()
  try {
    if (command === 'pg_dump') {
      child.stdin.end()
      await Promise.all([completed, pipeline(child.stdout, createWriteStream(file, { mode: 0o600 }))])
    } else {
      child.stdout.resume()
      await Promise.all([completed, pipeline(createReadStream(file), child.stdin)])
    }
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  }
}

async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const content of createReadStream(file)) hash.update(content)
  return hash.digest('hex')
}

async function captureArtifacts(directory: string, capture: string): Promise<Array<{ path: string; absolute: string }>> {
  const result: Array<{ path: string; absolute: string }> = []
  async function scan(current: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) { await scan(full); continue }
      const path = `artifacts/${relative(directory, full).split('\\').join('/')}`
      if (!entry.isFile() || !allowedArtifactPath.test(path)) throw new AppError('unsafe_artifact', 'Modelmappen indeholder en filtype eller sti, som ikke kan sikkerhedskopieres.', 422)
      if (result.length >= 9_999) throw new AppError('backup_too_large', 'Backup indeholder for mange artefakter.', 422)
      const absolute = join(capture, path)
      await mkdir(dirname(absolute), { recursive: true, mode: 0o700 })
      await copyFile(full, absolute)
      await chmod(absolute, 0o600)
      result.push({ path, absolute })
    }
  }
  try {
    const root = await lstat(directory)
    if (!root.isDirectory() || root.isSymbolicLink()) throw new AppError('unsafe_artifact', 'Modelmappen er ugyldig.', 422)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  await scan(directory)
  return result.sort((a, b) => a.path.localeCompare(b.path))
}

async function prune(directory: string) {
  const days = Number(process.env.BACKUP_RETENTION_DAYS ?? 30)
  if (!Number.isFinite(days) || days < 1) return
  const cutoff = Date.now() - days * 86_400_000
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^growth-(?:demo|test|development|production)-[\w.-]+\.agb$/.test(entry.name)) continue
    const file = join(directory, entry.name)
    if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true })
  }
}

export async function backupDatabase() {
  await connection()
  const key = encryptionKey()
  const mode = readMode()
  const directory = destination()
  const maximum = backupLimit()
  const createdAt = new Date().toISOString()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = await mkdtemp(join(tempRoot(), 'growth-backup-'))
  const fileName = `growth-${mode}-${createdAt.replace(/[:]/g, '')}-${randomBytes(4).toString('hex')}.agb`
  const output = join(directory, fileName)
  const staging = `${output}.partial`
  try {
    const database = join(temporary, 'database.dump')
    await pgTool('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--exclude-table-data=public.growth_session', '--exclude-schema=pgboss'], database)
    const artifactDirectory = process.env.ANALYTICS_ARTIFACT_DIR
    const artifactFiles = artifactDirectory ? await captureArtifacts(resolve(artifactDirectory), temporary) : []
    const captured = [{ path: 'database.dump', absolute: database }, ...artifactFiles]
    const files: Manifest['files'] = []
    let size = 0
    for (const item of captured) {
      const bytes = (await stat(item.absolute)).size
      size += bytes
      if (size > maximum) throw new AppError('backup_too_large', 'Backup overskrider BACKUP_MAX_BYTES.', 422)
      files.push({ path: item.path, bytes, sha256: await digest(item.absolute) })
    }
    const manifest: Manifest = { format: 'growth.postgresql.encrypted', schema_version: '1.0', data_mode: mode, created_at: createdAt, files }
    const payload = Buffer.from(JSON.stringify(manifest))
    if (payload.length > MAX_MANIFEST) throw new AppError('backup_too_large', 'Backupmanifestet er for stort.', 422)
    const prefix = Buffer.alloc(8)
    prefix.writeBigUInt64BE(BigInt(payload.length))
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(magic)
    const contents = async function* () {
      yield prefix
      yield payload
      for (const item of captured) {
        for await (const part of createReadStream(item.absolute)) yield part
      }
    }
    const encrypted = async function* () {
      yield magic
      yield iv
      // The cipher writes the authentication tag only after consuming the complete archive.
      const body = Readable.from(contents()).pipe(cipher)
      for await (const part of body) yield part
      yield cipher.getAuthTag()
    }
    await pipeline(Readable.from(encrypted()), createWriteStream(staging, { flags: 'wx', mode: 0o600 }))
    await rename(staging, output)
    await prune(directory).catch(() => undefined)
    return { fileName, createdAt, bytes: (await stat(output)).size, fileCount: files.length, sha256: await digest(output) }
  } finally {
    await rm(temporary, { recursive: true, force: true })
    await rm(staging, { force: true })
  }
}

async function unpack(file: string, temporary: string, key: Buffer) {
  const input = await open(file, 'r')
  const maximum = backupLimit()
  let bytes: number
  const header = Buffer.alloc(headerSize)
  const tag = Buffer.alloc(16)
  try {
    bytes = (await input.stat()).size
    if (bytes < headerSize + tag.length + 8 || bytes > maximum + MAX_MANIFEST + 100) throw new AppError('invalid_backup', 'Backupfilens størrelse er ugyldig.', 422)
    await input.read(header, 0, header.length, 0)
    await input.read(tag, 0, tag.length, bytes - tag.length)
    if (!header.subarray(0, magic.length).equals(magic)) throw new AppError('invalid_backup', 'Backupfilen følger ikke appens format.', 422)
  } finally { await input.close() }
  const body = join(temporary, 'authenticated-body')
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length))
  decipher.setAAD(magic)
  decipher.setAuthTag(tag)
  try {
    await pipeline(createReadStream(file, { start: headerSize, end: bytes - tag.length - 1 }), decipher, createWriteStream(body, { mode: 0o600 }))
  } catch {
    throw new AppError('invalid_backup', 'Backupfilen kunne ikke valideres. Kontrollér fil og nøgle.', 422)
  }
  const plain = await open(body, 'r')
  let manifest: Manifest
  let offset: number
  try {
    const length = Buffer.alloc(8)
    await plain.read(length, 0, length.length, 0)
    const n = Number(length.readBigUInt64BE())
    if (n < 3 || n > MAX_MANIFEST) throw new Error()
    const contents = Buffer.alloc(n)
    const { bytesRead } = await plain.read(contents, 0, n, 8)
    if (bytesRead !== n) throw new Error()
    manifest = manifestSchema.parse(JSON.parse(contents.toString('utf8')))
    offset = 8 + n
    if (manifest.files[0]?.path !== 'database.dump' || new Set(manifest.files.map(item => item.path)).size !== manifest.files.length) throw new Error()
    const total = manifest.files.reduce((sum, item) => sum + item.bytes, offset)
    if (total !== (await plain.stat()).size || total - offset > maximum) throw new Error()
  } catch {
    throw new AppError('invalid_backup', 'Backupfilens manifest er ugyldigt.', 422)
  } finally { await plain.close() }
  for (const item of manifest.files) {
    const absolute = join(temporary, item.path)
    await mkdir(dirname(absolute), { recursive: true, mode: 0o700 })
    const writer = createWriteStream(absolute, { flags: 'wx', mode: 0o600 })
    const contents = item.bytes === 0 ? Readable.from([]) : createReadStream(body, { start: offset, end: offset + item.bytes - 1 })
    await pipeline(contents, writer)
    if (await digest(absolute) !== item.sha256) throw new AppError('invalid_backup', 'En fil i backuppen matcher ikke sit kontroltal.', 422)
    offset += item.bytes
  }
  await rm(body)
  return manifest
}

/**
 * Gendannelse fra et andet dataområde er kun tilladt fra den lokale arbejdsrumsdatabase (development)
 * til drift (production), og kun når det vælges udtrykkeligt. Demo- og testdata kan aldrig blive til livedata.
 */
export const allowedConversions: ReadonlyArray<readonly [string, string]> = [['development', 'production']]

async function convertDataMode(client: PoolClient, from: string, to: string) {
  await client.query('begin')
  try {
    const identity = await client.query<{ mode: string }>('select mode from public.growth_database_identity where singleton for update')
    if (identity.rows[0]?.mode !== from) throw new AppError('database_mode_mismatch', 'Den gendannede database har ikke det forventede dataområde.', 422)
    await client.query('update public.growth_database_identity set mode = $1 where singleton', [to])
    const tables = await client.query<{ table_name: string }>(`select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'data_mode' and table_name <> 'growth_database_identity' order by table_name`)
    const converted: Record<string, number> = {}
    for (const { table_name: table } of tables.rows) {
      if (!/^growth_[a-z_]+$/.test(table)) throw new AppError('restore_conversion_failed', 'Uventet tabel i den gendannede database.', 422)
      const updated = await client.query(`update public."${table}" set data_mode = $1 where data_mode = $2`, [to, from])
      const left = await client.query<{ count: string }>(`select count(*) from public."${table}" where data_mode <> $1`, [to])
      if (left.rows[0]?.count !== '0') throw new AppError('restore_conversion_failed', `Tabellen ${table} har rækker fra et andet dataområde.`, 422)
      converted[table] = updated.rowCount ?? 0
    }
    await client.query('commit')
    return converted
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  }
}

export async function restoreDatabase(file: string, options: { convertFrom?: string } = {}) {
  const key = encryptionKey()
  const mode = readMode()
  const temporary = await mkdtemp(join(tempRoot(), 'growth-restore-'))
  const pool = new Pool({ connectionString: databaseUrl(), max: 1, connectionTimeoutMillis: 5000 })
  pool.on('error', () => console.error('PostgreSQL restore inspection connection closed.'))
  let pendingArtifacts: string | undefined
  try {
    const manifest = await unpack(resolve(file), temporary, key)
    const converting = manifest.data_mode !== mode
    if (converting) {
      const allowed = options.convertFrom === manifest.data_mode && allowedConversions.some(([from, to]) => from === manifest.data_mode && to === mode)
      if (!allowed) {
        throw new AppError('database_mode_mismatch', manifest.data_mode === 'development' && mode === 'production'
          ? 'Backuppen er fra det lokale arbejdsrum. Kør gendannelsen med --convert-from=development for at flytte den til drift.'
          : 'Backup og målmiljø skal have samme APP_MODE.', 422)
      }
    } else if (options.convertFrom) {
      throw new AppError('database_mode_mismatch', 'Backuppen har allerede målmiljøets APP_MODE. Fjern --convert-from.', 422)
    }
    const client = await pool.connect()
    try {
      const guard = await client.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtextextended('growth-backup-restore', 0)) as locked")
      if (!guard.rows[0]?.locked) throw new AppError('restore_in_progress', 'En gendannelse er allerede i gang.', 409)
      const state = await client.query<{ count: string }>(`select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname not like 'pg_%' and n.nspname <> 'information_schema' and c.relkind in ('r','p','v','m','f')`)
      if (state.rows[0]?.count !== '0') throw new AppError('restore_target_not_empty', 'Gendannelse kræver en separat tom PostgreSQL-database.', 409)
      const artifactDirectory = process.env.ANALYTICS_ARTIFACT_DIR
      let destinationPath: string | undefined
      if (manifest.files.length > 1) {
        if (!artifactDirectory) throw new AppError('restore_artifacts_not_configured', 'Angiv en separat tom modelmappe til gendannelsen.', 422)
        destinationPath = resolve(artifactDirectory)
        await mkdir(dirname(destinationPath), { recursive: true })
        try {
          const previous = await readdir(destinationPath)
          if (previous.length) throw new AppError('restore_artifacts_not_empty', 'Gendannelse kræver en separat tom modelmappe.', 409)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        pendingArtifacts = await mkdtemp(join(dirname(destinationPath), '.growth-move-'))
        for (const item of manifest.files.slice(1)) {
          const artifact = join(pendingArtifacts, item.path.slice('artifacts/'.length))
          await mkdir(dirname(artifact), { recursive: true, mode: 0o700 })
          await copyFile(join(temporary, item.path), artifact)
        }
      }
      await pgTool('pg_restore', ['--format=custom', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '--dbname', toolEnv().PGDATABASE], join(temporary, 'database.dump'))
      const converted = converting ? await convertDataMode(client, manifest.data_mode, mode) : undefined
      const identity = await client.query<{ mode: string }>('select mode from public.growth_database_identity where singleton')
      if (identity.rows[0]?.mode !== mode) throw new AppError('database_mode_mismatch', 'Gendannet database matcher ikke APP_MODE.', 422)
      if (pendingArtifacts && destinationPath) {
        await rename(pendingArtifacts, destinationPath)
        pendingArtifacts = undefined
      }
      return { restored: true, dataMode: mode, createdAt: manifest.created_at, fileCount: manifest.files.length, ...(converted ? { convertedFrom: manifest.data_mode, convertedRows: converted } : {}) }
    } finally { client.release() }
  } finally {
    await pool.end()
    await rm(temporary, { recursive: true, force: true })
    if (pendingArtifacts) await rm(pendingArtifacts, { recursive: true, force: true })
  }
}
