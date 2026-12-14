import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { closeDatabase, connection } from '../../src/db/client'
import { holdRunnerLock } from '../../src/server/job-runner'
import { enqueue, jobDetails, stopBoss } from '../../src/server/queue'

async function runOnce(extra: Record<string, string> = {}) {
  const worker = spawn(process.execPath, ['--import', 'tsx', 'src/server/worker.ts', '--once'], {
    env: { ...process.env, LIVE_EXTERNAL_ACTIONS: 'false', AI_PROVIDER: 'none', WORKER_MAX_SECONDS: '60', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  worker.stdout.on('data', chunk => { output += String(chunk) })
  worker.stderr.resume()
  const kill = setTimeout(() => worker.kill('SIGKILL'), 40_000)
  const [code] = await once(worker, 'exit') as [number | null]
  clearTimeout(kill)
  return { code, output }
}

test('once-tilstanden behandler køen, stopper med exit 0 og melder fejlede job med exit 1', async () => {
  const name = `intelligence_once_${randomUUID().replace(/-/g, '').slice(0, 18)}`
  const maintenance = new URL(process.env.DATABASE_URL!)
  const target = new URL(maintenance)
  target.pathname = `/${name}`
  const admin = new pg.Pool({ connectionString: maintenance.href })
  try {
    await admin.query(`create database "${name}"`)
    vi.stubEnv('DATABASE_URL', target.href)
    vi.stubEnv('APP_MODE', 'test')
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'])

    const first = await enqueue('restore_probe', { marker: 'a', milliseconds: 200 }, `once-a-${randomUUID()}`)
    const second = await enqueue('restore_probe', { marker: 'b', milliseconds: 200 }, `once-b-${randomUUID()}`)
    const done = await runOnce()
    expect(done.code).toBe(0)
    expect(done.output).toContain('"event":"worker_once_finished"')
    expect(await jobDetails(first.job_id)).toMatchObject({ state: 'succeeded', result: { echo: 'a' } })
    expect(await jobDetails(second.job_id)).toMatchObject({ state: 'succeeded', result: { echo: 'b' } })

    // En tom kø: kørslen stopper straks med exit 0.
    expect((await runOnce()).code).toBe(0)

    // Højst én kørsel ad gangen: holder en anden låsen, stopper kørslen uden at røre køen.
    const waiting = await enqueue('restore_probe', { marker: 'c', milliseconds: 100 }, `once-c-${randomUUID()}`)
    const lock = await holdRunnerLock()
    expect(lock).not.toBeNull()
    const busy = await runOnce()
    await lock!.release()
    expect(busy.code).toBe(0)
    expect(busy.output).toContain('worker_once_busy')
    expect(await jobDetails(waiting.job_id)).toMatchObject({ state: 'queued' })
    expect((await runOnce()).code).toBe(0)
    expect(await jobDetails(waiting.job_id)).toMatchObject({ state: 'succeeded' })

    // Et job, der fejler, giver exit 1.
    const broken = await enqueue('sync', { recordId: randomUUID(), range: { from: '2026-01-01', to: '2026-01-02' } }, `once-d-${randomUUID()}`)
    const failed = await runOnce()
    expect(failed.code).toBe(1)
    expect(await jobDetails(broken.job_id)).toMatchObject({ state: 'failed', error: { code: 'not_found' } })
    const { pool } = await connection()
    const marker = await pool.query<{ data: { state: string; lastRun: { failed: number } } }>("select data from growth_record where kind='system' and data->>'kind'='worker'")
    expect(marker.rows[0]?.data).toMatchObject({ state: 'idle', lastRun: { failed: 1 } })
  } finally {
    await stopBoss()
    await closeDatabase()
    vi.unstubAllEnvs()
    for (let attempt = 0; ; attempt++) {
      try { await admin.query(`drop database if exists "${name}"`); break }
      catch (error) { if (attempt >= 4 || (error as { code?: string }).code !== '55006') throw error }
      await delay(100)
    }
    await admin.end()
  }
}, 120_000)
