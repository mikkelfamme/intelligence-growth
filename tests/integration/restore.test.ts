import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { afterAll, expect, test, vi } from 'vitest'
import { backupDatabase, restoreDatabase } from '../../src/db/backup'
import { closeDatabase, connection } from '../../src/db/client'
import { publishSnapshot, readMedia, readWebCampaigns } from '../../src/db/facts'
import { owners, sessions } from '../../src/db/schema'
import { create, exportData, get, history, patch } from '../../src/db/store'

afterAll(closeDatabase)

test('G49 restores encrypted database snapshots, layout, model artifact and relations into a new empty database', async () => {
  const tag = randomUUID().replaceAll('-', '').slice(0, 16)
  const sourceName = `intelligence_source_${tag}`
  const targetName = `intelligence_restore_${tag}`
  const maintenanceUrl = new URL(process.env.DATABASE_URL!)
  const sourceUrl = new URL(maintenanceUrl)
  const targetUrl = new URL(maintenanceUrl)
  sourceUrl.pathname = `/${sourceName}`
  targetUrl.pathname = `/${targetName}`
  const directory = await mkdtemp(resolve('work', 'restore-test-'))
  const backupPath = join(directory, 'backups')
  const modelRoot = join(directory, 'source-artifacts')
  const modelRestore = join(directory, 'restore-artifacts')
  const pool = new pg.Pool({ connectionString: maintenanceUrl.href })
  const started = performance.now()
  try {
    await pool.query(`create database "${sourceName}"`)
    vi.stubEnv('DATABASE_URL', sourceUrl.href)
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'])
    vi.stubEnv('BACKUP_DESTINATION', backupPath)
    vi.stubEnv('ANALYTICS_ARTIFACT_DIR', modelRoot)
    await mkdir(modelRoot)
    const payload = { model: 'synthetic-restore-fixture', result: { orders: 50, interval: [10, 77] }, seed: 27 }
    const modelRef = `${tag}.json`
    await writeFile(join(modelRoot, modelRef), JSON.stringify(payload), { mode: 0o600 })
    const setting = await create('setting', { kind: 'layout', name: tag, widgets: ['tidslinje', 'budget'] })
    await patch('setting', setting.id, setting.version, { widgets: ['budget', 'tidslinje'] })
    const model = await create('model', { name: tag, status: 'review_required', artifactRef: modelRef, layoutId: setting.id })
    const snapshot = await publishSnapshot(tag, { start: '2026-11-14', end: '2026-11-14' }, { media: [
      { source: tag, accountId: 'test', date: '2026-11-14', spend: '17525.56789012', currency: 'DKK', channel: 'search', impressions: 9, clicks: 2 },
    ], webCampaigns: [
      { source: tag, accountId: 'test', date: '2026-11-14', utmSource: 'plakat', utmMedium: 'qr', utmCampaign: 'vinter', currency: 'DKK', sessions: 120, purchases: 8, webRevenue: '1999.95' },
    ] })
    const { db } = await connection()
    const [oidc] = await db.insert(owners).values({ issuer: 'https://login.example.test', subject: 'restore-fixture-subject' }).onConflictDoNothing().returning()
    const [existing] = oidc ? [oidc] : await db.select().from(owners)
    await db.insert(sessions).values({ ownerId: existing.id, tokenHash: 'session-canary-not-exported', expiresAt: '2027-11-01T00:00:00.000Z' }).onConflictDoNothing()
    const sourceExport = await exportData()
    const backup = await backupDatabase()
    const file = join(backupPath, backup.fileName)
    const stored = await readFile(file)
    expect(backup.fileCount).toBe(2)
    expect(stored.toString('utf8')).not.toContain('session-canary-not-exported')
    expect(stored.toString('utf8')).not.toContain('synthetic-restore-fixture')
    await expect(restoreDatabase(file)).rejects.toMatchObject({ code: 'restore_target_not_empty' })
    const modified = join(directory, 'invalid.agb')
    const bytes = Buffer.from(stored)
    bytes[36] ^= 1
    await writeFile(modified, bytes)
    await pool.query(`create database "${targetName}"`)
    vi.stubEnv('DATABASE_URL', targetUrl.href)
    vi.stubEnv('ANALYTICS_ARTIFACT_DIR', modelRestore)
    await expect(restoreDatabase(modified)).rejects.toMatchObject({ code: 'invalid_backup' })
    const proof = await restoreDatabase(file)
    expect(proof).toMatchObject({ restored: true, dataMode: 'test', fileCount: 2 })
    const actual = await get('model', model.id)
    expect(actual?.data).toEqual(model.data)
    expect(JSON.parse(await readFile(join(modelRestore, String(actual?.data.artifactRef)), 'utf8'))).toEqual(payload)
    expect((await get('setting', setting.id))?.data.widgets).toEqual(['budget', 'tidslinje'])
    expect((await history('setting', setting.id)).map(item => item.version)).toEqual([2, 1])
    expect(await readMedia({ source: tag, snapshotId: snapshot.snapshotId })).toMatchObject([{ spend: '17525.56789012', impressions: 9 }])
    expect(await readWebCampaigns({ source: tag })).toMatchObject([{ utmSource: 'plakat', utmMedium: 'qr', utmCampaign: 'vinter', sessions: 120, purchases: 8, webRevenue: '1999.95000000' }])
    const targetExport = await exportData()
    expect(targetExport.files).toEqual(sourceExport.files)
    const target = await connection()
    expect(await target.db.select().from(sessions)).toHaveLength(0)
    console.log(`Restore evidence: ${targetName}; ${backup.bytes} encrypted bytes; ${proof.fileCount} files; ${sourceExport.files.length} table checksums; ${Math.round(performance.now() - started)} ms`)
  } finally {
    await closeDatabase()
    vi.unstubAllEnvs()
    for (const name of [sourceName, targetName]) {
      for (let attempt = 0; ; attempt++) {
        try { await pool.query(`drop database if exists "${name}"`); break }
        catch (error) { if (attempt >= 4 || (error as { code?: string }).code !== '55006') throw error }
        await delay(100)
      }
    }
    await pool.end()
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)
