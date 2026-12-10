import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { closeDatabase, connection } from '../../src/db/client'
import { enqueue, jobDetails, stopBoss } from '../../src/server/queue'

async function until<T>(inspect: () => Promise<T>, ready: (value: T) => boolean, label: string, child?: ChildProcess): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < 15_000) {
    const value = await inspect()
    if (ready(value)) return value
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`${label}: child worker terminated before satisfying the condition (${child.exitCode ?? child.signalCode}).`)
    }
    await delay(70)
  }
  throw new Error(`${label}: condition was not reached in 15 seconds.`)
}

function startWorker() {
  const worker = spawn(process.execPath, ['--import', 'tsx', 'src/server/worker.ts'], {
    env: { ...process.env, LIVE_EXTERNAL_ACTIONS: 'false', AI_PROVIDER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  worker.stdout.resume()
  worker.stderr.resume()
  return worker
}

async function killWorker(worker: ChildProcess | undefined, signal: NodeJS.Signals) {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return
  const exit = once(worker, 'exit')
  worker.kill(signal)
  const force = setTimeout(() => worker.kill('SIGKILL'), 7000)
  try { await exit } finally { clearTimeout(force) }
}

test('G16 a killed worker resumes an expired pg-boss job under the same persistent ID', async () => {
  const name = `intelligence_worker_${randomUUID().replace(/-/g, '').slice(0, 18)}`
  const maintenance = new URL(process.env.DATABASE_URL!)
  const target = new URL(maintenance)
  target.pathname = `/${name}`
  const admin = new pg.Pool({ connectionString: maintenance.href })
  let first: ChildProcess | undefined
  let second: ChildProcess | undefined
  try {
    await admin.query(`create database "${name}"`)
    vi.stubEnv('DATABASE_URL', target.href)
    vi.stubEnv('APP_MODE', 'test')
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'])
    const marker = `restore-probe-${randomUUID()}`
    const payload = { marker, milliseconds: 2100 }
    const queued = await enqueue('restore_probe', payload, marker)
    expect(queued.status_url).toBe(`/api/v1/jobs/${queued.job_id}`)
    expect(await jobDetails(queued.job_id)).toMatchObject({ id: queued.job_id, state: 'queued', attempts: 0, result: null })
    first = startWorker()
    const running = await until(() => jobDetails(queued.job_id), state => state.state === 'running', 'first worker claims job', first)
    expect(running).toMatchObject({ attempts: 1, result: null })
    const { pool } = await connection()
    const beforeDeath = (await pool.query<{ queue_id: string }>('select queue_id from growth_job where id=$1', [queued.job_id])).rows[0]
    await killWorker(first, 'SIGKILL')
    expect(first.signalCode).toBe('SIGKILL')
    expect(await jobDetails(queued.job_id)).toMatchObject({ id: queued.job_id, state: 'running', attempts: 1, result: null })

    // Advance the lease condition directly to keep the test independent of a 30-second sleep.
    await pool.query("update growth_job set lease_until=now()-interval '1 second' where id=$1", [queued.job_id])
    second = startWorker()
    const complete = await until(() => jobDetails(queued.job_id), state => state.state === 'succeeded', 'replacement worker finishes same job', second)
    expect(complete).toMatchObject({ id: queued.job_id, state: 'succeeded', attempts: 2, progress: 100, result: { echo: marker } })
    const persisted = (await pool.query<{ queue_id: string }>('select queue_id from growth_job where id=$1', [queued.job_id])).rows[0]
    expect(persisted.queue_id).not.toBe(beforeDeath.queue_id)
    const originalDelivery = await pool.query<{ id: string }>('select id from pgboss.job where name=$1 and id=$2', ['growth-general', beforeDeath.queue_id])
    expect(originalDelivery.rows).toMatchObject([{ id: beforeDeath.queue_id }])
    expect((await enqueue('restore_probe', payload, marker)).job_id).toBe(queued.job_id)
  } finally {
    await killWorker(first, 'SIGKILL')
    await killWorker(second, 'SIGTERM')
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
}, 45_000)
