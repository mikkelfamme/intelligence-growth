import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { afterAll, expect, test, vi } from 'vitest'
import { backupDatabase, restoreDatabase } from '../../src/db/backup'
import { closeDatabase } from '../../src/db/client'
import { publishSnapshot, readMedia } from '../../src/db/facts'
import { create, get } from '../../src/db/store'

afterAll(closeDatabase)

test('flytter en backup fra det lokale arbejdsrum (development) til drift (production) kun ved udtrykkeligt valg', async () => {
  const tag = randomUUID().replaceAll('-', '').slice(0, 16)
  const names = { source: `intelligence_dev_${tag}`, wrong: `intelligence_wrong_${tag}`, target: `intelligence_prod_${tag}` }
  const maintenanceUrl = new URL(process.env.DATABASE_URL!)
  const url = (name: string) => { const value = new URL(maintenanceUrl); value.pathname = `/${name}`; return value.href }
  const directory = await mkdtemp(resolve('work', 'restore-convert-'))
  const pool = new pg.Pool({ connectionString: maintenanceUrl.href })
  try {
    await pool.query(`create database "${names.source}"`)
    vi.stubEnv('APP_MODE', 'development')
    vi.stubEnv('DATABASE_URL', url(names.source))
    vi.stubEnv('BACKUP_DESTINATION', join(directory, 'backups'))
    vi.stubEnv('ANALYTICS_ARTIFACT_DIR', join(directory, 'no-artifacts'))
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], { env: { ...process.env } })
    const action = await create('action', { title: `Opfølgning ${tag}`, status: 'new' })
    const snapshot = await publishSnapshot(tag, { start: '2026-11-14', end: '2026-11-14' }, { media: [
      { source: tag, accountId: 'test', date: '2026-11-14', spend: '1200.5', currency: 'DKK', channel: 'search', impressions: 900, clicks: 40 },
    ] })
    const backup = await backupDatabase()
    const file = join(directory, 'backups', backup.fileName)
    await closeDatabase()

    // Uden valget afvises flytningen, og den tomme database forbliver tom.
    await pool.query(`create database "${names.target}"`)
    vi.stubEnv('APP_MODE', 'production')
    vi.stubEnv('DATABASE_URL', url(names.target))
    await expect(restoreDatabase(file)).rejects.toMatchObject({ code: 'database_mode_mismatch', message: expect.stringContaining('--convert-from=development') })
    await expect(restoreDatabase(file, { convertFrom: 'demo' })).rejects.toMatchObject({ code: 'database_mode_mismatch' })

    // Kun development -> production er tilladt; fx ikke development -> test.
    await pool.query(`create database "${names.wrong}"`)
    vi.stubEnv('APP_MODE', 'test')
    vi.stubEnv('DATABASE_URL', url(names.wrong))
    await expect(restoreDatabase(file, { convertFrom: 'development' })).rejects.toMatchObject({ code: 'database_mode_mismatch' })

    vi.stubEnv('APP_MODE', 'production')
    vi.stubEnv('DATABASE_URL', url(names.target))
    const proof = await restoreDatabase(file, { convertFrom: 'development' })
    expect(proof).toMatchObject({ restored: true, dataMode: 'production', convertedFrom: 'development' })
    expect(proof.convertedRows?.growth_record).toBeGreaterThanOrEqual(1)
    expect((await get('action', action.id))?.data).toMatchObject({ title: `Opfølgning ${tag}` })
    expect(await readMedia({ source: tag, snapshotId: snapshot.snapshotId })).toMatchObject([{ spend: '1200.50000000', clicks: 40 }])
    const target = new pg.Pool({ connectionString: url(names.target) })
    try {
      expect((await target.query('select mode from growth_database_identity')).rows).toEqual([{ mode: 'production' }])
      const modes = await target.query(`select distinct data_mode from growth_record union select distinct data_mode from growth_media_fact_daily`)
      expect(modes.rows).toEqual([{ data_mode: 'production' }])
    } finally { await target.end() }
  } finally {
    await closeDatabase()
    vi.unstubAllEnvs()
    for (const name of Object.values(names)) {
      for (let attempt = 0; ; attempt++) {
        try { await pool.query(`drop database if exists "${name}"`); break }
        catch (error) { if (attempt >= 4 || (error as { code?: string }).code !== '55006') throw error }
        await delay(100)
      }
    }
    await pool.end()
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
